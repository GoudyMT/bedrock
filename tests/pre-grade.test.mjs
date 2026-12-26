// Build 5B U3 (v1.56.0): the consolidated rule set (89 rules down to 47), the retired-rule map, the pre-grade check and
// the derived outputs the kit build regenerates from them. Each case reads the files the plan names (or runs the check
// on a throwaway tree) and holds one contract of the U3 plan (docs/plans/build-5b-v1.56.0.md, U3-S1 to U3-S6).
// Every case checks that the files U3 creates exist before it reads them, so a missing file fails on an assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as kit from '../scripts/kit.mjs';
import { slotsIn } from '../user/skills/pre-pr-sweep/slots.mjs';

kitTemp.sessionRoot();
const KIT = path.resolve('.');
const abs = (rel) => path.join(KIT, rel);
const lf = (s) => s.replace(/\r\n/g, '\n');
const count = (text, needle) => text.split(needle).length - 1;
const isAscii = (s) => /^[\x00-\x7f]*$/.test(s);

// The file must exist before it is read, so a missing file is an assertion and never an ENOENT.
function need(rel) {
	assert.equal(fs.existsSync(abs(rel)), true, `${rel} exists`);
	return lf(fs.readFileSync(abs(rel), 'utf8'));
}
function jsonOf(rel) {
	const text = need(rel);
	try { return JSON.parse(text); } catch (e) { return assert.fail(`${rel} is JSON: ${e.message}`); }
}
// The heading anchors ({#id}) of one rule file.
const anchorsOf = (text) => [...text.matchAll(/^#{1,6} .*\{#([a-z0-9-]+)\}\s*$/gm)].map((m) => m[1]);
const ruleFiles = () => fs.readdirSync(abs('rules')).filter((f) => f.endsWith('.md')).map((f) => `rules/${f}`).sort();

// The 43 retired rule ids (docs/migrations/2.0.0-retired.json), from the owner's list in BUILD-5-BRIEF.
const RETIRED_IDS = ['agent-team-adapter', 'autonomous-fixes', 'blocked-prompts', 'context-engineering', 'cost-first', 'craft-floor', 'critical-rules-priority-index', 'cross-tool-mapping', 'decision-documents', 'design-for-human-error', 'diagrams', 'direction-changes', 'edit-discipline', 'enumerate-before-you-count', 'fact-check', 'goal-before-mechanism', 'graduated-loop-lessons', 'handoff-message-structure', 'milestone-sweep', 'multi-agent-discipline', 'patterns-and-dispatch', 'pr-body', 'pre-compact-scan', 'pre-push-op-test', 'probe-scope', 'recovery-protocol', 'release-notes', 'remote-mode', 'session-log-compression', 'simplicity-lens', 'snag-response', 'status-files-rot-silently', 'sub-agent-verification', 'success-charter', 'sweep-auto-approval', 'sweep-tiers', 'test-and-review-cadence', 'tracking-file-batching', 'tracking-file-size-caps', 'visible-tracking', 'what-holds-where', 'what-this-file-is-not', 'word-pins'];
// The 46 rules that survive from the 89, and the one new rule (fix-round-limit) that makes 47.
const SURVIVING_OLD = ['agent-canary', 'agent-role-table', 'anti-hallucination', 'branching', 'ci-gate', 'code-standards', 'collaborative-design-locks', 'commit-message-format', 'compact-ritual', 'correction-loop', 'delegated-decisions', 'dual-horizon', 'failure-response', 'features-first', 'finding-pipeline', 'first-push-gate', 'instruction-priority', 'instruments-and-evals', 'kit-standards', 'kit-stays-local', 'loop-driver', 'loop-workflow-mode', 'mid-design-red-team', 'outward-acts', 'owners-rules', 'parking-lot', 'post-compact-orientation', 'post-merge-check', 'pre-commit', 'pre-pr-deep-sweep', 'preview-test', 'project-adapter', 're-plan-on-failure', 'sdd-triangle', 'security-standards', 'session-workflow', 'size-budgets', 'standing-grants', 'swarm-contract', 'tdd', 'test-integrity', 'test-lanes', 'test-value', 'tracking-file-functions', 'visual-design-collaboration', 'where-work-runs'];
const SURVIVING = [...SURVIVING_OLD, 'fix-round-limit'].sort();
const tagRe = new RegExp(`rule:(${RETIRED_IDS.join('|')})(?![a-z0-9-])`, 'g');
const RETIRED_TAG = `rule:${'pr-body'}`;

// The 5 formerly frozen U0a files and their round-zero twins now hold 0 retired tags (retired in B6 U3a).
const PINNED = { 'user/kit-tools/merge-gate.mjs': 0, 'project/.claude/pr-body-audit.mjs': 0, 'project/.claude/pr-body-audit-lean.mjs': 0, 'user/kit-tools/audits/pr-body-audit.mjs': 0, 'user/kit-tools/audits/pr-body-audit-lean.mjs': 0 };

// The pre-grade module, loaded only after its file is known to exist.
async function grader() {
	need('scripts/pre-grade-check.mjs');
	return import(pathToFileURL(abs('scripts/pre-grade-check.mjs')).href);
}

// A throwaway tree the pre-grade check reads: a config with the skill cap, a retired map of three rules, one rule file,
// and the one destination the map points a rule to. A null entry in `over` leaves that file out. The tree is a git repo
// with one commit, so HEAD is a ref the check can read; { repo: false } leaves it a plain folder.
const gitIn = (root, ...args) => {
	const r = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args[0]}: ${r.stderr}`);
};
function commitAll(root) {
	gitIn(root, 'init', '-q', '-b', 'main');
	gitIn(root, 'add', '-A');
	gitIn(root, 'commit', '-q', '-m', 'fixture');
}
function fixture(over = {}, { repo = true } = {}) {
	const root = kitTemp.makeTemp('pregrade-');
	const entry = (id, action, preservedIn) => ({ id, action, decisionRef: 'D-1', approvalStatus: 'approved', preservedIn });
	const files = {
		'kit.config.json': JSON.stringify({ caps: { module: 14000, skill: 14000 } }),
		'docs/migrations/2.0.0-retired.json': JSON.stringify({ version: '2.0.0', surviving: ['code-standards'], retired: [entry('pr-body', 'move', 'user/skills/pr-body/SKILL.md'), entry('sweep-tiers', 'fold', 'rules/code.md#code-standards'), entry('word-pins', 'remove', null)] }),
		'rules/code.md': '# Code\n\n## Code Standards {#code-standards}\n\nKeep it small.\n',
		'user/skills/pr-body/SKILL.md': '# PR body\n',
		...over,
	};
	for (const [rel, text] of Object.entries(files)) {
		if (text === null) continue;
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), text);
	}
	if (repo) commitAll(root);
	return root;
}
const faultsOf = (res) => (res && Array.isArray(res.faults) ? res.faults : assert.fail('the check returns {ok, faults}'));

// why: doc claim: rules/evidence-and-failures.md keeps dump-5-whys-fix, typo carve-out, snag stop-line, and 2-tries-vs-2-rounds
// planted: {"file":"rules/evidence-and-failures.md","was":"(1) dump -> (2) 5 whys -> (3) fix","to":"(1) dump -> (2) 4 whys -> (3) fix"}
test('NEW-5 rules/evidence-and-failures.md keeps dump-5-whys-fix typo carve-out snag stop-line and 2-tries-vs-2-rounds -> U3-S1', () => {
	const text = need('rules/evidence-and-failures.md');
	assert.equal(count(text, '(1) dump -> (2) 5 whys -> (3) fix'), 1, 'the dump, 5 whys, fix order is stated once');
	assert.match(text, /typo carve-out/, 'the typo carve-out is named');
	assert.match(text, /snag stop-line/, 'the snag stop-line is named');
	assert.match(text, /2 tries vs 2 rounds/, 'the 2 tries vs 2 rounds line is named');
	assert.ok(anchorsOf(text).includes('failure-response'), 'failure-response stays');
	assert.ok(anchorsOf(text).includes('fix-round-limit'), 'the new fix-round-limit rule lives here');
	assert.ok(Buffer.byteLength(text) < 14000, 'the file stays under 14,000 B');
	assert.ok(isAscii(text), 'the file is ASCII');
});

// why: doc claim: rules/code.md carries W2.8 added-lines scan and code-wins vs Tier-0 ADR supremacy
// planted: {"file":"rules/code.md","was":"W2.8 added-lines scan","to":"W2.8 added-lines scam"}
test('K349 K402 rules/code.md carries W2.8 added-lines scan and code-wins vs Tier-0 ADR supremacy -> U3-S1', () => {
	const text = need('rules/code.md');
	assert.equal(count(text, 'W2.8 added-lines scan'), 1, 'the W2.8 added-lines scan is stated once');
	assert.match(text, /code wins on conventions/, 'code wins on conventions');
	assert.match(text, /Tier-0\/ADR supremacy/, 'Tier-0 and ADR supremacy outrank code');
	assert.ok(anchorsOf(text).includes('code-standards'), 'code-standards stays');
	assert.ok(Buffer.byteLength(text) < 14000, 'the file stays under 14,000 B');
	assert.ok(isAscii(text), 'the file is ASCII');
});

// why: doc claim: rules/project-adapter.md defaults cloudPush off and consolidated rules restore all v12 R2F-1 clauses
// planted: {"file":"rules/project-adapter.md","was":"cloudPush defaults to off","to":"cloudPush defaults to on"}
// planted: {"file":"rules/agent-teams.md","was":"no agent runs until the contract is approved","to":"no agent runs until the contract is drafted"}
test('K298 rules/project-adapter.md defaults cloudPush off and rules/*.md restore all v12 R2F-1 clauses -> U3-S1', () => {
	const adapter = need('rules/project-adapter.md');
	assert.equal(count(adapter, 'cloudPush defaults to off'), 1, 'cloudPush defaults to off, stated once');
	const all = [...ruleFiles(), 'rules/_parts/agents-head.md'].map((f) => need(f)).join('\n');
	// One clause per v12 recall key the rules diet must keep: Q3, Q5, Q6, Q7, Q8, Q11, Q13.
	const clauses = { Q3: /resume packet/, Q5: /rendered wireframe/, Q6: /hypothes/i, Q8: /measuring each saving/i, Q11: /never by wildcard/, Q13: /starts on its own/ };
	for (const [q, re] of Object.entries(clauses)) assert.match(all, re, `the rules keep the v12 ${q} clause`);
	// Q7's words are looked for in the rule that holds them: a heading or an index line that names the contract is not it.
	const teams = need('rules/agent-teams.md');
	for (const re of [/no agent runs until the contract is approved/, /\(ASK: show the table and reasons\)/, /\| Role \| The distinct question ONLY this role asks \|/]) assert.match(teams, re, 'the rules keep the v12 Q7 clause');
	assert.ok(all.includes(kit.CLOSEOUT_RULE), 'the closeout rule text the cue quotes is kept word for word');
	assert.ok(need('rules/tracking-and-handoff.md').includes(kit.CLOSEOUT_RULE), 'CLOSEOUT_RULE stays in tracking-and-handoff.md');
});

// why: doc claim: rules modules and builder-lessons.md embed Weekly 6, 9, 11, 12, 13, 18, 19, H3, Intake 37, and 50
// planted: {"file":"rules/_parts/agents-head.md","was":"## Hook Mirrors (Turn-0 Parity)","to":"## Hook Mirror (Turn-0 Parity)"}
test('rules/agent-teams.md security.md testing.md git-and-release.md and builder-lessons.md embed Weekly 6 9 11 12 13 18 19 H3 Intake 37 50 -> U3-S2', () => {
	const teams = need('rules/agent-teams.md');
	assert.match(teams, /prefer scanner, researcher or Explore over general-purpose/, 'Weekly 13');
	assert.match(teams, /Golden River/, 'Intake 37 names Golden River');
	assert.match(teams, /SB1-3/, 'Intake 37 names SB1-3');
	assert.match(teams, /unit-lock\.mjs/, 'the pre-spawn unit-lock step');
	assert.match(teams, /Rules every brief carries/, 'the brief block stays');
	const head = need('rules/_parts/agents-head.md');
	assert.equal(count(head, '## Hook Mirrors (Turn-0 Parity)'), 1, 'Weekly 19 heading, once');
	assert.match(head, /unit-lock\.mjs/, 'the pre-spawn unit-lock step is in the agents head too');
	const security = need('rules/security.md');
	assert.match(security, /unrecorded repo/, 'Weekly 18 names the unrecorded repo');
	assert.match(security, /Read before you run/, 'Weekly 18 reads before it runs');
	assert.match(security, /MCP/, 'Weekly 9 names MCP');
	assert.match(security, /skill:\/\//, 'Weekly 9 names the skill:// resource');
	const testing = need('rules/testing.md');
	assert.match(testing, /3-tier verification gate/, 'H3 names the 3-tier verification gate');
	assert.match(testing, /exit-masking/, 'Weekly 12 names the exit-masking pipe');
	const release = need('rules/git-and-release.md');
	assert.match(release, /Choice C/, 'Intake 50 names Choice C');
	assert.match(release, /Lead Visual value card/, 'Intake 50 names the Lead Visual value card');
	const lessons = need('rules/_parts/builder-lessons.md');
	const precedence = 'For current codebase state (paths, exports, flags, conventions), verified live code beats stale docs or notes (flag the stale doc); locked specs, plans, failing tests (`rule:test-integrity`), and security rules (`rule:security-standards`) govern what code must do.';
	assert.ok(lessons.includes(precedence), 'Weekly 6 sentence is in builder-lessons.md word for word');
	assert.match(lessons, /exit-masking/, 'Weekly 12 is in builder-lessons.md');
	assert.ok(isAscii(lessons) && lessons.trim().length > 200, 'builder-lessons.md is ASCII and real');
	assert.doesNotMatch(lessons, tagRe, 'builder-lessons.md cites no retired rule id');
	// pin: 4 (owner-locked Weekly 6 precedence clause)
	for (const f of ['rules/core.md', 'user/CLAUDE.md']) assert.match(need(f), /verified live code beats stale docs or notes/, `${f} carries the Weekly 6 split`);
	const userMd = need('user/CLAUDE.md');
	assert.match(userMd, /@AGENTS\.md/, 'Weekly 11 names @AGENTS.md');
	assert.match(userMd, /suppress/i, 'Weekly 11 says a CLAUDE file suppresses AGENTS.md');
	for (const f of ['rules/agent-teams.md', 'rules/security.md', 'rules/testing.md', 'rules/git-and-release.md']) assert.ok(Buffer.byteLength(need(f)) < 14000, `${f} stays under 14,000 B`);
});

// why: doc claim: size-baseline.json, project AGENTS.md, CLAUDE.md, and INDEX.md stay under 22000 B
// planted: {"file":"project/.kit/size-baseline.json","was":"\"capBytes\": 22000","to":"\"capBytes\": 22001"}
test('NEW-7 K295 size-baseline.json project AGENTS.md CLAUDE.md and INDEX.md stay under 22000 B -> U3-S3', () => {
	const base = jsonOf('project/.kit/size-baseline.json');
	assert.equal(base.version, 1, 'the baseline is version 1');
	assert.equal(base.capBytes, 22000, 'the cap is the 22,000 B standing-rules cap');
	const names = ['project/AGENTS.md', 'project/CLAUDE.md', 'project/standards/INDEX.md'];
	assert.deepEqual(Object.keys(base.files).sort(), names, 'the baseline names the three standing-rule files');
	for (const f of names) {
		const size = Buffer.byteLength(need(f));
		assert.ok(Number.isInteger(base.files[f]) && base.files[f] > 0, `${f} has a recorded size`);
		assert.ok(base.files[f] <= base.capBytes, `${f} recorded size is within the cap`);
		assert.ok(size <= base.capBytes, `${f} is ${size} B, over the 22,000 B cap`);
		assert.ok(size <= base.files[f], `${f} (${size} B) has grown past its recorded baseline ${base.files[f]} B`);
	}
	assert.match(need('project/CLAUDE.md'), /@AGENTS\.md/, 'project/CLAUDE.md keeps its @AGENTS.md import');
	assert.match(need('project/CLAUDE.md'), /resume-packet\.mjs check/, 'project/CLAUDE.md keeps the resume packet check');
	const py = need('project/.claude/rules/python-ml.md');
	assert.match(py, /^---\npaths:/, 'python-ml.md opens with a paths front matter');
	assert.match(py, /\*\*\/\*\.py/, 'python-ml.md applies to Python files');
	assert.match(py, /RANDOM_STATE/, 'python-ml.md holds the RANDOM_STATE rule');
	assert.ok(isAscii(py), 'python-ml.md is ASCII');
});

// why: doc claim: docs/migrations/2.0.0-retired.json enforces exact 47 surviving plus 43 retired equals 90 bijection
// planted: {"file":"docs/migrations/2.0.0-retired.json","was":"\"id\": \"pr-body\"","to":"\"id\": \"pr-bodyx\""}
test('docs/migrations/2.0.0-retired.json enforces exact 47 surviving plus 43 retired equals 90 bijection -> U3-S4', () => {
	const map = jsonOf('docs/migrations/2.0.0-retired.json');
	assert.equal(map.version, '2.0.0', 'the map is for 2.0.0');
	assert.equal(map.surviving.length, 47, '47 surviving rules');
	assert.equal(map.retired.length, 43, '43 retired rules');
	const retiredIds = map.retired.map((e) => e.id);
	assert.deepEqual([...retiredIds].sort(), [...RETIRED_IDS].sort(), 'the retired ids are the owner list, each once');
	assert.deepEqual([...map.surviving], [...SURVIVING], 'the surviving ids are the 46 kept plus fix-round-limit, sorted');
	assert.equal(new Set([...map.surviving, ...retiredIds]).size, 90, '47 + 43 = 90 distinct ids, none in both lists');
	const by = (a) => map.retired.filter((e) => e.action === a).length;
	assert.deepEqual([by('fold'), by('move'), by('remove')], [21, 15, 7], '21 fold + 15 move + 7 remove');
	const moves = { 'sweep-tiers': 'user/skills/pre-pr-sweep/references/tiers.md', 'craft-floor': 'user/skills/ui-craft/references/craft-floor.md', diagrams: 'user/skills/ui-craft/references/diagrams.md', 'handoff-message-structure': 'user/skills/closeout/references/handoff-template.md', 'patterns-and-dispatch': 'user/skills/agent-team-build/references/patterns-and-dispatch.md', 'pr-body': 'user/skills/pr-body/SKILL.md', 'release-notes': 'user/skills/release-notes/SKILL.md', 'decision-documents': 'user/skills/adr/SKILL.md' };
	const anchors = new Map(ruleFiles().map((f) => [f, anchorsOf(need(f))]));
	assert.deepEqual([...anchors.values()].flat().sort(), [...SURVIVING], 'the rules/*.md anchors are exactly the 47 surviving ids');
	for (const e of map.retired) {
		assert.ok(typeof e.decisionRef === 'string' && e.decisionRef.length > 0, `${e.id} names its decision`);
		assert.ok(['approved', 'pending-saturday-signoff'].includes(e.approvalStatus), `${e.id} has a known approval status`);
		if (moves[e.id]) { assert.equal(e.action, 'move', `${e.id} moves`); assert.equal(e.preservedIn, moves[e.id], `${e.id} lands where U2 put it`); }
		if (e.action === 'remove') { assert.equal(e.preservedIn, null, `${e.id} is removed, so it keeps nowhere`); continue; }
		if (e.action === 'move') { assert.match(e.preservedIn, /^user\/skills\/[a-z-]+\/[A-Za-z0-9._\/-]+$/, `${e.id} moves into a skill file`); assert.equal(fs.existsSync(abs(e.preservedIn)), true, `${e.preservedIn} exists`); continue; }
		assert.equal(e.action, 'fold', `${e.id} has a known action`);
		const m = /^(rules\/[a-z-]+\.md)#([a-z0-9-]+)$/.exec(e.preservedIn || '');
		assert.ok(m, `${e.id} folds into a rules file anchor`);
		assert.ok((anchors.get(m[1]) || []).includes(m[2]) && SURVIVING.includes(m[2]), `${e.id} folds into a surviving rule`);
	}
	assert.ok(isAscii(JSON.stringify(map)), 'the map is ASCII');
});

// why: catches scripts/pre-grade-check.mjs exports PINNED_U0A_ALLOWLIST of 17 frozen occurrences across 5 files skips docs/builds/*.json and fails closed on caps.skill (U3 U3-S4)
// planted: {"file":"scripts/pre-grade-check.mjs","was":"export const PINNED_U0A_ALLOWLIST","to":"export const PINNED_U0A_ALLOWLIZT"}
// planted: {"file":"scripts/pre-grade-check.mjs","was":"'docs/builds/'","to":"'docs/buildz/'"}
test('scripts/pre-grade-check.mjs exports PINNED_U0A_ALLOWLIST of 17 frozen occurrences across 5 files skips docs/builds/*.json and fails closed on caps.skill -> U3-S4', async () => {
	const mod = await grader();
	assert.equal(typeof mod.preGradeCheck, 'function', 'preGradeCheck is exported');
	assert.ok(mod.PINNED_U0A_ALLOWLIST, 'PINNED_U0A_ALLOWLIST is exported');
	assert.deepEqual({ ...mod.PINNED_U0A_ALLOWLIST }, {}, 'the allowlist is retired to empty after U0a unlock');
	assert.equal(Object.isFrozen(mod.PINNED_U0A_ALLOWLIST), true, 'the allowlist is frozen');
	assert.equal(Object.values(mod.PINNED_U0A_ALLOWLIST).reduce((a, b) => a + b, 0), 0, '0 occurrences remain allowlisted');
	// The formerly pinned files now hold 0 retired tags: any retired tag added back fails the check.
	for (const [rel, n] of Object.entries(PINNED)) assert.equal((need(rel).match(tagRe) || []).length, n, `${rel} holds ${n} retired tags`);
	// docs/builds/*.json are records of past builds: their retired tags are history.
	const history = fixture({ 'docs/builds/1.55.2.json': `{"text":"${RETIRED_TAG}"}` });
	assert.deepEqual(faultsOf(mod.preGradeCheck(history, { baseRef: 'HEAD' })), [], 'a retired tag in docs/builds is skipped');
	const clean = fixture({ 'user/kit-tools/merge-gate.mjs': '// rule:ci-gate\n' });
	assert.deepEqual(faultsOf(mod.preGradeCheck(clean, { baseRef: 'HEAD' })), [], 'a formerly pinned file with 0 retired tags is clean');
	const one = fixture({ 'user/kit-tools/merge-gate.mjs': `// ${RETIRED_TAG}\n` });
	assert.match(faultsOf(mod.preGradeCheck(one, { baseRef: 'HEAD' })).join('\n'), /merge-gate\.mjs/, 'even one retired tag in a formerly pinned file is named');
	const more = fixture({ 'user/kit-tools/merge-gate.mjs': `// ${RETIRED_TAG}\n// ${RETIRED_TAG}\n` });
	assert.match(faultsOf(mod.preGradeCheck(more, { baseRef: 'HEAD' })).join('\n'), /merge-gate\.mjs/, 'a formerly pinned file over 0 retired tags is named');
	const noCap = fixture({ 'kit.config.json': JSON.stringify({ caps: { module: 14000 } }), 'user/skills/small/SKILL.md': '# small\n' });
	assert.match(faultsOf(mod.preGradeCheck(noCap, { baseRef: 'HEAD' })).join('\n'), /caps\.skill/, 'no caps.skill fails closed');
});

