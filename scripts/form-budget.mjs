// Form budget meter (#51, stage 1): counts the bytes and the BOUNDARY / STRATEGY lines of the kit's forms so growth
// is seen at each release. Warn only: it never writes a file, never cuts a line and always exits 0.
// Usage: node scripts/form-budget.mjs [--json] [--root <kit folder>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FORM_ROOTS = ['user/skills', 'user/agents', 'project/_Templates'];
// The first match names the family.
const FAMILIES = [
	['teamWorker', /agent-team-build\/templates\/(builder|tester|common|checker)-brief|user\/agents\/(builder|tester|writer|reviewer)\.md|_Worker Brief|(builder|checker|researcher|reviewer|tester|test-reviewer)-rules\//],
	['teamOpus', /agent-team-build\/|user\/agents\//],
	['brainstorm', /skills\/brainstorm\//],
	['plan', /skills\/plan-feature\//],
	['adr', /skills\/adr\/|_Decision Record/],
	['prbody', /skills\/pr-body\/|_PR Body/],
	['release', /skills\/release-notes\/|_Changelog Entry/],
	['closeout', /skills\/closeout\/|_Session Log/],
	['sweep', /skills\/pre-pr-sweep\//],
	['preview', /skills\/preview-test\//],
	['uireview', /skills\/ui-(review|craft)\/|skills\/human-factor\/|_Component/],
	['build', /skills\/(tdd|debugging)\//],
];
// Haiku and Sonnet worker forms: their briefs, their rules skills and every agent definition.
const PROTECTED = /agent-team-build\/templates\/[\w-]*-brief\.md$|(^|\/)user\/agents\/[^/]+\.md$|_Worker Brief Template\.md$|(builder|checker|researcher|reviewer|tester|test-reviewer)-rules\//;
// Read first, so a line that is both a boundary and advice is never counted as trimmable.
const BOUNDARY = /\b(never|must|do not|don't|refus\w*|forbid\w*|only|no|not|owner\w*|lock\w*|gate\w*|budget\w*|ceiling|cap|secret\S*|securit\w*|symlink|merg\w*|releas\w*|push\w*|tag|test\w*|assert\w*|install\w*|approv\w*|yes|delet\w*|stop\w*|always)\b/i;
const STRATEGY = /^(aim|consider|prefer|try|vary|think|favou?r|avoid|explore|sketch|offer|lead|look|start)\b|\b(should|prefer|consider|aim for)\b/i;
const SLOT = /<[^>\n]+>|\{\{[^}\n]+\}\}|^\||^[-*]\s*\[[ x]?\]|:\s*$/;

/**
 * The class of one form line.
 *
 * Args:
 *     line: the line
 *
 * Returns:
 *     'BOUNDARY' | 'STRATEGY' | 'SLOT' | 'DESCRIPTIVE'
 */
export function classifyLine(line) {
	const text = String(line).trim();
	if (BOUNDARY.test(text)) return 'BOUNDARY';
	if (SLOT.test(text)) return 'SLOT';
	const bare = text.replace(/^(?:[-*>]|\d+[.)])\s+/, '').replace(/^[*_]+/, '');
	return STRATEGY.test(bare) ? 'STRATEGY' : 'DESCRIPTIVE';
}

/** Whether a form is a worker form that no stage may cut. */
export function isProtectedForm(relPath) {
	return PROTECTED.test(String(relPath).replace(/\\/g, '/'));
}

// Plain folders and files only: a link is neither, so none is followed.
function markdownUnder(dir) {
	let entries;
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
	return entries.flatMap((d) => {
		const full = path.join(dir, d.name);
		if (d.isDirectory()) return markdownUnder(full);
		return d.isFile() && /\.md$/i.test(d.name) ? [full] : [];
	});
}

/**
 * Measure every form under a kit folder.
 *
 * Args:
 *     rootDir: the kit folder
 *
 * Returns:
 *     { mode, autoCut, forms, families, totalBytes, boundaryCount, strategyCount }
 */
export function measureForms(rootDir) {
	const out = { mode: 'warn-only', autoCut: 0, forms: [], families: {}, totalBytes: 0, boundaryCount: 0, strategyCount: 0 };
	for (const file of FORM_ROOTS.flatMap((r) => markdownUnder(path.join(rootDir, ...r.split('/')))).sort()) {
		const rel = path.relative(rootDir, file).split(path.sep).join('/');
		const buf = fs.readFileSync(file);
		const classes = buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim()).map(classifyLine);
		const form = {
			path: rel,
			family: (FAMILIES.find(([, re]) => re.test(rel)) || ['onboarding'])[0],
			bytes: buf.length,
			boundaryCount: classes.filter((c) => c === 'BOUNDARY').length,
			strategyCount: classes.filter((c) => c === 'STRATEGY').length,
			protected: isProtectedForm(rel),
		};
		out.forms.push(form);
		const family = (out.families[form.family] ||= { forms: 0, bytes: 0, boundaryCount: 0, strategyCount: 0 });
		family.forms += 1;
		for (const k of ['bytes', 'boundaryCount', 'strategyCount']) family[k] += form[k];
		out.totalBytes += form.bytes;
		out.boundaryCount += form.boundaryCount;
		out.strategyCount += form.strategyCount;
	}
	return out;
}

/**
 * What changed between two measures.
 *
 * Args:
 *     before, after: results of measureForms
 *
 * Returns:
 *     { netBytes, newStrategyLines, boundaryDelta, protectedTouched, warnings }
 */
export function diffFormBudget(before, after) {
	const netBytes = after.totalBytes - before.totalBytes;
	const newStrategyLines = Math.max(0, after.strategyCount - before.strategyCount);
	const boundaryDelta = after.boundaryCount - before.boundaryCount;
	const byPath = (m) => new Map(m.forms.map((f) => [f.path, f]));
	const was = byPath(before);
	const now = byPath(after);
	const protectedTouched = [...new Set([...was.keys(), ...now.keys()])].filter((p) => {
		const a = was.get(p);
		const b = now.get(p);
		if (!(a || b).protected && !(b || a).protected) return false;
		return !a || !b || ['bytes', 'boundaryCount', 'strategyCount'].some((k) => a[k] !== b[k]);
	}).sort();
	const warnings = [];
	if (netBytes > 0) warnings.push(`forms grew by ${netBytes} bytes`);
	if (newStrategyLines > 0) warnings.push(`${newStrategyLines} new STRATEGY line(s)`);
	if (boundaryDelta < 0) warnings.push(`${-boundaryDelta} BOUNDARY line(s) dropped`);
	for (const p of protectedTouched) warnings.push(`worker form changed: ${p}`);
	return { netBytes, newStrategyLines, boundaryDelta, protectedTouched, warnings };
}

const ascii = (s) => s.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function main(argv) {
	const at = argv.indexOf('--root');
	const root = at >= 0 && argv[at + 1] ? path.resolve(argv[at + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const res = measureForms(root);
	if (argv.includes('--json')) {
		console.log(ascii(JSON.stringify(res)));
		return;
	}
	console.log(`form budget (warn only): ${res.forms.length} forms, ${res.totalBytes} bytes, ${res.boundaryCount} BOUNDARY, ${res.strategyCount} STRATEGY, 0 cut`);
	for (const [name, f] of Object.entries(res.families)) console.log(ascii(`    ${name}: ${f.forms} forms, ${f.bytes} bytes, ${f.strategyCount} STRATEGY`));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { main(process.argv.slice(2)); } catch (e) { console.error(ascii(`form budget not measured: ${String(e.message).slice(0, 160)}`)); }
	process.exitCode = 0;
}
