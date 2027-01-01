#!/usr/bin/env node
// Sweep report audit (rule:pre-pr-deep-sweep, "Done iff", held to the report's tier by rule:pre-pr-deep-sweep): the tier, a
// date, the branch and a commit, all six dimensions named, every high or critical finding fixed or accepted; feature, fix,
// launch-gate and first-push reports also give the version-goal verdict (a first push also its check); a triage report names its secrets and
// personal-data check. It cannot prove the agents ran.
//
// Usage: node audit.mjs <report.md>
// Exit 0 = clean; 1 = faults, one per line.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { detectMirror, kitPathFor, kitRootFor } from '../skill-path-core.mjs';

function findCommonDir(startDir) {
	let cur = path.resolve(startDir);
	for (;;) {
		const dotGit = path.join(cur, '.git');
		try {
			const st = fs.statSync(dotGit);
			if (st.isDirectory()) return dotGit;
			if (st.isFile()) {
				const raw = fs.readFileSync(dotGit, 'utf8');
				const m = /^gitdir:\s*(.+)\s*$/m.exec(raw);
				if (m) {
					const gitDir = path.resolve(cur, m[1].trim());
					const commonFile = path.join(gitDir, 'commondir');
					if (fs.existsSync(commonFile)) {
						return path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim());
					}
					return gitDir;
				}
			}
		} catch { /* continue walking up */ }
		const up = path.dirname(cur);
		if (up === cur) return null;
		cur = up;
	}
}

async function emitAuditEvent(targetFile, ok, faultCount) {
	try {
		if (process.env.CI || process.env.GITHUB_ACTIONS || process.env.NODE_TEST_CONTEXT || process.env.KIT_NO_DASHBOARD === '1') return;
		const commonDir = findCommonDir(path.dirname(path.resolve(targetFile))) || findCommonDir(process.cwd());
		if (!commonDir) return;
		const self = fileURLToPath(import.meta.url);
		const mirrorInfo = detectMirror(self);
		const kitRoot = kitRootFor(self, mirrorInfo);
		const modPath = kitPathFor(kitRoot, mirrorInfo.mirror, 'kit-tools', 'event-log.mjs');
		if (!modPath || !fs.existsSync(modPath)) return;
		const { appendEventBestEffort } = await import(pathToFileURL(modPath).href);
		if (typeof appendEventBestEffort !== 'function') return;
		appendEventBestEffort(commonDir, {
			kind: 'verify',
			tool: 'audit',
			ok,
			faults: faultCount,
			msg: ok ? 'clean' : `${faultCount} fault(s)`,
		});
	} catch { /* best-effort only */ }
}

const [file] = process.argv.slice(2);
if (!file) {
	console.log('Usage: node audit.mjs <report.md>');
	process.exit(2);
}
const text = fs.readFileSync(file, 'utf8');
const lines = text.split('\n');
const faults = [];

const tier = ((text.match(/\*\*Tier:\*\*[ \t]*(feature|fix|triage|launch gate|first push)\b/i) || [])[1] || '').toLowerCase();
if (!tier) faults.push('Tier: name it on the report - feature, fix, triage, launch gate or first push (rule:pre-pr-deep-sweep)');
// The first push also proves its foundation (rule:first-push-gate): the check passed at a commit, and the owner
// reviewed what is tracked.
if (tier === 'first push') {
	if (!lines.some((l) => /first push check/i.test(l) && /\bPASS\b/.test(l) && /\b[0-9a-f]{7,40}\b/.test(l))) faults.push('first push: record the first-push-check result as PASS at <commit>');
	if (!/tracked files reviewed/i.test(text)) faults.push('first push: record that the owner reviewed the tracked files (git ls-files)');
}

// The sweep shape (build 5): a feature or launch-gate report counts which layer caught its highs, so whether the plan
// check and CI hold what a review role would find is read from the reports, not recounted.
// A report written before 1.31.0 says so instead of making up counts it never kept (the 1.31.0 sweep: an older report
// would fail the merge gate after an upgrade).
const layers = text.match(/^- \*\*Layers:\*\* plan (\d+), CI (\d+), sweep (\d+), escaped (\d+)\b/m);
const before131 = /^- \*\*Layers:\*\* not counted \(swept before 1\.31\.0\)/m.test(text);
if ((tier === 'feature' || tier === 'launch gate') && !layers && !before131) {
	faults.push('count the highs and criticals by the layer that caught them, near the top: - **Layers:** plan <n>, CI <n>, sweep <n>, escaped <n> (escaped: found after an earlier release); a report from before 1.31.0 says "- **Layers:** not counted (swept before 1.31.0)"');
}
if (!/\b\d{4}-\d{2}-\d{2}\b/.test(lines.slice(0, 20).join('\n'))) faults.push('no date near the top (YYYY-MM-DD)');
// The branch is named outright, or in the `type/name` at `<commit>` form reports use.
const branchLine = (l) => (/branch/i.test(l) || /\b[\w.-]+\/[\w.-]+`? at `?[0-9a-f]/.test(l)) && /\b[0-9a-f]{7,40}\b/.test(l);
if (!lines.some(branchLine)) faults.push('no line naming the branch and its commit. Fix: add "- **Branch:** <name> at <7 hex commit>". Rerun: node audit.mjs <report.md>');