// why: doc claim: kit.config.json repoints roles rules, adds 43 retiredRules map, and caps.skill 14000 preserving B5A denied
// planted: {"file":"kit.config.json","was":"\"skill\": 14000","to":"\"skill\": 14001"}
test('kit.config.json repoints roles.*.rules adds 43 retiredRules map and caps.skill 14000 preserving retired.project/user and B5A denied -> U3-S5', () => {
	const cfg = jsonOf('kit.config.json');
	const map = jsonOf('docs/migrations/2.0.0-retired.json');
	assert.equal(count(need('kit.config.json'), '"skill": 14000'), 1, 'caps.skill 14000 is written once');
	assert.equal(cfg.caps.skill, 14000, 'caps.skill is 14000');
	assert.deepEqual([cfg.caps.module, cfg.caps.agentsMd, cfg.caps.sessionStart, cfg.caps.realLoad], [14000, 22000, 45500, 80000], 'the other caps are untouched');
	assert.deepEqual(Object.keys(cfg.retiredRules).sort(), [...RETIRED_IDS].sort(), 'retiredRules names the 43 retired ids');
	for (const e of map.retired) assert.deepEqual(cfg.retiredRules[e.id], { action: e.action, to: e.preservedIn }, `retiredRules.${e.id} matches the migration map`);
	// The install map the engine reads stays as it was (kit.mjs reads cfg.retired).
	assert.deepEqual(cfg.retired, { project: { '_Working Standards.md': 'AGENTS.md', '.claude/attribution.mjs': ['.claude/pr-body-audit.mjs', '.claude/pr-body-audit-lean.mjs'] }, user: { 'kit-tools/kit-start.sh': 'kit-tools/kit-start.cjs', 'skills/plan-feature/references/explore-and-options.md': ['skills/brainstorm/references/question-craft.md', 'skills/plan-feature/SKILL.md'] } }, 'retired.project and retired.user are intact');
	for (const [role, r] of Object.entries(cfg.roles)) {
		for (const id of r.rules) assert.ok(map.surviving.includes(id), `roles.${role}.rules names ${id}, which must be a surviving rule`);
		assert.ok(r.denied.includes('Workflow'), `roles.${role}.denied keeps Workflow`);
	}
	assert.deepEqual(cfg.roles['test-reviewer'].tools, ['Read', 'Grep', 'Glob'], 'the test-reviewer keeps read-only tools');
	assert.deepEqual(cfg.roles.builder.denied, ['WebFetch', 'WebSearch', 'Agent', 'Workflow'], 'the builder keeps its denied tools');
});

