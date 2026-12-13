#!/usr/bin/env node
// Tracking checks that were counted by hand (rule:tracking-file-functions, rule:parking-lot, rule:tracking-file-functions),
// as a script: the same answer every time, at no token cost. The closeout runs `caps`; the sweep runs `parking` first;
// a plan's Progress block passes `progress` before a tick is trusted.
//
// Usage (from the project folder):
//   node .claude/tracking-check.mjs caps                 the whole-file rows of the cap table
//   node .claude/tracking-check.mjs parking <plan.md>    the plan's Parking Lot is empty
//   node .claude/tracking-check.mjs progress <plan.md>   every done line in ## Progress carries evidence
import fs from 'node:fs';
import path from 'node:path';
import safeSpawn from './safe-spawn.cjs';

// The whole-file rows of rule:tracking-file-functions.
const CAPS = [
	{ file: '_Working Memory.md', unit: 'lines', cap: 60, count: (t) => t.split('\n').filter((l, i, a) => i < a.length - 1 || l).length },
	{ file: '_Active Plan.md', unit: 'lines', cap: 70, count: (t) => t.split('\n').filter((l, i, a) => i < a.length - 1 || l).length },
	{ file: '_Session Log.md', unit: 'sessions', cap: 10, count: (t) => (t.match(/^## /gm) || []).length },
	// Intake #1: more than 8 open lessons crowd the resume packet's 600-byte lessons section; the rest move to _Archive/.
	{ file: '_Loop Learnings.md', unit: 'open lessons', cap: 8, count: (t) => section(t, 'Open lessons').filter((l) => /^### .*\|\s*open\s*$/i.test(l.trim())).length },
];

// The lines of one "## <name>" or "### <name>" section (a suffix such as "(ticked with evidence)" allowed), up to the
// next heading of the same or a higher level; or the text of a "**<name>:**" label and the lines under it. A shape
// the check does not see would pass as empty (the 1.30.1 sweep: the kit's own batch-plan heading has a suffix).
function section(text, name) {
	const lines = text.replace(/\r\n/g, '\n').split('\n');
	const start = lines.findIndex((l) => new RegExp(`^#{2,3} ${name}\\b`).test(l.trim()));
	if (start >= 0) {
		const level = lines[start].trim().match(/^#+/)[0].length;
		const end = lines.findIndex((l, i) => i > start && new RegExp(`^#{1,${level}} `).test(l));
		return lines.slice(start + 1, end < 0 ? undefined : end);
	}
	const label = new RegExp(`^\\*\\*${name}(?::\\*\\*|\\*\\*:)`);
	const at = lines.findIndex((l) => label.test(l));
	if (at < 0) return [];
	const out = [lines[at].replace(label, '')];
	for (const l of lines.slice(at + 1)) { if (!l.trim() || /^(\*\*[^*]+(?::\*\*|\*\*:)|#{1,6} )/.test(l)) break; out.push(l); }
	return out;
}
// A list line in any Markdown form: "- ", "* ", "+ ", "1. " or "1) ".
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;

// Evidence a reader can check: a PR or issue number, a commit, a code span (command, test, file:line), or a measurement.
const EVIDENCE = /#\d+|\b[0-9a-f]{7,40}\b|`[^`]+`|\d/;

// NEW-9: the parking lot as data, .kit/parking-lot.jsonl (state.mjs park writes it). Each line is one idea; a line that cannot
// be read stops the check where it used to be passed over, and an idea still open fails it as an idea in the plan does.
// No file is no parked idea.
const LOT = '.kit/parking-lot.jsonl';
function lotFaults(root) {
	// Only a missing .kit folder or lot file is no parked idea: a link, a non-folder or a lot that cannot be read is a fault,
	// so a lot behind a link never reads as an empty one.
	let text;
	try {
		const kit = fs.lstatSync(path.join(root, '.kit'));
		if (kit.isSymbolicLink() || !kit.isDirectory()) return ['.kit is a link or not a folder: the parking lot cannot be read through it'];
	} catch (e) { return e.code === 'ENOENT' ? [] : [`.kit cannot be read (${e.code || 'error'}), so the parking lot cannot be read`]; }
	try {
		const st = fs.lstatSync(path.join(root, LOT));
		if (st.isSymbolicLink() || !st.isFile()) return [`${LOT} is a link or not a plain file: the parking lot cannot be read through it`];
		text = fs.readFileSync(path.join(root, LOT), 'utf8');
	} catch (e) { return e.code === 'ENOENT' ? [] : [`${LOT} cannot be read (${e.code || 'error'})`]; }
	const faults = [];
	const seen = new Set();
	text.split(/\r?\n/).forEach((line, i) => {
		if (!line.trim()) return;
		let r = null;
		try { r = JSON.parse(line); } catch { /* reported below */ }
		const bad = !r || typeof r !== 'object' || Array.isArray(r) || !/^P-[1-9]\d{0,8}$/.test(String(r.id)) || seen.has(r.id) || typeof r.text !== 'string' || !r.text.trim() || !['open', 'triaged'].includes(r.status) || (r.status === 'triaged' && !(['now', 'next', 'drop'].includes(r.disp) && typeof r.why === 'string' && r.why.trim() !== '' && typeof r.triagedAt === 'string' && r.triagedAt !== ''));
		if (bad) { faults.push(`${LOT} line ${i + 1} cannot be read (one idea: P-<n>, text, status open or triaged): fix or remove it`); return; }
		seen.add(r.id);
		if (r.status === 'open') faults.push(`${LOT}: ${r.id} is still open: triage it now, next or drop before the sweep (node .claude/state.mjs park triage ${r.id} now|next|drop --why <reason>)`);
	});
	return faults;
}

// F3.7: the parking lot belongs to the plan's repo, not the folder the check runs from: git's top folder for the plan, else the
// nearest folder above the plan that holds .kit, else the current folder (a plan outside any repo, as the tests write one).
function repoRootOf(planFile) {
	const dir = path.dirname(planFile);
	const r = safeSpawn.gitRead(dir, ['rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 20000 });
	if (r.status === 0 && r.stdout.trim()) return path.resolve(r.stdout.trim());
	for (let at = dir; ; at = path.dirname(at)) {
		if (fs.existsSync(path.join(at, '.kit'))) return at;
		if (path.dirname(at) === at) break;
	}
	return process.cwd();
}

function main([mode, file]) {
	const root = process.cwd();
	if (mode === 'caps') {
		console.log('| item | size | cap | status |\n|---|---|---|---|');
		let over = 0;
		for (const c of CAPS) {
			const p = path.join(root, c.file);
			if (!fs.existsSync(p)) { console.log(`| ${c.file} | missing | ${c.cap} | - |`); continue; }
			const n = c.count(fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n'));
			if (n > c.cap) over++;
			console.log(`| ${c.file} | ${n} ${c.unit} | ${c.cap} | ${n > c.cap ? 'OVER' : 'ok'} |`);
		}
		if (over) console.log(`${over} file(s) OVER: move the oldest content to _Archive/ (rule:tracking-file-functions), never delete.`);
		process.exitCode = over ? 1 : 0;
		return;
	}
	if ((mode === 'parking' || mode === 'progress') && file) {
		const text = fs.readFileSync(path.resolve(root, file), 'utf8');
		if (mode === 'parking') {
			// Any written line is an idea; only the template's "<...>" placeholder and comments are not. F3.7: each comment is
			// taken out on its own (shortest match) first, so prose between two comments on one line is still an idea.
			const ideas = section(text.replace(/<!--[\s\S]*?-->/g, ''), 'Parking Lot').filter((l) => l.trim() && !/^\s*<[^>]*>\s*$/.test(l));
			const lot = lotFaults(repoRootOf(path.resolve(root, file)));
			if (ideas.length) {
				console.log(`${ideas.length} idea(s) in the Parking Lot: triage each now, next or drop before the sweep (rule:parking-lot).`);
				process.exitCode = 1;
			}
			for (const f of lot) { console.log(f); process.exitCode = 1; }
			if (!ideas.length && !lot.length) console.log('PASS parking lot empty');
			return;
		}
		const done = section(text, 'Progress').filter((l) => ITEM.test(l) && /^(\[x\]|DONE\b)/i.test(l.replace(ITEM, '')));
		const bare = done.filter((l) => !EVIDENCE.test(l));
		for (const l of bare) console.log(`no evidence: "${l.trim()}"`);
		if (bare.length) process.exitCode = 1;
		else console.log(`PASS ${done.length} done line(s), each with evidence`);
		return;
	}
	console.log('Usage: node .claude/tracking-check.mjs caps | parking <plan.md> | progress <plan.md>');
	process.exitCode = 2;
}

main(process.argv.slice(2));