// The six fixed dimensions, by the words each one is named with. Every tier names each one: a result, its findings,
// or "not touched", so a triage label cannot skip them.
const DIMENSIONS = [/privacy|data boundary/i, /supply chain|bundle|dependenc/i, /legal|content|licen[cs]e/i,
	/security/i, /gaps|scaling/i, /version goal|alignment/i];
const DIM_WORDS = ['privacy or data boundary', 'supply chain, bundle or dependency', 'legal, content or license', 'security', 'gaps or scaling', 'version goal or alignment'];
DIMENSIONS.forEach((re, i) => { if (!re.test(text)) faults.push(`dimension ${i + 1} is not named (${DIM_WORDS[i]}). Fix: name dimension ${i + 1}. Rerun: node audit.mjs <report.md>`); });
if (tier === 'triage') {
	// A triage pass is short, but it always says the diff was checked for secrets and personal data.
	if (!/secrets?/i.test(text) || !/personal data|PII/i.test(text)) faults.push('triage: name the secrets and personal-data check of the diff');
} else if (!lines.some((l) => /align|version goal/i.test(l) && /\b(YES|NO)\b/.test(l))) {
	faults.push('the version-goal verdict must say YES or NO');
}

// Every high or critical finding carries a disposition: each row of a findings table, and each finding bullet
// ("- **S1 (high)** - ..."). A table with a Severity column is read by that column; otherwise a row's severity is
// its first severity word, so "medium (the re-check; claimed high)" counts as medium. "Low-level" is not "low".
const SEV = /\b(critical|high|medium|low)\b(?!-)/i;
const severity = (s) => ((s.match(SEV) || [])[1] || '').toLowerCase();
// A high or critical is never carried to the next run (rule:finding-pipeline): it is fixed before the PR, or the
// owner accepts it. DEFERRED is for medium and below.
// An acceptance gives its reason in at least three words; "ACCEPTED owner x" names no reason.
const disposed = (l) => /\bFIXED [0-9a-f]{7,40}\b|\bACCEPTED owner [^\s|]+(?: +[^\s|]+){2,}/.test(l);
const flag = (id) => faults.push(`finding ${id}: a high or critical finding needs FIXED <commit> or ACCEPTED owner <why>; DEFERRED is for medium and below`);
let sevCol = -1;
let highRows = 0;
// A table may sit indented under a bullet (the fix example's does), so rows are read with their indent dropped.
lines.forEach((raw, i) => {
	const l = raw.trimStart();
	if (/^\|/.test(l)) {
		const cells = l.split('|').slice(1, -1).map((c) => c.trim());
		// A header row (the next line is the divider) sets which column holds severity, or none.
		if (/^\|[\s|:-]+\|$/.test((lines[i + 1] || '').trim())) { sevCol = cells.findIndex((c) => /^severity$/i.test(c)); return; }
		if (/^\|[\s|:-]+\|$/.test(l.trim())) return;
		const sev = sevCol >= 0 ? severity(cells[sevCol] || '') : severity(l);
		if (['high', 'critical'].includes(sev)) highRows++;
		if (['high', 'critical'].includes(sev) && !disposed(l)) flag(cells[0]);
	} else {
		sevCol = -1;
		const m = l.match(/^\s*[-*] \*\*([A-Z]+[\w.-]*\d)\b([^*]*)\*\*/);
		if (m && ['high', 'critical'].includes(severity(m[2]))) highRows++;
		if (m && ['high', 'critical'].includes(severity(m[2])) && !disposed(l)) flag(m[1]);
	}
});

// Every high or critical this report lists was caught by the sweep or escaped a release, so the two counts cover
// them: a Layers line cannot hide a sweep's highs (the 1.31.0 sweep). Which of the two each one is stays the lead's
// word, checked at the next sweep-shape decision.
if (layers && highRows > Number(layers[3]) + Number(layers[4])) faults.push(`Layers: the report lists ${highRows} high or critical finding(s), but sweep ${layers[3]} + escaped ${layers[4]} count fewer`);

await emitAuditEvent(file, faults.length === 0, faults.length);
if (faults.length) {
	console.log(faults.join('\n'));
	process.exit(1);
}
console.log('Sweep report audit: clean');