// why: doc claim: 15 memory files and static project docs repoint all retired tags with zero slots.mjs regressions
test('O5b 15 memory/*.md files and static project docs repoint all retired tags with zero slots.mjs regressions -> U3-S5', () => {
	need('docs/migrations/2.0.0-retired.json');
	const memory = ['review-and-sweeps', 'git-and-pr-workflow', 'autonomous-loop-mode', 'code-and-comment-style', 'collaboration-and-decisions', 'findings-pipeline', 'goals-and-design-thinking', 'measurement-and-evals', 'outward-writing', 'quality-gates', 'release-and-deploy', 'remote-and-outward-actions', 'session-and-context-hygiene', 'shell-and-tooling', 'visual-and-ux-design'].map((n) => `memory/${n}.md`);
	assert.equal(memory.length, 15, 'the plan names 15 memory files');
	const docs = ['project/.claude/kit/improvement-report-example.md', 'project/_Loop Learnings.md', 'project/_Session Log.md', 'project/_Start Here.md', 'project/_Templates/_Component Spec Template.md', 'project/_Templates/_PR Body Template.md', 'project/_Templates/_Session Log Template.md'];
	const stale = [];
	for (const f of [...memory, ...docs]) for (const m of need(f).matchAll(tagRe)) stale.push(`${f}: ${m[0]}`);
	assert.deepEqual(stale, [], 'no retired rule tag is left in the 15 memory files or the 7 project docs');
	assert.deepEqual(slotsIn(need('project/.claude/kit/improvement-report-example.md')), [], 'the improvement report example holds no slots.mjs slot');
});

