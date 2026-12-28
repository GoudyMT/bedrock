#!/usr/bin/env node
// Splits a sweep's findings into lanes that share no file, so each lane's fix runs in its own worktree and no two
// lanes edit one file. The input is a hand-back's findings file: one JSON object per finding line. Prose, RECORD:,
// role, note and notChecked lines are skipped; a fixed or dropped finding gets no lane; a finding with no status is
// open. A where may name several files, split by ", ", and findings that name one file share a lane. A files.json
// entry ties more files to a finding: its keys are finding ids, its values lists of paths.
//   node lanes.mjs <findings.jsonl> [--files <files.json>]
// Output: one JSON line per lane, {"lane":"L1","findings":["F1","F2"],"files":["src/a.js"]}. A lane with no file is
// marked "nofile":true and has "files":[]. Lanes sort by their highest severity, then by the input position of their
// first finding. Exit 0 (nothing printed when no open finding is left); exit 2 when a file cannot be read, a finding
// line has no id or where, its severity is missing or unknown, or the file holds no JSON object line at all. The problem
// goes to stderr and stdout stays empty.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertLedgerSafe, buildSweepFindingInput, emitFindingRow, isFsSecurityError, isValidSemver, readRepoVersion } from './drift-emit.mjs';

const RANK = { critical: 4, high: 3, medium: 2, low: 1 };
const DONE = new Set(['fixed', 'dropped']);
const FINDING_KEYS = ['id', 'severity', 'status', 'where', 'claim', 'proof', 'fix'];

// A problem with the input. main() turns it into exit 2 with the message on stderr.
class BadInput extends Error {}

// One spelling per file, folded as project/.claude/plan-graph.mjs folds it: no line number, forward slashes, no ./,
// lower case (Windows and macOS fold case). Empty and "-" name no file and come back as null.
const fileOf = (entry) => {
	const t = entry.trim().replace(/:\d+(?:[:-]\d+)?$/, '').replace(/\\/g, '/');
	const f = t === '' || t === '-' ? '' : path.posix.normalize(t).toLowerCase();
	return f && f !== '.' ? f : null;
};
const filesIn = (where) => where.split(',').map(fileOf).filter(Boolean);

// The finding lines of a hand-back, in input order. A line that does not open with { is prose or RECORD:. An object
// with none of the finding keys is a role, note or notChecked line. A { line that is not JSON is an input error.
function findingsIn(text) {
	const out = [];
	let objects = 0;
	text.split(/\r?\n/).forEach((line, i) => {
		const s = line.trim();
		if (!s.startsWith('{')) return;
		let o;
		try {
			o = JSON.parse(s);
		} catch {
			throw new BadInput(`line ${i + 1} starts with { but is not JSON`);
		}
		objects++;
		if (FINDING_KEYS.some((k) => k in o)) out.push(o);
	});
	// A file with no JSON object line at all is not a findings file (a markdown plan, say): refused, not an empty result.
	if (objects === 0) throw new BadInput('no JSON object line: this is not a findings file');
	return out;
}

// Every finding is checked, fixed and dropped ones too, so a broken line never passes silently.
function checked(f) {
	if (typeof f.id !== 'string' || f.id.trim() === '') throw new BadInput(`a finding line has no id: ${JSON.stringify(f).slice(0, 120)}`);
	if (typeof f.where !== 'string') throw new BadInput(`finding ${f.id} has no where (a file:line, or - for none)`);
	if (!Object.prototype.hasOwnProperty.call(RANK, f.severity)) {
		const got = f.severity === undefined ? 'missing' : JSON.stringify(f.severity);
		throw new BadInput(`finding ${f.id} has a missing or unknown severity (${got}; use critical, high, medium or low)`);
	}
	return f;
}

// The files.json map: finding id -> list of paths. Anything else is an input error.
function filesMap(file) {
	let o;
	try {
		o = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (e) {
		throw new BadInput(`cannot read --files ${file}: ${e.message}`);
	}
	if (!o || typeof o !== 'object' || Array.isArray(o)) throw new BadInput(`--files ${file} is not an object of finding id -> file list`);
	for (const [id, list] of Object.entries(o)) {
		if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) throw new BadInput(`--files ${file}: the files for ${id} are not a list of paths`);
	}
	return o;
}

