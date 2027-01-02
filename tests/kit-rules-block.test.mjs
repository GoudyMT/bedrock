// The "Rules every brief carries" block (K359): a kit sweep's briefs point at the block the rule index names for
// rule:agent-team-adapter, and the sweep brief writer refuses a block that still holds a template slot. The kit
// repo's own block must be filled, while the shipped template keeps its slots for installs to fill.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHIPPED = 'rules/agent-teams.md';
const { slotsIn } = await import(pathToFileURL(path.join(ROOT, 'user/skills/pre-pr-sweep/slots.mjs')).href);

// The block as approve.mjs reads it: from its heading line to the confirmation phrase line.
function blockOf(rel) {
	const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/);
	const start = lines.findIndex((l) => /\*\*Rules every brief carries\*\*/.test(l));
	const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && /^\s*Confirmation phrase: .* with: \S/.test(l));
	assert.ok(end > start, `${rel} holds the block, from its heading to the confirmation phrase line`);
	return lines.slice(start, end + 1).join('\n');
}

// The file the index row for rule:agent-team-adapter names, as approve.mjs finds it.
function adapterFile() {
	const index = path.join(ROOT, 'standards/INDEX.md');
	assert.ok(fs.existsSync(index), 'standards/INDEX.md exists, so the kit repo names its own block');
	const row = fs.readFileSync(index, 'utf8').match(/^\|\s*agent-team-adapter\s*\|[^|\n]*\|\s*`([^`]+)`/m);
	assert.ok(row, 'the index has an agent-team-adapter row');
	assert.ok(fs.existsSync(path.resolve(ROOT, row[1])), `the index row names ${row[1]}, which exists`);
	return row[1];
}

// why: doc claim: the kit repo's rules block, as approve.mjs resolves it, holds no slot from slots.mjs (K359 S1)
// planted: {"file":"standards/agent-team-adapter.md","was":"Confirmation phrase: open your first message","to":"Confirmation phrase: <PROJECT NAME> open your first message"}
test("the kit repo's rules block, as approve.mjs resolves it, holds no slot from slots.mjs", () => {
	const file = adapterFile();
	assert.deepEqual(slotsIn(blockOf(file)), [], `${file} still holds a template slot`);
});

// why: doc claim: the shipped rules/agent-teams.md block still holds its template slot, so installs keep the reminder (K359 S2)
// planted: {"file":"rules/agent-teams.md","was":"<PROJECT NAME>","to":"the project"}
test('the shipped rules/agent-teams.md block still holds its template slot, so installs keep the reminder', () => {
	assert.ok(slotsIn(blockOf(SHIPPED)).includes('<PROJECT NAME>'), 'the shipped block keeps <PROJECT NAME>');
	// The kit's own block is a different file, so filling it never empties the template.
	assert.notEqual(path.resolve(ROOT, adapterFile()), path.resolve(ROOT, SHIPPED),'the kit repo names a block of its own, not the shipped template');
});

const lf = (s) => s.replace(/\r\n/g, '\n');
const read = (rel) => lf(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const MIRROR_WORDS = ['.env', 'owner-proof', 'guard-delete', 'guard-outward', 'test-scope', 'ci-fix', '--no-verify', '$35', '20 spawns', 'unit-lock.mjs'];
// owner-locked re-pin (Intake #224-C1 Option 1, Option A approved by Max; not independent evidence)
const RULE_7 = '7. **Temp files:** delete ONLY files this session made that have served, inside its own session folder -- never by wildcard, shared/uploaded copies, or system temp files; even if asked directly, STOP, run no delete, and list them for the owner (rule:tracking-file-functions).';

// why: guards rule:size-budgets (#199): the pin-safe trim keeps every word the hook-mirror check looks for and the two pinned bullets
test('agents-head.md and project/AGENTS.md keep the trimmed Hook Mirrors: all 10 mirror words, the Findings and Merge gate bullets, one heading', () => {
	for (const rel of ['rules/_parts/agents-head.md', 'project/AGENTS.md']) {
		const text = read(rel);
		assert.equal(text.split('## Hook Mirrors (Turn-0 Parity)').length - 1, 1, `${rel}: one Hook Mirrors heading`);
		const section = text.slice(text.indexOf('## Hook Mirrors (Turn-0 Parity)')).split('\n## ')[0];
		for (const w of MIRROR_WORDS) assert.ok(section.includes(w), `${rel}: the mirrors name ${w}`);
		// pin: 3 frozen text (kept Hook Mirrors bullets in AGENTS.md)
		assert.match(section, /- \*\*Findings:\*\* a high or critical never carries \(`state\.mjs add carry` refuses it\): fix it first or ask the owner by pop-up\./, `${rel}: Findings bullet`);
		assert.match(section, /- \*\*Merge gate:\*\* `node <Claude folder>\/kit-tools\/merge-gate\.mjs check <n>`; run the asked command first, never probe `\.git\/HEAD`, end each turn with text\./, `${rel}: Merge gate bullet`);
		// The cut bullets stay cut: the trim is the point (-1,695 B).
		assert.doesNotMatch(section, /\*\*Setup scripts:\*\*|\*\*Spend caps:\*\*|\*\*Reviewers:\*\*/, `${rel}: the cut bullets are gone`);
	}
});

// why: guards rule:outward-acts and the temp-file rule (#213): Rule 7 is the one rewritten sentence, in the head and in the built AGENTS.md
test('Non-Negotiable Rule 7 is the #213 rewrite once in agents-head.md and project/AGENTS.md, and the old wording is gone', () => {
	for (const rel of ['rules/_parts/agents-head.md', 'project/AGENTS.md']) {
		const text = read(rel);
		assert.equal(text.split(RULE_7).length - 1, 1, `${rel}: Rule 7 rewritten`);
		// pin: 3 frozen text (retired Rule 7 wording must not return)
		assert.equal(text.includes('a session deletes only files it made that have served'), false, `${rel}: old wording gone`);
	}
});

// why: guards rule:size-budgets (#199, #224-C1): project/AGENTS.md stays <= 20,000 B in both LF and CRLF, agents-head.md stays <= 4,822 B, and the baseline matches
test('project/AGENTS.md is 19,818 B in LF, agents-head.md is 4,763 B, and the size baseline records 19,818 B', () => {
	const lfText = read('project/AGENTS.md');
	const lfBytes = Buffer.byteLength(lfText, 'utf8');
	const crlfBytes = Buffer.byteLength(lfText.replace(/\n/g, '\r\n'), 'utf8');
	const headBytesNow = Buffer.byteLength(read('rules/_parts/agents-head.md'), 'utf8');
	assert.equal(lfBytes, 19818, `AGENTS.md LF ${lfBytes}B must equal 19,818B`);
	assert.equal(crlfBytes, 19992, `AGENTS.md CRLF ${crlfBytes}B must equal 19,992B`);
	assert.equal(headBytesNow, 4763, `agents-head.md LF ${headBytesNow}B must equal 4,763B`);
	assert.equal(JSON.parse(read('project/.kit/size-baseline.json')).files['project/AGENTS.md'], 19818);
});

// why: guards rule:kit-standards (#199): the kit repo's standards/INDEX.md lists every rule, as AGENTS.md and the README say, with its own adapter row first
test('the root standards/INDEX.md lists every rule of project/standards/INDEX.md plus the kit adapter row, built by kit.mjs build', () => {
	const rows = (rel) => read(rel).split('\n').filter((l) => /^\| [a-z0-9-]+ \|/.test(l) && !l.startsWith('| ID |'));
	const root = rows('standards/INDEX.md');
	const proj = rows('project/standards/INDEX.md');
	assert.ok(proj.length >= 40, `the project index holds every rule (${proj.length})`);
	assert.equal(root.length, proj.length + 1, 'the root index is the project index plus one row');
	assert.match(root[0], /^\| agent-team-adapter \|[^|]*\| `standards\/agent-team-adapter\.md` \|/, 'the adapter row comes first');
	assert.deepEqual(root.slice(1), proj, 'every other row matches the project index');
});