// why: catches kit.mjs build deterministically regenerates 18 derived outputs and tracked project/.agents/skills/ mirror (U3 U3-S6)
test('kit.mjs build deterministically regenerates 18 derived outputs and tracked project/.agents/skills/ mirror -> U3-S6', () => {
	need('rules/_parts/builder-lessons.md');
	const out = kit.build({ kit: KIT });
	const derived = [...out.keys()].filter((k) => /^project\/\.claude\/rules\/[^/]+\.md$/.test(k) || /^project\/standards\/(?!INDEX)[^/]+\.md$/.test(k) || /^user\/skills\/[a-z-]+-rules\/SKILL\.md$/.test(k));
	assert.equal(derived.length, 18, `18 derived rule outputs, got ${derived.length}`);
	const stale = [];
	for (const k of [...derived, 'project/AGENTS.md', 'project/standards/INDEX.md']) if (lf(String(out.get(k))) !== need(k)) stale.push(k);
	assert.deepEqual(stale, [], 'the committed derived outputs equal what the build makes');
	// pin: 4 (owner-locked Weekly 6 precedence clause carried into built skills)
	for (const k of ['builder-rules', 'tester-rules', 'reviewer-rules']) assert.match(out.get(`user/skills/${k}/SKILL.md`), /verified live code beats stale docs or notes/, `${k} carries the builder-lessons text`);
	const mirror = 'project/.agents/skills/pre-pr-sweep/approve.mjs';
	assert.equal(out.has(mirror), true, 'the build makes the approve.mjs mirror');
	const tracked = spawnSync('git', ['ls-files', 'project/.agents/skills'], { cwd: KIT, encoding: 'utf8' });
	assert.equal(tracked.status, 0, tracked.stderr);
	assert.ok(tracked.stdout.split('\n').includes(mirror), 'the mirror is tracked in git');
	assert.equal(need(mirror), lf(fs.readFileSync(abs('user/skills/pre-pr-sweep/approve.mjs'), 'utf8')), 'the mirror is the user copy');
	assert.deepEqual(fs.readdirSync(abs('project/.agents/skills')).filter((d) => d.endsWith('-rules')), [], 'the mirror holds no *-rules skill');
	for (const k of out.keys()) if (k.startsWith('project/.agents/skills/')) assert.equal(lf(String(out.get(k))), need(k), `${k} equals the tracked mirror`);
});