// Open findings (input order) are joined with union-find: two that share a file, or that a files.json entry ties to
// one file, end in one group. Each group is one lane.
function lanesOf(all, extra) {
	const open = all
		.map((f, i) => ({ f, i, files: new Set(filesIn(f.where)) }))
		.filter((o) => !DONE.has(o.f.status ?? 'open'));
	for (const o of open) {
		const tied = Object.prototype.hasOwnProperty.call(extra, o.f.id) ? extra[o.f.id] : [];
		for (const p of tied) {
			const f = fileOf(p);
			if (f) o.files.add(f);
		}
	}
	const parent = open.map((_, k) => k);
	const root = (k) => (parent[k] === k ? k : (parent[k] = root(parent[k])));
	const holder = new Map();
	open.forEach((o, k) => {
		for (const file of o.files) {
			if (holder.has(file)) parent[root(k)] = root(holder.get(file));
			else holder.set(file, k);
		}
	});
	const groups = new Map();
	open.forEach((o, k) => {
		const r = root(k);
		if (!groups.has(r)) groups.set(r, { items: [], files: new Set() });
		const g = groups.get(r);
		g.items.push(o);
		for (const file of o.files) g.files.add(file);
	});
	const lanes = [...groups.values()].map((g) => ({
		findings: g.items.map((o) => o.f.id),
		files: [...g.files].sort(),
		rank: Math.max(...g.items.map((o) => RANK[o.f.severity])),
		first: g.items[0].i,
	}));
	lanes.sort((a, b) => b.rank - a.rank || a.first - b.first);
	return lanes.map((l, n) => {
		const row = { lane: `L${n + 1}`, findings: l.findings, files: l.files };
		if (l.files.length === 0) row.nofile = true;
		return row;
	});
}

// One spelling of a lane file: normalize with posix, convert backslashes, fold case. Empty is no file.
const normLaneFile = (f) => {
	const t = String(f || '').trim().replace(/\\/g, '/');
	if (!t || t === '-') return '';
	const n = path.posix.normalize(t).replace(/^(\.\/)+/, '').toLowerCase();
	return n && n !== '.' ? n : '';
};

// File lanes after union-find on the normalized paths. A lane with no file is not a worker. At most 4 workers; the
// hard cap field stays 8. One file lane, or none, is serial.
export function dispatchForLanes(lanes) {
	const list = Array.isArray(lanes) ? lanes : [];
	const parent = list.map((_, i) => i);
	const root = (k) => (parent[k] === k ? k : (parent[k] = root(parent[k])));
	const holder = new Map();
	list.forEach((lane, k) => {
		for (const file of lane && lane.files || []) {
			const n = normLaneFile(file);
			if (!n) continue;
			if (holder.has(n)) parent[root(k)] = root(holder.get(n));
			else holder.set(n, k);
		}
	});
	const seen = new Set();
	let fileLanes = 0;
	for (let k = 0; k < list.length; k++) {
		const r = root(k);
		if (seen.has(r)) continue;
		seen.add(r);
		const files = list.filter((_, i) => root(i) === r).flatMap((l) => (l && l.files) || []).map(normLaneFile).filter(Boolean);
		if (files.length) fileLanes++;
	}
	if (fileLanes <= 1) return { mode: 'DIRECT_SERIAL', workers: 1, hardCap: 8, isolation: 'none', fileLanes, line: 'DISPATCH_MODE: DIRECT_SERIAL' };
	const workers = Math.min(fileLanes, 4);
	return { mode: 'PARALLEL_SWARM', workers, hardCap: 8, isolation: 'worktree', fileLanes, line: `DISPATCH_MODE: PARALLEL_SWARM (workers=${workers}, hardCap=8, isolation=worktree)` };
}

// Pack disjoint file groups in the order lanesOf already gave them. A group over either cap rides alone and is not split.
function packLanes(lanes, maxFindings, maxProd) {
	const out = [];
	let cur = null;
	const flush = () => { if (cur) { out.push(cur); cur = null; } };
	for (const lane of lanes) {
		const nF = lane.findings.length;
		const nP = lane.files.length;
		if (nF > maxFindings || nP > maxProd) {
			flush();
			out.push({ findings: [...lane.findings], files: [...lane.files] });
			continue;
		}
		if (cur && cur.findings.length + nF <= maxFindings && cur.files.length + nP <= maxProd) {
			cur.findings.push(...lane.findings);
			cur.files.push(...lane.files);
		} else {
			flush();
			cur = { findings: [...lane.findings], files: [...lane.files] };
		}
	}
	flush();
	return out.map((l, n) => {
		const row = { lane: `L${n + 1}`, findings: l.findings, files: l.files };
		if (l.files.length === 0) row.nofile = true;
		return row;
	});
}