// why: doc claim: 47 consolidated rules stay under 14000 B and preserve kit-recall, kit-rules-block, and what-holds parity pins
test('U3 preserves three structural parity pins kit-recall kit-rules-block and what-holds under 14000 B -> U3-S6', () => {
	const files = ruleFiles();
	const ids = files.flatMap((f) => anchorsOf(need(f)));
	assert.equal(ids.length, 47, `47 rules in rules/*.md, got ${ids.length}`);
	for (const f of files) assert.ok(Buffer.byteLength(need(f)) < 14000, `${f} is under 14,000 B`);
	// kit-recall:680-686: approve.mjs and the missing-user-layer sentence, in the pre-pr-deep-sweep rule and without resweepOf.
	for (const f of ['rules/agent-teams.md', 'rules/reviews-and-findings.md']) {
		const text = need(f);
		assert.match(text, /`approve\.mjs` \(its command.*"Kit tools this session"\)/, f);
		// pin: 2 (structural parity pin matching kit-recall:685 lead stop order when approve.mjs is missing)
		assert.match(text, /not there, the kit's user layer is not installed: say so; the owner says yes/, f);
	}
	const sweep = need('rules/reviews-and-findings.md');
	assert.ok(anchorsOf(sweep).includes('pre-pr-deep-sweep'), 'pre-pr-deep-sweep lives in reviews-and-findings.md');
	assert.doesNotMatch(sweep, /resweepOf/, 'one sweep per branch: no resweepOf');
	// kit-rules-block:42-46: the brief block under swarm-contract.
	const teams = need('rules/agent-teams.md');
	assert.ok(anchorsOf(teams).includes('swarm-contract'), 'swarm-contract lives in agent-teams.md');
	assert.match(teams, new RegExp('\\*\\*Rules every brief carries\\*\\*'), 'the brief block heading stays');
	assert.ok(teams.includes('<PROJECT NAME>') && teams.includes('Confirmation phrase:'), 'the block keeps its slot and its phrase line');
	// what-holds:23-38: the section in the agents head and in the built AGENTS.md.
	for (const f of ['rules/_parts/agents-head.md', 'project/AGENTS.md']) assert.match(need(f), /^## What holds where\b/m, `${f} keeps What holds where`);
	assert.match(need('rules/testing.md'), /default 3 minutes/, 'testing.md keeps the default 3 minutes');
});

// why: catches bypass: pre-grade-check rejects unallowlisted retired tag missing baseRef or non-positive caps.skill (U3 U3-S4)
// planted: {"file":"scripts/pre-grade-check.mjs","was":"if (!(caps?.skill > 0) || size > caps.skill)","to":"if ((caps?.skill > 0) || size > caps.skill)"}
// planted: {"file":"scripts/pre-grade-check.mjs","was":"if (typeof baseRef !== 'string' || baseRef === '')","to":"if (typeof baseRef !== 'string' && baseRef === '')"}
// planted: {"file":"scripts/pre-grade-check.mjs","was":"PINNED_U0A_ALLOWLIST[rel] ?? 0","to":"PINNED_U0A_ALLOWLIST[rel] ?? 99"}
test('bypass: pre-grade-check rejects unallowlisted retired tag missing baseRef or non-positive caps.skill -> U3-S4', async () => {
	const { preGradeCheck } = await grader();
	const clean = fixture();
	assert.deepEqual(faultsOf(preGradeCheck(clean, { baseRef: 'HEAD' })), [], 'the clean tree passes');
	const tagged = fixture({ 'rules/code.md': `# Code\n\n## Code Standards {#code-standards}\n\nSee ${RETIRED_TAG}.\n` });
	const res = preGradeCheck(tagged, { baseRef: 'HEAD' });
	assert.equal(res.ok, false, 'a retired tag outside the allowlist fails the check');
	assert.match(faultsOf(res).join('\n'), new RegExp(`${RETIRED_TAG}[^\\n]*rules/code\\.md`), 'the fault names the tag and the file');
	for (const bad of [undefined, '', null, 7]) assert.match(faultsOf(preGradeCheck(clean, { baseRef: bad })).join('\n'), /baseRef is missing/, `baseRef ${JSON.stringify(bad)} fails closed`);
	assert.match(faultsOf(preGradeCheck(clean, {})).join('\n'), /baseRef is missing/, 'no options fails closed on baseRef');
	for (const bad of ['-x', 'a b']) assert.match(faultsOf(preGradeCheck(clean, { baseRef: bad })).join('\n'), /not a usable git ref/, `baseRef ${JSON.stringify(bad)} never reaches git`);
	assert.match(faultsOf(preGradeCheck(clean, { baseRef: 'no-such-ref' })).join('\n'), /does not resolve/, 'a baseRef git cannot resolve fails closed');
	const plain = fixture({}, { repo: false });
	for (const ref of ['HEAD', 'no-such-ref']) assert.match(faultsOf(preGradeCheck(plain, { baseRef: ref })).join('\n'), /not a git repository/i, `a folder that is no repo fails closed on ${ref}`);
	const skill = (n) => ({ 'user/skills/big/SKILL.md': `# big\n${'x'.repeat(n)}`.slice(0, n) });
	for (const caps of [{ module: 14000 }, { module: 14000, skill: 0 }, { module: 14000, skill: -1 }]) {
		const root = fixture({ 'kit.config.json': JSON.stringify({ caps }), ...skill(100) });
		assert.match(faultsOf(preGradeCheck(root, { baseRef: 'HEAD' })).join('\n'), /caps\.skill/, `caps ${JSON.stringify(caps)} fails closed`);
	}
	assert.deepEqual(faultsOf(preGradeCheck(fixture(skill(14000)), { baseRef: 'HEAD' })), [], 'a skill of exactly 14,000 B passes');
	assert.match(faultsOf(preGradeCheck(fixture(skill(14001)), { baseRef: 'HEAD' })).join('\n'), /user\/skills\/big\/SKILL\.md/, 'a skill of 14,001 B is named');
});

// why: catches repeat: kit.mjs build and pre-grade-check run twice produce byte-identical outputs and verdicts (U3 U3-S6)
test('repeat: kit.mjs build and pre-grade-check run twice produce byte-identical outputs and verdicts -> U3-S6', async () => {
	const { preGradeCheck } = await grader();
	need('rules/_parts/builder-lessons.md');
	const a = kit.build({ kit: KIT });
	const b = kit.build({ kit: KIT });
	assert.deepEqual([...a.entries()], [...b.entries()], 'two builds make the same files in the same order');
	const dirty = fixture({ 'rules/code.md': `# Code\n\n## Code Standards {#code-standards}\n\n${RETIRED_TAG} ${RETIRED_TAG}\n` });
	assert.deepEqual(preGradeCheck(dirty, { baseRef: 'HEAD' }), preGradeCheck(dirty, { baseRef: 'HEAD' }), 'two runs on a faulty tree give one verdict');
	const first = preGradeCheck(KIT, { baseRef: 'HEAD' });
	assert.deepEqual(faultsOf(first), [], 'the kit tree itself passes the pre-grade check');
	assert.deepEqual(preGradeCheck(KIT, { baseRef: 'HEAD' }), first, 'two runs on the kit tree give one verdict');
});

// why: catches fail-closed: pre-grade-check given corrupt 2.0.0-retired.json or deleted graded file fails closed and fault is logged (U3 U3-S4)
// planted: {"file":"scripts/pre-grade-check.mjs","was":"retired map unreadable","to":"retired map unreadablx"}
// planted: {"file":"scripts/pre-grade-check.mjs","was":"graded file missing","to":"graded file missinx"}
// planted: {"file":"scripts/pre-grade-check.mjs","was":"pre-grade fault:","to":"pre-grade faulx:"}
test('fail-closed: pre-grade-check given corrupt 2.0.0-retired.json or deleted graded file fails closed and fault is logged -> U3-S4', async () => {
	const { preGradeCheck } = await grader();
	const log = path.join(kitTemp.makeTemp('pregrade-log-'), 'faults.log');
	const corrupt = fixture({ 'docs/migrations/2.0.0-retired.json': '{"version":' });
	const res = preGradeCheck(corrupt, { baseRef: 'HEAD', logPath: log });
	assert.equal(res.ok, false, 'a corrupt retired map fails the check');
	assert.match(faultsOf(res).join('\n'), /retired map unreadable/, 'the fault says the map is unreadable');
	assert.equal(fs.existsSync(log), true, 'the fault is logged');
	assert.match(fs.readFileSync(log, 'utf8'), /pre-grade fault: .*retired map unreadable/, 'the log line names the fault');
	assert.match(faultsOf(preGradeCheck(fixture({ 'docs/migrations/2.0.0-retired.json': null }), { baseRef: 'HEAD' })).join('\n'), /retired map unreadable/, 'a missing retired map fails closed');
	assert.match(faultsOf(preGradeCheck(fixture({ 'kit.config.json': 'not json' }), { baseRef: 'HEAD' })).join('\n'), /kit\.config\.json/, 'a corrupt kit.config.json fails closed');
	const gone = fixture({ 'user/skills/pr-body/SKILL.md': null });
	// pin: 1 (machine-checked pre-grade fault format naming the missing path)
	assert.match(faultsOf(preGradeCheck(gone, { baseRef: 'HEAD' })).join('\n'), /graded file missing: user\/skills\/pr-body\/SKILL\.md/, 'a deleted graded file is named');
	// The command line says the same: exit 1, the fault on stderr, the fault in the log.
	const cliLog = path.join(kitTemp.makeTemp('pregrade-cli-'), 'cli.log');
	const r = spawnSync(process.execPath, [abs('scripts/pre-grade-check.mjs'), '--root', gone, '--base', 'HEAD', '--log', cliLog], { encoding: 'utf8', timeout: 60000 });
	assert.equal(r.status, 1, `the command exits 1 on a fault: ${r.stderr}`);
	assert.match(r.stderr, /pre-grade fault: graded file missing/, 'the command prints the fault');
	assert.match(fs.readFileSync(cliLog, 'utf8'), /graded file missing/, 'the command logs the fault');
	const ok = spawnSync(process.execPath, [abs('scripts/pre-grade-check.mjs'), '--root', fixture(), '--base', 'HEAD'], { encoding: 'utf8', timeout: 60000 });
	assert.equal(ok.status, 0, `the command exits 0 on a clean tree: ${ok.stderr}`);
});

// why: catches a graded file dropped from git but left on disk, which only the diff against the base shows
// planted: {"file":"scripts/pre-grade-check.mjs","was":"if (m) missing(m[1]);","to":"if (m) void m[1];"}
// planted: {"file":"scripts/pre-grade-check.mjs","was":"if (!gone.ok) faults.add(","to":"if (!gone) faults.add("}
test('fail-closed: a graded file removed from the index, or a diff git cannot run, fails the check', async () => {
	const { preGradeCheck } = await grader();
	const root = fixture();
	gitIn(root, 'rm', '--cached', '-q', 'user/skills/pr-body/SKILL.md');
	assert.equal(fs.existsSync(path.join(root, 'user/skills/pr-body/SKILL.md')), true, 'the file is still on disk');
	assert.deepEqual(faultsOf(preGradeCheck(root, { baseRef: 'HEAD' })), ['graded file missing: user/skills/pr-body/SKILL.md'], 'the diff against the base names it');
	const broken = fixture();
	fs.writeFileSync(path.join(broken, '.git', 'index'), 'not an index');
	assert.match(faultsOf(preGradeCheck(broken, { baseRef: 'HEAD' })).join('\n'), /git diff failed for graded files/, 'a failed diff is never read as nothing deleted');
});

// why: catches a hollow or self-contradicting retired map that skips the tag scan and passes clean
test('fail-closed: a retired map with empty lists, bad ids, overlaps or a lost destination is unreadable', async () => {
	const { preGradeCheck } = await grader();
	const dest = 'rules/code.md#code-standards';
	const entry = (id, action, preservedIn) => ({ id, action, preservedIn });
	const good = [entry('pr-body', 'fold', dest)];
	const verdict = (surviving, retired) => faultsOf(preGradeCheck(fixture({ 'docs/migrations/2.0.0-retired.json': JSON.stringify({ surviving, retired }) }), { baseRef: 'HEAD' }));
	assert.deepEqual(verdict(['code-standards'], good), [], 'the control map is clean');
	const cases = {
		'no retired entry': [['code-standards'], []],
		'no surviving rule': [[], good],
		'a surviving entry that is no string': [['code-standards', 1], good],
		'an empty surviving id': [['code-standards', ''], good],
		'a surviving id twice': [['code-standards', 'code-standards'], good],
		'a null retired entry': [['code-standards'], [null]],
		'a retired id twice': [['code-standards'], [...good, ...good]],
		'an id in both lists': [['code-standards'], [entry('code-standards', 'fold', dest)]],
		'a destination that is no string': [['code-standards'], [entry('pr-body', 'fold', 42)]],
		'an empty destination': [['code-standards'], [entry('pr-body', 'remove', '')]],
		'a fold that keeps nowhere': [['code-standards'], [entry('pr-body', 'fold', null)]],
		'an entry with no destination key': [['code-standards'], [{ id: 'pr-body', action: 'remove' }]],
	};
	for (const [what, [surviving, retired]] of Object.entries(cases)) assert.match(verdict(surviving, retired).join('\n'), /retired map unreadable/, what);
});

// why: catches a rule dropped or added without the migration map saying where it went
test('fail-closed: rule anchors at the head and at the base must match the retired map', async () => {
	const { preGradeCheck } = await grader();
	const two = '# Code\n\n## Code Standards {#code-standards}\n\n## Extra {#extra-rule}\n';
	assert.match(faultsOf(preGradeCheck(fixture({ 'rules/code.md': two }), { baseRef: 'HEAD' })).join('\n'), /not in the surviving list: extra-rule/, 'a head anchor the map does not list');
	const none = fixture({ 'rules/code.md': '# Code\n' });
	assert.match(faultsOf(preGradeCheck(none, { baseRef: 'HEAD' })).join('\n'), /no heading in rules\/\*\.md: code-standards/, 'a surviving rule with no heading');
	const fenced = '# Code\n\n## Code Standards {#code-standards}\n\n````md\n```\n## Example {#example-only}\n```\n````\n\n~~~\n## Other {#other-example}\n~~~\n';
	assert.deepEqual(faultsOf(preGradeCheck(fixture({ 'rules/code.md': fenced }), { baseRef: 'HEAD' })), [], 'a heading inside a code block is an example');
	const dropped = fixture({ 'rules/code.md': two });
	fs.writeFileSync(path.join(dropped, 'rules/code.md'), '# Code\n\n## Code Standards {#code-standards}\n');
	assert.match(faultsOf(preGradeCheck(dropped, { baseRef: 'HEAD' })).join('\n'), /base rule extra-rule .*neither surviving nor retired/, 'a base rule that vanished without an entry');
});

// why: catches a retired tag hidden by UTF-16, a stray NUL byte, size, case or a space
test('bypass: pre-grade-check reads UTF-16 and NUL-holding files, faults an oversized one and ignores tag case', async () => {
	const { preGradeCheck } = await grader();
	const wide = Buffer.from(`\ufeffsee ${RETIRED_TAG}\n`, 'utf16le');
	const hidden = {
		'little.md': wide,
		'big-endian.md': Buffer.from(wide).swap16(),
		'zero-byte.md': Buffer.from(`\0 ${RETIRED_TAG}\n`),
		'case.md': `see ${RETIRED_TAG.replace('rule', 'Rule').replace('pr-body', 'PR-Body')}\n`,
		'space.md': `see ${RETIRED_TAG.replace(':', ': ')}\n`,
	};
	for (const [rel, body] of Object.entries(hidden)) {
		const root = fixture({ [rel]: body });
		assert.deepEqual(faultsOf(preGradeCheck(root, { baseRef: 'HEAD' })), [`retired tag ${RETIRED_TAG} in ${rel}`], rel);
	}
	const huge = fixture({ 'huge.md': 'x'.repeat(5 * 1024 * 1024 + 1) });
	assert.match(faultsOf(preGradeCheck(huge, { baseRef: 'HEAD' })).join('\n'), /cannot scan huge\.md/, 'an oversized text file is a fault');
	const binary = fixture({ 'shot.PNG': Buffer.from(`\0 ${RETIRED_TAG}`), 'blob.dat': Buffer.from(`\0 ${RETIRED_TAG}`), '.gitattributes': 'blob.dat binary\n' });
	assert.deepEqual(faultsOf(preGradeCheck(binary, { baseRef: 'HEAD' })), [], 'a known binary extension and a file git marks binary are skipped');
});

// why: catches a skill folder or a skill cap that slips the size check unmeasured
test('fail-closed: a missing user/skills, a skill folder with no SKILL.md or a raised caps.skill fails', async () => {
	const { preGradeCheck } = await grader();
	const bare = fixture({ 'user/skills/big/README.md': 'x'.repeat(20000) });
	assert.match(faultsOf(preGradeCheck(bare, { baseRef: 'HEAD' })).join('\n'), /user\/skills\/big has no SKILL\.md/, 'a folder with no SKILL.md');
	const gone = fixture({ 'user/skills/pr-body/SKILL.md': null });
	assert.match(faultsOf(preGradeCheck(gone, { baseRef: 'HEAD' })).join('\n'), /user\/skills is missing or unreadable/, 'no user/skills folder');
	for (const skill of [14001, 1e300, '14000']) {
		const root = fixture({ 'kit.config.json': JSON.stringify({ caps: { module: 14000, skill } }) });
		assert.match(faultsOf(preGradeCheck(root, { baseRef: 'HEAD' })).join('\n'), /caps\.skill/, `caps.skill ${JSON.stringify(skill)}`);
	}
});

// why: pin: catches a standing-rule file grown past its byte cap with no gate reading the baseline
test('fail-closed: pre-grade-check holds every size-baseline file to the cap, counted with LF line ends', async () => {
	const { preGradeCheck } = await grader();
	const BASE = 'project/.kit/size-baseline.json';
	const verdict = (baseline, over = {}) => faultsOf(preGradeCheck(fixture({ [BASE]: typeof baseline === 'string' ? baseline : JSON.stringify(baseline), ...over }), { baseRef: 'HEAD' })).join('\n');
	// #199: project/AGENTS.md also answers to the 20,000 B template cap, so the 22,000 B baseline boundary is read on project/CLAUDE.md.
	const held = { capBytes: 22000, files: { 'project/CLAUDE.md': 1 } };
	assert.equal(verdict(held, { 'project/CLAUDE.md': 'abcdefghi\r\n'.repeat(2200) }), '', '22,000 B once CRLF is read as LF');
	assert.match(verdict(held, { 'project/CLAUDE.md': 'x'.repeat(22001) }), /project\/CLAUDE\.md is 22001 B/, 'a file over the cap');
	assert.match(verdict(held), /project\/CLAUDE\.md.*missing|missing.*project\/CLAUDE\.md/i, 'a listed file that is gone');
	for (const bad of ['{', 'null', '[]']) assert.match(verdict(bad), /size baseline/, `a baseline of ${bad}`);
	for (const capBytes of [0, -1, 22001, '22000', undefined]) assert.match(verdict({ capBytes, files: held.files }, { 'project/CLAUDE.md': 'x' }), /capBytes/, `capBytes ${capBytes}`);
	for (const files of [undefined, {}, []]) assert.match(verdict({ capBytes: 22000, files }), /names no files/, `files ${JSON.stringify(files)}`);
});

// why: guards rule:size-budgets (#199): the AGENTS.md template is held to MAX_AGENTS_TEMPLATE_CAP in LF bytes; the config may only tighten it
test('#199 pre-grade-check holds project/AGENTS.md to a 20,000 B template cap in LF bytes that the config may only lower, and an absent key counts as 20,000', async () => {
	const mod = await grader();
	const { preGradeCheck, MAX_AGENTS_TEMPLATE_CAP } = mod;
	assert.equal(MAX_AGENTS_TEMPLATE_CAP, 20000, 'the code constant is 20,000');
	const cfg = (agentsMdTemplate) => JSON.stringify({ caps: { module: 14000, skill: 14000, ...(agentsMdTemplate === undefined ? {} : { agentsMdTemplate }) } });
	const verdict = (agents, agentsMdTemplate) => faultsOf(preGradeCheck(fixture({ 'kit.config.json': cfg(agentsMdTemplate), 'project/AGENTS.md': agents }), { baseRef: 'HEAD' })).join('\n');
	// No key: the code's cap applies, so U9 passes before U10 names the key; CRLF is read as LF.
	assert.equal(verdict('x'.repeat(19999) + '\n'), '', 'exactly 20,000 B with no key passes');
	assert.equal(verdict('abcdefghi\r\n'.repeat(2000)), '', '20,000 B once CRLF is read as LF passes');
	assert.match(verdict('x'.repeat(20000) + '\n'), /project\/AGENTS\.md is 20001 B against caps\.agentsMdTemplate 20000/, '20,001 B with no key fails');
	// A key may lower the cap, never raise it, and must be a real number.
	assert.equal(verdict('x'.repeat(19999) + '\n', 20000), '', 'the key at the code cap passes');
	assert.match(verdict('x'.repeat(5000), 4999), /is 5000 B against caps\.agentsMdTemplate 4999/, 'a lowered key holds');
	for (const bad of [20001, 22000, 0, -1, '20000', null]) assert.match(verdict('x', bad), /caps\.agentsMdTemplate in kit\.config\.json must be a number from 1 to 20000/, `caps.agentsMdTemplate ${JSON.stringify(bad)}`);
	// A tree with no project/AGENTS.md has nothing to hold.
	assert.equal(faultsOf(preGradeCheck(fixture(), { baseRef: 'HEAD' })).join('\n'), '', 'no template, no fault');
});

// why: catches a retired rule whose preserved heading was renamed while the check still prints clean
// planted: {"file":"scripts/pre-grade-check.mjs","was":"ALLOWLIST = Object.freeze(","to":"ALLOWLIST = Object.assign("}
test('U3a pre-grade-check retires PINNED_U0A_ALLOWLIST to empty frozen object and verifies K537 retired anchors -> U3a-S1', async () => {
	const mod = await grader();
	assert.deepEqual(Object.keys(mod.PINNED_U0A_ALLOWLIST), [], 'the U0a allowlist is retired to an empty object');
	assert.equal(Object.isFrozen(mod.PINNED_U0A_ALLOWLIST), true, 'and stays frozen, so no caller adds an entry back');
	const live = faultsOf(mod.preGradeCheck(KIT, { baseRef: 'HEAD' }));
	assert.deepEqual(live.filter((f) => /retired tag|retired anchor/.test(f)), [], 'the live tree holds no retired tag and every preserved anchor resolves');
	const moved = (preservedIn, rule = '# Code\n\n## Code Standards {#code-standards}\n') => {
		const entry = { id: 'sweep-tiers', action: 'fold', decisionRef: 'D-1', approvalStatus: 'approved', preservedIn };
		const map = JSON.stringify({ version: '2.0.0', surviving: ['code-standards'], retired: [entry] });
		const root = fixture({ 'rules/code.md': rule, 'docs/migrations/2.0.0-retired.json': map });
		return faultsOf(mod.preGradeCheck(root, { baseRef: 'HEAD' })).join('\n');
	};
	assert.equal(moved('rules/code.md#code-standards'), '', 'a destination heading that exists is clean');
	assert.match(moved('rules/code.md#gone-anchor'), /retired anchor missing: rules\/code\.md#gone-anchor/, 'a destination heading that does not exist is a fault');
	const fenced = '# Code\n\n## Code Standards {#code-standards}\n\n```\n## Fenced {#fenced}\n```\n';
	assert.match(moved('rules/code.md#fenced', fenced), /retired anchor missing: rules\/code\.md#fenced/, 'a heading inside a code fence is no anchor');
});

// why: catches pre-grade-check passing clean when rules/ or project/.kit/size-baseline.json is deleted (R2-F7)
// planted: {"file":"scripts/pre-grade-check.mjs","was":"faults.add('rules/ is missing or unreadable');","to":"void 0;"}
test('R2-F7 fail-closed: a deleted rules/ or a size baseline deleted from the tree but kept at HEAD or the base fails', async () => {
	const { preGradeCheck } = await grader();
	const BASE = 'project/.kit/size-baseline.json';
	const verdict = (root, baseRef = 'HEAD') => faultsOf(preGradeCheck(root, { baseRef })).join('\n');
	assert.match(verdict(fixture({ 'rules/code.md': null })), /rules\/ is missing or unreadable/, 'no rules/ folder');
	assert.match(verdict(fixture({ 'rules/code.md': null, rules: 'not a folder\n' })), /rules\/ is missing or unreadable/, 'rules is a file, not a folder');
	const held = JSON.stringify({ capBytes: 22000, files: { 'project/AGENTS.md': 1 } });
	const atHead = fixture({ [BASE]: held, 'project/AGENTS.md': 'x' });
	fs.rmSync(path.join(atHead, BASE));
	assert.match(verdict(atHead), /size baseline/, 'a baseline deleted from the tree but still at HEAD');
	const atBase = fixture({ [BASE]: held, 'project/AGENTS.md': 'x' });
	gitIn(atBase, 'rm', '-q', BASE);
	gitIn(atBase, 'commit', '-q', '-m', 'drop the baseline');
	assert.match(verdict(atBase, 'HEAD~1'), /size baseline/, 'a baseline deleted on the branch but present at the base');
	assert.equal(verdict(fixture()), '', 'control: a full tree with no baseline anywhere is clean');
});

// why: guards rule:code-standards - pre-grade-check.mjs holds no dead slash helper and keeps its empty pinned allowlist
test('pre-grade-check.mjs holds no dead slash helper and keeps its empty pinned allowlist', () => {
	const src = fs.readFileSync(abs('scripts/pre-grade-check.mjs'), 'utf8');
	assert.doesNotMatch(src, /const slash = /, 'the slash helper is called nowhere');
	assert.match(src, /export const PINNED_U0A_ALLOWLIST = Object\.freeze\(\{\}\);/, 'the empty pinned allowlist stays');
});