function parseArgs(argv) {
	const pos = [];
	let files = null;
	let dispatch = false;
	let maxFindings = null;
	let maxProd = null;
	let emitLedger = null;
	let build = null;
	let evRef = null;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--files') {
			const val = argv[++i];
			if (files !== null || val === undefined || val === '' || val.startsWith('--')) return null;
			files = val;
		} else if (argv[i] === '--dispatch') {
			if (dispatch) return null;
			dispatch = true;
		} else if (argv[i] === '--max-findings' || argv[i] === '--max-prod') {
			const flag = argv[i];
			const raw = argv[++i];
			if (raw === undefined || !/^[1-9]\d*$/.test(raw)) return null;
			const n = Number(raw);
			if (!Number.isSafeInteger(n) || n < 1) return null;
			if (flag === '--max-findings') {
				if (maxFindings !== null) return null;
				maxFindings = n;
			} else {
				if (maxProd !== null) return null;
				maxProd = n;
			}
		} else if (argv[i] === '--emit-ledger' || argv[i] === '--build' || argv[i] === '--evref') {
			const flag = argv[i];
			const val = argv[++i];
			if (val === undefined || val === '' || val.startsWith('--')) return null;
			if (flag === '--emit-ledger') { if (emitLedger !== null) return null; emitLedger = val; }
			else if (flag === '--build') { if (build !== null) return null; build = val; }
			else { if (evRef !== null) return null; evRef = val; }
		} else if (argv[i].startsWith('--')) {
			return null;
		} else {
			pos.push(argv[i]);
		}
	}
	if ((maxFindings !== null) !== (maxProd !== null)) return null;
	return pos.length === 1 ? { findings: pos[0], files, dispatch, maxFindings, maxProd, emitLedger, build, evRef } : null;
}

const fail = (msg) => {
	process.stderr.write(`lanes: ${msg}\n`);
	return 2;
};

function main(argv) {
	const args = parseArgs(argv);
	if (!args) return fail('usage: node lanes.mjs <findings.jsonl> [--files <files.json>] [--dispatch] [--max-findings <n> --max-prod <n>] [--emit-ledger <repo>] [--build <ver>] [--evref <id>]');
	try {
		let text;
		try {
			text = fs.readFileSync(args.findings, 'utf8');
		} catch (e) {
			throw new BadInput(`cannot read ${args.findings}: ${e.message}`);
		}
		const all = findingsIn(text).map(checked);
		const extra = args.files === null ? {} : filesMap(args.files);
		let lanes = lanesOf(all, extra);
		if (args.maxFindings !== null && args.maxProd !== null) lanes = packLanes(lanes, args.maxFindings, args.maxProd);
		if (args.build !== null && !isValidSemver(args.build)) {
			return fail(`invalid --build version (expected semver): ${args.build}`);
		}
		if (args.emitLedger) {
			const ver = args.build || readRepoVersion(args.emitLedger);
			if (!ver || !isValidSemver(ver)) return fail('emit-ledger requires a valid semver --build <ver> or VERSION file in the target repo');
			try {
				assertLedgerSafe(args.emitLedger, 'findings');
			} catch (e) {
				return fail(`emit-ledger failed: ${e.message}`);
			}
			const openFindings = all.filter((f) => !DONE.has(f.status ?? 'open'));
			const ref = args.evRef || `build-${ver}`;
			for (const f of openFindings) {
				try {
					const fList = filesIn(f.where);
					const input = buildSweepFindingInput({ ...f, where: fList[0] || f.where }, { build: ver, evRef: ref, verdict: 'confirmed' });
					emitFindingRow(args.emitLedger, input);
				} catch (e) {
					if (isFsSecurityError(e)) return fail(`emit-ledger failed: ${e.message}`);
					process.stderr.write(`lanes: note: the drift ledger row was not written (${e.code || e.message})\n`);
				}
			}
		}
		process.stdout.write(lanes.map((l) => `${JSON.stringify(l)}\n`).join(''));
		if (args.dispatch) process.stdout.write(`${dispatchForLanes(lanes).line}\n`);
		return 0;
	} catch (e) {
		if (!(e instanceof BadInput)) throw e;
		return fail(e.message);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
