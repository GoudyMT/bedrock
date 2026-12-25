// Intake #218 (Option A) + F1 base-trust kit.config.json + bundled #149 emitter fix.
// Covers hotfix Dual-v4 PR-body exemption, base-trust kit.config.json, K184 preservation,
// GRADED parity, L1.2/L1.3/L1.4 enforcement, --no-replace-objects, #149/#218 shadow telemetry,
// and twin byte-parity between user/kit-tools/audits/ and project/.claude/.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as bump from '../user/kit-tools/audits/version-bump-check.mjs';

kitTemp.sessionRoot();

const AUDIT = path.resolve('user/kit-tools/audits/pr-body-audit.mjs');
const REPO_ROOT = path.resolve('.');
const NO_CI = { CI: undefined, GITHUB_ACTIONS: undefined, PR_BASE: undefined };
const PIN_SHA = 'a'.repeat(40);

function git(dir, ...args) {
	return spawnSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
}

function writeFiles(dir, files) {
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(dir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	}
}

function commitAll(dir, msg) {
	const a = git(dir, 'add', '-A');
	assert.equal(a.status, 0, a.stderr);
	const c = git(dir, 'commit', '-qm', msg, '--no-verify');
	assert.equal(c.status, 0, c.stderr);
	return git(dir, 'rev-parse', 'HEAD').stdout.trim();
}

const makeLines = (n, prefix = 'line') => `${Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n')}\n`;

function baseRecordV250(overrides = {}) {
	return {
		version: '2.5.0',
		date: '2026-12-23',
		level: 'minor',
		brand: 'Bedrock',
		buildTitle: 'Scanners and Recall',
		summary: 'Prior release record.',
		lockedItems: ['item-alpha', 'item-beta', 'item-gamma'],
		card: {
			metrics: [],
			supportingMetrics: [],
			noMetricItems: [
				{ id: 'item-alpha', reason: 'guard only' },
				{ id: 'item-beta', reason: 'guard only' },
				{ id: 'item-gamma', reason: 'guard only' },
			],
		},
		items: [
			{ id: 'item-alpha', kind: 'fixed', title: 'Alpha', detail: 'Alpha detail.' },
			{ id: 'item-beta', kind: 'fixed', title: 'Beta', detail: 'Beta detail.' },
			{ id: 'item-gamma', kind: 'fixed', title: 'Gamma', detail: 'Gamma detail.' },
		],
		...overrides,
	};
}

function makeHotfixRepo({
	baseBranch = 'main',
	version = '2.5.0',
	kitConfig = { cardFormat: 'dual', brand: 'Bedrock' },
	record = baseRecordV250(),
	baseExtra = {},
	branchName = 'fix/workflow-guard-hotfix',
	changeFiles = {
		'.github/workflows/workflow-guard.yml': 'name: guard\non: pull_request\n# hardened\n',
		'tests/ci-workflows.test.mjs': 'import assert from "node:assert/strict";\n// added guard check\n',
	},
	deleteFiles = [],
	commitChange = true,
	stageChange = false,
	remoteUrl = 'https://github.com/GoudyMT/bedrock.git',
} = {}) {
	const dir = kitTemp.makeTemp('hotfix-');
	assert.equal(git(dir, 'init', '-q', '-b', baseBranch).status, 0);
	if (remoteUrl) git(dir, 'remote', 'add', 'origin', remoteUrl);
	const baseFiles = {
		VERSION: `${version}\n`,
		'.github/workflows/workflow-guard.yml': 'name: guard\non: pull_request\n',
		'tests/ci-workflows.test.mjs': 'import assert from "node:assert/strict";\n',
		'scripts/helper.mjs': makeLines(40, 'orig'),
		'scripts/a.mjs': makeLines(40, 'a'),
		'scripts/b.mjs': makeLines(40, 'b'),
		'scripts/c.mjs': makeLines(40, 'c'),
		'scripts/d.mjs': makeLines(40, 'd'),
		'scripts/recall-score.mjs': 'export const score = 1;\n',
		'scripts/evil.test.mjs': makeLines(40, 'evil'),
		'rules/core.md': '# Core\n',
		'project/AGENTS.md': '# Project Agents\n',
		'memory/MEMORY.md': '# Memory\n',
		'user/CLAUDE.md': '# User Claude\n',
		'docs/evals/recall-questions.md': '# Questions\n',
		'AGENTS.md': '# Root Agents\n',
		'CLAUDE.md': '# Root Claude\n',
		'.kit/pr-body.json': JSON.stringify({ dimensions: ['Code security'] }),
		'project/.claude/pr-body-audit.mjs': '// audit\n',
		'project/.claude/version-bump-check.mjs': '// bump\n',
		'project/.claude/visuals.mjs': '// visuals\n',
		'.github/workflows/pr-body.yml': 'name: PR body\n',
		...baseExtra,
	};
	if (kitConfig !== null) {
		baseFiles['kit.config.json'] = typeof kitConfig === 'string' ? kitConfig : JSON.stringify(kitConfig, null, 2);
	}
	if (record !== null) {
		baseFiles[`docs/builds/${version}.json`] = JSON.stringify(record, null, 2);
	}
	writeFiles(dir, baseFiles);
	const baseSha = commitAll(dir, 'base commit');
	if (branchName) assert.equal(git(dir, 'checkout', '-q', '-b', branchName).status, 0);
	writeFiles(dir, changeFiles);
	for (const rel of deleteFiles) {
		fs.rmSync(path.join(dir, rel), { force: true });
	}
	let headSha = baseSha;
	if (commitChange && (Object.keys(changeFiles).length > 0 || deleteFiles.length > 0)) {
		headSha = commitAll(dir, 'fix: tighten workflow guard');
	} else if (stageChange) {
		assert.equal(git(dir, 'add', '-A').status, 0);
	}
	return { dir, baseSha, headSha };
}

function hotfixDualBody({
	h1 = '## Workflow Guard Fix (v2.5.0)',
	withVisuals = false,
	visualsBlock = null,
	summaryRow = '| Workflow guard | allowed hook edits | blocks hook edits |',
	whyLine = '- Why: prevents pull requests from bypassing repository hook scripts in CI.',
	impactLine = '- Impact: closes a workflow protection gap immediately.',
	extraHuman = '',
	includeSummaryHeading = true,
	includeReceipts = true,
	nestedFold = false,
} = {}) {
	const vis = visualsBlock !== null
		? visualsBlock
		: withVisuals
			? [
				'### Visuals',
				'',
				`![Chart: guard check flow](https://github.com/GoudyMT/bedrock/raw/${PIN_SHA}/docs/visuals/hotfix-guard.svg)`,
				'What to look at: shows the new hook protection path.',
				'',
			].join('\n')
			: '';
	const receipts = includeReceipts
		? '\n#### Machine receipts\n\n- Covers: hotfix-workflow-guard\n'
		: '';
	const nested = nestedFold
		? '\n<details>\n<summary>Nested</summary>\n\nHidden.\n</details>\n'
		: '';
	return [
		h1,
		'',
		'Tightens workflow guard checks on hook paths. Keeps small security fixes quick to review.',
		'',
		...(vis ? [vis] : []),
		'### 1. Workflow guard protection',
		'- What: blocks unapproved edits to hook scripts in workflow-guard.',
		whyLine,
		'- Before: workflow-guard skipped hook script paths during pull-request checks.',
		'- After: workflow-guard flags every hook script path until owner approval is present.',
		impactLine,
		...(extraHuman ? [extraHuman] : []),
		'',
		'### Safety checks and rollback',
		'- Revert the merge commit to roll back this workflow guard update cleanly.',
		'',
		'**End Human Review**',
		'',
		'---',
		'',
		'**Start Agent Review**',
		'',
		'<details>',
		'<summary>Catch-up record</summary>',
		'',
		...(includeSummaryHeading ? ['### Summary', ''] : []),
		'| Where | Before | After |',
		'|---|---|---|',
		summaryRow,
		'',
		'### Design decisions',
		'',
		'- **Minimal guard update:** touches only the workflow check and its unit test.',
		'',
		'### Verification',
		'',
		'- Workflow unit tests pass locally.',
		'',
		'### Review',
		'',
		'Fix review of `1234567890ab`.',
		'',
		'| Dimension | Result |',
		'|---|---|',
		'| Code security | clean |',
		'',
		'- **High and critical findings:** none.',
		'- **Deferred:** none.',
		'- **Accepted risks:** none.',
		'- **Secrets:** no secrets or account information in the diff.',
		'',
		'Version alignment: YES. No user-facing change.',
		receipts,
		nested,
		'</details>',
		'',
	].join('\n');
}

function legacyValueBody() {
	return [
		'## Workflow: tighten guard check',
		'',
		'Tightens workflow guard checks on hook scripts.',
		'',
		'### Summary',
		'',
		'| Where | Before | After |',
		'|---|---|---|',
		'| Workflow guard | skipped hooks | blocks hooks |',
		'',
		'### Design decisions',
		'',
		'- **Small change:** keeps the guard focused.',
		'',
		'### Verification',
		'',
		'- Unit tests pass.',
		'',
		'### Review',
		'',
		'Fix review of `1234567890ab`.',
		'',
		'| Dimension | Result |',
		'|---|---|',
		'| Code security | clean |',
		'',
		'- **High and critical findings:** none.',
		'- **Deferred:** none.',
		'- **Accepted risks:** none.',
		'- **Secrets:** no secrets or account information in the diff.',
		'',
		'Version alignment: YES. No user-facing change.',
		'',
	].join('\n');
}

function runAudit(dir, bodyText, title = 'fix: protect hook scripts in workflow-guard', extraArgs = [], env = {}) {
	const bodyFile = path.join(dir, 'pr-body-tmp.md');
	fs.writeFileSync(bodyFile, bodyText);
	const merged = { ...process.env, ...NO_CI, ...env };
	for (const [k, v] of Object.entries(merged)) {
		if (v === undefined) delete merged[k];
	}
	const r = spawnSync(process.execPath, [AUDIT, bodyFile, title, ...extraArgs], {
		cwd: dir,
		env: merged,
		encoding: 'utf8',
	});
	return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out: `${r.stdout || ''}${r.stderr || ''}` };
}

// why: catches hotfix PR body failing locally, in CI, with --v4-enforce, with a named base, or with uncommitted edits
test('hotfix exemption passes small CI hotfix locally, in CI, with --v4-enforce, named base, and uncommitted edits', () => {
	// S1_local: local auto-resolves main with PR_BASE unset
	const s1 = makeHotfixRepo();
	const localRes = runAudit(s1.dir, hotfixDualBody());
	assert.equal(localRes.status, 0, localRes.out);
	assert.match(localRes.stdout, /^PASS\s+Visuals: pinned pictures.*hotfix exempt/m);
	assert.match(localRes.stdout, /^PASS\s+H1 is <Title> \(v<version>\)/m);

	// S1_ci: CI=true with valid PR_BASE=main
	const ciRes = runAudit(s1.dir, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', [], { CI: 'true', PR_BASE: 'main' });
	assert.equal(ciRes.status, 0, ciRes.out);

	// S1_enforce: --v4-enforce skips prior-release lockedItems in BOTH L1.2 and L1.3
	const enforceRes = runAudit(s1.dir, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', ['--v4-enforce'], { CI: 'true', PR_BASE: 'main' });
	assert.equal(enforceRes.status, 0, enforceRes.out);
	assert.match(enforceRes.stdout, /^PASS\s+folded Machine receipts cover lockedItems/m);
	assert.doesNotMatch(enforceRes.stdout, /non-metric scope justification/i);

	// S1_named_base: non-default base branch resolved via PR_BASE
	const named = makeHotfixRepo({ baseBranch: 'release/2.5' });
	const namedRes = runAudit(named.dir, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', ['--v4-enforce'], { PR_BASE: 'release/2.5' });
	assert.equal(namedRes.status, 0, namedRes.out);

	// Unstaged working-tree edits are ignored (no working-tree clean filter runs; K61)
	const uncomm = makeHotfixRepo({ commitChange: false, stageChange: false });
	const uncommCheck = bump.hotfixVisualsExemptCheck(uncomm.dir, {});
	assert.equal(uncommCheck.ok, false, 'unstaged working-tree diff must fail closed');
	assert.equal(uncommCheck.exempt, false, 'unstaged working-tree diff must not trigger exemption');
	assert.equal(uncommCheck.reason, 'no changed files against base');

	// Staged-only edit against merge-base
	const staged = makeHotfixRepo({ commitChange: false, stageChange: true });
	const stagedCheck = bump.hotfixVisualsExemptCheck(staged.dir, {});
	assert.equal(stagedCheck.ok, true, stagedCheck.reason);
	assert.equal(stagedCheck.exempt, true, stagedCheck.reason);
	assert.equal(runAudit(staged.dir, hotfixDualBody()).status, 0);
});

// why: catches hotfix exemption breaking when an exempt hotfix optionally carries Visuals or sits right at the 3f/30L boundary
test('hotfix exemption passes optional Visuals (S15), tests-only changes, and exact 3-file/30-line boundary (S16)', () => {
	// S15_exempt_with_visuals: exempt hotfix that includes 1 valid pinned picture still passes
	const s15 = makeHotfixRepo();
	const s15Res = runAudit(s15.dir, hotfixDualBody({ withVisuals: true }), 'fix: protect hook scripts in workflow-guard', ['--v4-enforce']);
	assert.equal(s15Res.status, 0, s15Res.out);

	// Tests-only change (0 non-test files, 0 non-test lines, new test file under tests/*.test.mjs)
	const testsOnly = makeHotfixRepo({
		changeFiles: {
			'tests/new-hotfix.test.mjs': makeLines(80, '// test'),
		},
	});
	const testsRes = runAudit(testsOnly.dir, hotfixDualBody());
	assert.equal(testsRes.status, 0, testsRes.out);

	// S16: exact 3 non-test files and 30 non-test changed lines (10 added lines each across 3 files) + added tests/*.test.mjs
	const s16 = makeHotfixRepo({
		changeFiles: {
			'scripts/a.mjs': makeLines(40, 'a') + makeLines(10, 'add-a'),
			'scripts/b.mjs': makeLines(40, 'b') + makeLines(10, 'add-b'),
			'scripts/c.mjs': makeLines(40, 'c') + makeLines(10, 'add-c'),
			'tests/extra-hotfix.test.mjs': makeLines(120, '// big test'),
		},
	});
	const s16Check = bump.hotfixVisualsExemptCheck(s16.dir, {});
	assert.equal(s16Check.ok, true, s16Check.reason);
	assert.equal(s16Check.exempt, true, s16Check.reason);
	assert.equal(runAudit(s16.dir, hotfixDualBody()).status, 0);
});

// why: catches hotfix exemption leaking past file count, line count, add/delete/binary, empty diff, or measured-move limits
test('hotfix exemption rejects >3 files (S17), >30 lines (S18), VERSION, docs/builds, added/deleted/binary, empty diff, and measured moves', () => {
	assert.equal(typeof bump.hotfixVisualsExemptCheck, 'function', 'hotfixVisualsExemptCheck must be exported');
	// S17: 4 non-test files (even with only 4 lines total)
	const s17 = makeHotfixRepo({
		changeFiles: {
			'scripts/a.mjs': makeLines(40, 'a') + 'extra\n',
			'scripts/b.mjs': makeLines(40, 'b') + 'extra\n',
			'scripts/c.mjs': makeLines(40, 'c') + 'extra\n',
			'scripts/d.mjs': makeLines(40, 'd') + 'extra\n',
		},
	});
	const s17Check = bump.hotfixVisualsExemptCheck(s17.dir, {});
	assert.equal(s17Check.ok, false);
	assert.equal(s17Check.exempt, false);
	assert.match(s17Check.reason, /4 non-test files/i);
	const s17Audit = runAudit(s17.dir, hotfixDualBody());
	assert.equal(s17Audit.status, 1);
	assert.match(s17Audit.stdout, /4 non-test files/i);

	// S18: 1 non-test file with 31 changed lines
	const s18 = makeHotfixRepo({
		changeFiles: { 'scripts/a.mjs': makeLines(40, 'a') + makeLines(31, 'extra') },
	});
	const s18Check = bump.hotfixVisualsExemptCheck(s18.dir, {});
	assert.equal(s18Check.ok, false);
	assert.equal(s18Check.exempt, false);
	assert.match(s18Check.reason, /31 non-test lines/i);
	assert.equal(runAudit(s18.dir, hotfixDualBody()).status, 1);

	// VERSION touched
	const ver = makeHotfixRepo({ changeFiles: { VERSION: '2.5.1\n' } });
	assert.equal(bump.hotfixVisualsExemptCheck(ver.dir, {}).exempt, false);
	assert.equal(runAudit(ver.dir, hotfixDualBody({ h1: '## Workflow Guard Fix (v2.5.1)' })).status, 1);

	// docs/builds/** touched
	const buildRec = makeHotfixRepo({ changeFiles: { 'docs/builds/2.5.0.json': JSON.stringify(baseRecordV250({ summary: 'Edited.' }), null, 2) } });
	assert.equal(bump.hotfixVisualsExemptCheck(buildRec.dir, {}).exempt, false);

	// Added non-test file (A)
	const added = makeHotfixRepo({ changeFiles: { 'scripts/brand-new.mjs': 'export const x = 1;\n' } });
	assert.equal(bump.hotfixVisualsExemptCheck(added.dir, {}).exempt, false);
	assert.match(bump.hotfixVisualsExemptCheck(added.dir, {}).reason, /added non-test/i);

	// Deleted file (D)
	const del = makeHotfixRepo({ changeFiles: {}, deleteFiles: ['scripts/d.mjs'] });
	assert.equal(bump.hotfixVisualsExemptCheck(del.dir, {}).exempt, false);
	assert.match(bump.hotfixVisualsExemptCheck(del.dir, {}).reason, /deleted/i);

	// Binary file changed
	const bin = makeHotfixRepo({
		baseExtra: { 'scripts/data.bin': Buffer.from([0, 1, 2, 3, 0, 4]) },
		changeFiles: { 'scripts/data.bin': Buffer.from([0, 9, 8, 7, 0, 6, 5]) },
	});
	assert.equal(bump.hotfixVisualsExemptCheck(bin.dir, {}).exempt, false);
	assert.match(bump.hotfixVisualsExemptCheck(bin.dir, {}).reason, /binary/i);

	// Empty diff (0 changed files against base)
	const empty = makeHotfixRepo({ changeFiles: {} });
	assert.equal(bump.hotfixVisualsExemptCheck(empty.dir, {}).exempt, false);

	// NG #459: claimed measured move in body denies hotfix exemption even when diff is tiny
	const s7 = makeHotfixRepo();
	const moveAudit = runAudit(s7.dir, hotfixDualBody({ summaryRow: '| Rules size | 27,609 B | 23,834 B |' }));
	assert.equal(moveAudit.status, 1, moveAudit.out);
	assert.match(moveAudit.stdout, /^FAIL\s+a claimed measured move carries Visuals/m);
	assert.match(moveAudit.stdout, /^FAIL\s+Visuals: pinned pictures/m);
});

// why: catches scripts/evil.test.mjs masquerading as a test file or any audit/config/graded path slipping through hotfix exemption
test('strict test regex rejects scripts/evil.test.mjs and HOTFIX_PROTECTED matches live scripts/recall.mjs GRADED plus root AGENTS/CLAUDE', () => {
	// Parity test: extract live GRADED regex from scripts/recall.mjs and assert HOTFIX_PROTECTED covers every GRADED path + root AGENTS/CLAUDE
	const recallSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'recall.mjs'), 'utf8');
	const m = /^const GRADED = \/(.+)\/([a-z]*);$/m.exec(recallSrc);
	assert.ok(m, 'could not locate const GRADED in scripts/recall.mjs');
	const liveGraded = new RegExp(m[1], m[2]);
	assert.ok(bump.HOTFIX_PROTECTED instanceof RegExp, 'version-bump-check.mjs must export HOTFIX_PROTECTED');
	assert.ok(
		bump.HOTFIX_PROTECTED.source.includes(m[1].replace(/\)$/, '')),
		'HOTFIX_PROTECTED must structurally contain the full live GRADED regex from scripts/recall.mjs',
	);

	const gradedSamples = [
		'rules/core.md',
		'rules/sub/testing.md',
		'project/AGENTS.md',
		'project/.claude/notes.md',
		'memory/MEMORY.md',
		'memory/index.json',
		'user/CLAUDE.md',
		'scripts/kit.mjs',
		'scripts/recall.mjs',
		'scripts/recall-score.mjs',
		'scripts/recall-behave.mjs',
		'docs/evals/recall-questions.md',
		'docs/evals/recall-scorer-brief.md',
		'docs/evals/behaviour-scenarios.json',
	];
	for (const sample of gradedSamples) {
		assert.equal(liveGraded.test(sample), true, `expected live GRADED to match ${sample}`);
		assert.equal(bump.HOTFIX_PROTECTED.test(sample), true, `HOTFIX_PROTECTED missing GRADED path ${sample}`);
	}
	for (const extra of ['AGENTS.md', 'CLAUDE.md']) {
		assert.equal(bump.HOTFIX_PROTECTED.test(extra), true, `HOTFIX_PROTECTED missing root ${extra}`);
	}
	assert.equal(bump.HOTFIX_PROTECTED.test('.github/workflows/workflow-guard.yml'), false);
	assert.equal(bump.HOTFIX_PROTECTED.test('scripts/helper.mjs'), false);

	// scripts/recall-score.mjs +1 line -> FAIL
	const recallScore = makeHotfixRepo({ changeFiles: { 'scripts/recall-score.mjs': 'export const score = 2;\n' } });
	assert.equal(bump.hotfixVisualsExemptCheck(recallScore.dir, {}).exempt, false);
	assert.equal(runAudit(recallScore.dir, hotfixDualBody()).status, 1);

	// scripts/evil.test.mjs (both added and >30L modified) -> FAIL
	const evilAdded = makeHotfixRepo({ changeFiles: { 'scripts/evil-new.test.mjs': 'export const x = 1;\n' } });
	assert.equal(bump.hotfixVisualsExemptCheck(evilAdded.dir, {}).exempt, false);
	assert.match(bump.hotfixVisualsExemptCheck(evilAdded.dir, {}).reason, /added non-test/i);
	const evilBig = makeHotfixRepo({ changeFiles: { 'scripts/evil.test.mjs': makeLines(40, 'evil') + makeLines(31, 'more') } });
	assert.equal(bump.hotfixVisualsExemptCheck(evilBig.dir, {}).exempt, false);
	assert.match(bump.hotfixVisualsExemptCheck(evilBig.dir, {}).reason, /31 non-test lines/i);

	// Blocked config, .kit, audit files, pr-body.yml, and GRADED/AGENTS/CLAUDE paths all fail
	const blockedPaths = [
		'kit.config.json',
		'.kit/pr-body.json',
		'project/.claude/pr-body-audit.mjs',
		'project/.claude/version-bump-check.mjs',
		'project/.claude/visuals.mjs',
		'.github/workflows/pr-body.yml',
		'rules/core.md',
		'project/AGENTS.md',
		'memory/MEMORY.md',
		'user/CLAUDE.md',
		'docs/evals/recall-questions.md',
		'AGENTS.md',
		'CLAUDE.md',
	];
	for (const p of blockedPaths) {
		const r = makeHotfixRepo({ changeFiles: { [p]: `${p} edited\n` } });
		const chk = bump.hotfixVisualsExemptCheck(r.dir, {});
		assert.equal(chk.exempt, false, `expected ${p} to block hotfix exemption`);
	}
});

// why: catches live F1 PR-tree kit.config.json tampering, CI base-resolution failures, CI exact-value checks, and non-git carve-out regressions
test('F1 reads kit.config.json from base in git, fails closed in CI without PR_BASE, checks exact CI flags, and preserves non-git carve-out', () => {
	// S8: PR branch tampers kit.config.json to cardFormat "value" and sends legacy Value Card body -> FAILS in CI AND locally!
	const s8 = makeHotfixRepo({
		kitConfig: { cardFormat: 'dual', brand: 'Bedrock' },
		changeFiles: { 'kit.config.json': JSON.stringify({ cardFormat: 'value', brand: 'Bedrock' }, null, 2) },
	});
	const s8Local = runAudit(s8.dir, legacyValueBody(), 'fix: tighten guard check');
	assert.equal(s8Local.status, 1, s8Local.out);
	assert.match(s8Local.stdout, /^FAIL\s+PR Body v4 dual card required/m);

	const s8Ci = runAudit(s8.dir, legacyValueBody(), 'fix: tighten guard check', [], { CI: 'true', PR_BASE: 'main' });
	assert.equal(s8Ci.status, 1, s8Ci.out);
	assert.match(s8Ci.stdout, /^FAIL\s+PR Body v4 dual card required/m);

	// Missing kit.config.json at base is treated as missing with no fault (matches disk ENOENT)
	const noCfg = makeHotfixRepo({ kitConfig: null });
	const noCfgRes = runAudit(noCfg.dir, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', [], { CI: 'true', PR_BASE: 'main' });
	assert.equal(noCfgRes.status, 0, noCfgRes.out);

	// S9a_ci: inside git under CI=1, CI=true, GITHUB_ACTIONS=1, GITHUB_ACTIONS=true with PR_BASE unset -> fails closed via FAIL row (no crash/early exit)
	const s9 = makeHotfixRepo();
	for (const ciEnv of [{ CI: '1' }, { CI: 'true' }, { GITHUB_ACTIONS: '1' }, { GITHUB_ACTIONS: 'true' }]) {
		const resBase = bump.resolveAuditBase(s9.dir, ciEnv);
		assert.equal(resBase.ok, false, JSON.stringify(ciEnv));
		assert.equal(resBase.inGit, true);
		const chk = bump.hotfixVisualsExemptCheck(s9.dir, ciEnv);
		assert.equal(chk.ok, false);
		assert.equal(chk.exempt, false);
		const aud = runAudit(s9.dir, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', [], ciEnv);
		assert.equal(aud.status, 1, aud.out);
		assert.match(aud.stdout, /^FAIL\s+kit\.config\.json is valid JSON/m, aud.out);
		assert.match(aud.stdout, /^PASS\s+no spaced dashes in prose/m, 'must emit full rows without early exit');
		assert.match(aud.stdout, /^AUDIT FAILED$/m);
	}

	// S9b_badbase: invalid PR_BASE or orphan branch with no merge-base fails closed (CI and local)
	for (const env of [{ CI: 'true', PR_BASE: 'origin/no-such-ref' }, { PR_BASE: 'origin/no-such-ref' }]) {
		assert.equal(bump.resolveAuditBase(s9.dir, env).ok, false);
		assert.equal(bump.hotfixVisualsExemptCheck(s9.dir, env).exempt, false);
		assert.equal(runAudit(s9.dir, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', [], env).status, 1);
	}

	// Exact '1'/'true' CI detection: CI=0, CI=false, GITHUB_ACTIONS=0, GITHUB_ACTIONS=false are NOT treated as CI
	for (const nonCi of [{ CI: '0' }, { CI: 'false' }, { GITHUB_ACTIONS: '0' }, { GITHUB_ACTIONS: 'false' }]) {
		const resBase = bump.resolveAuditBase(s9.dir, nonCi);
		assert.equal(resBase.ok, true, `expected local resolution for ${JSON.stringify(nonCi)}: ${resBase.reason}`);
		assert.equal(resBase.base, 'main');
		assert.equal(runAudit(s9.dir, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', [], nonCi).status, 0);
	}

	// Non-git temp-folder carve-out under CI=true with PR_BASE unset:
	// kit.config.json reads working tree (so cardFormat:"value" works), while hotfixVisualsExemptCheck STILL fails closed!
	const nonGit = kitTemp.makeTemp('nongit-');
	fs.writeFileSync(path.join(nonGit, 'VERSION'), '2.5.0\n');
	fs.writeFileSync(path.join(nonGit, 'kit.config.json'), JSON.stringify({ cardFormat: 'value', brand: 'Bedrock' }));
	const ngBase = bump.resolveAuditBase(nonGit, { CI: 'true' });
	assert.equal(ngBase.ok, false);
	assert.equal(ngBase.inGit, false);
	const ngHotfix = bump.hotfixVisualsExemptCheck(nonGit, { CI: 'true' });
	assert.equal(ngHotfix.ok, false);
	assert.equal(ngHotfix.exempt, false);
	const ngValueAudit = runAudit(nonGit, legacyValueBody(), 'fix: tighten guard check', [], { CI: 'true' });
	assert.doesNotMatch(ngValueAudit.stdout, /PR Body v4 dual card required/i, ngValueAudit.out);
	assert.doesNotMatch(ngValueAudit.stdout, /^FAIL\s+kit\.config\.json/m, ngValueAudit.out);
	// Dual body without Visuals outside git MUST fail Visuals (hotfix exemption never granted outside git)
	fs.writeFileSync(path.join(nonGit, 'kit.config.json'), JSON.stringify({ cardFormat: 'dual', brand: 'Bedrock' }));
	const ngDualAudit = runAudit(nonGit, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', [], { CI: 'true' });
	assert.equal(ngDualAudit.status, 1, ngDualAudit.out);
	assert.match(ngDualAudit.stdout, /^FAIL\s+Visuals: pinned pictures/m);
});

// why: catches router fallback to Lean v4, L1.2/L1.4 weakening under --v4-enforce, K184 relaxation, git replace tampering, or env/marker opt-outs
test('router heading, L1.2/L1.4 enforcement, K184 preservation, --no-replace-objects, and zero opt-outs all hold', () => {
	assert.equal(typeof bump.hotfixVisualsExemptCheck, 'function', 'hotfixVisualsExemptCheck must be exported');
	// Router test: exempt hotfix body carries ### Summary inside Catch-up record so pr-body.yml and guard-outward route to pr-body-audit.mjs
	const body = hotfixDualBody();
	assert.match(body, /^### (Summary|Visuals)$/m, 'exempt Dual-v4 body must match pr-body.yml / guard-outward router');
	const s1 = makeHotfixRepo();
	const noSummary = runAudit(s1.dir, hotfixDualBody({ includeSummaryHeading: false }));
	assert.equal(noSummary.status, 1, noSummary.out);
	assert.match(noSummary.stdout, /^FAIL\s+the four ### sections/m);

	// L1.2/L1.4 still enforced under --v4-enforce on exempt hotfix
	const noReceipts = runAudit(s1.dir, hotfixDualBody({ includeReceipts: false }), 'fix: protect hook scripts in workflow-guard', ['--v4-enforce']);
	assert.equal(noReceipts.status, 1, noReceipts.out);
	assert.match(noReceipts.stdout, /^FAIL\s+folded Machine receipts/m);

	const nested = runAudit(s1.dir, hotfixDualBody({ nestedFold: true }), 'fix: protect hook scripts in workflow-guard', ['--v4-enforce']);
	assert.equal(nested.status, 1, nested.out);
	assert.match(nested.stdout, /^FAIL\s+folded Machine receipts/m);

	const hollowWhy = runAudit(s1.dir, hotfixDualBody({ whyLine: '- Why: because it is needed.' }), 'fix: protect hook scripts in workflow-guard', ['--v4-enforce']);
	assert.equal(hollowWhy.status, 1, hollowWhy.out);
	// pin: 1 a machine reads it
	assert.match(hollowWhy.stdout, /^FAIL\s+human areas have plain Why and Impact/m);

	const leakId = runAudit(s1.dir, hotfixDualBody({ extraHuman: '- Note: tracks EVT-0452 directly.' }), 'fix: protect hook scripts in workflow-guard', ['--v4-enforce']);
	assert.equal(leakId.status, 1, leakId.out);
	// pin: 1 a machine reads it
	assert.match(leakId.stdout, /^FAIL\s+no internal IDs above End Human Review/m);

	// NG #458: K184 leanFitCheck() stays untouched and still rejects .github/workflows/workflow-guard.yml
	const lean = bump.leanFitCheck(s1.dir);
	assert.equal(lean.ok, false, 'K184 leanFitCheck must still reject GATE workflow edits');
	assert.match(lean.detail, /CI, hook or guard code/);

	// --no-replace-objects defeats git replace commit substitution
	const rep = makeHotfixRepo({ changeFiles: { VERSION: '2.5.1\n' } });
	const badHead = rep.headSha;
	assert.equal(git(rep.dir, 'checkout', '-q', '-b', 'clean-spoof', rep.baseSha).status, 0);
	writeFiles(rep.dir, { 'scripts/a.mjs': makeLines(40, 'a') + 'one\n' });
	const cleanSha = commitAll(rep.dir, 'clean spoof');
	assert.equal(git(rep.dir, 'checkout', '-q', 'fix/workflow-guard-hotfix').status, 0);
	assert.equal(git(rep.dir, 'replace', badHead, cleanSha).status, 0);
	const repChk = bump.hotfixVisualsExemptCheck(rep.dir, {});
	assert.equal(repChk.exempt, false, 'git replace must not spoof hotfixVisualsExemptCheck');
	assert.match(repChk.reason, /VERSION/i);

	// NG #461: env/marker opt-outs cannot bypass bounds, and out-of-bounds diff still fails L1.2 lockedItems under --v4-enforce
	const over = makeHotfixRepo({ changeFiles: { 'scripts/a.mjs': makeLines(40, 'a') + makeLines(35, 'more') } });
	const optOutBody = `<!-- hotfix-exempt -->\n${hotfixDualBody()}`;
	const optRes = runAudit(over.dir, optOutBody, 'fix: protect hook scripts in workflow-guard', ['--v4-enforce'], {
		HOTFIX_EXEMPT: '1',
		KIT_HOTFIX_EXEMPT: 'true',
		SHADOW_INTAKE_218_HOTFIX_PR_BODY: path.join(over.dir, 'shadow218-optout.jsonl'),
	});
	assert.equal(optRes.status, 1, 'env or marker must never opt out of hotfix bounds');
	assert.match(optRes.stdout, /^FAIL\s+folded Machine receipts cover lockedItems.*missing lockedItems:/m, 'out-of-bounds diff must still fail L1.2 lockedItems under --v4-enforce');
});

// why: catches #149 emitter emitting ok:false on valid non-Dual catches or throwing ReferenceError, and validates #218 shadow JSONL contract
test('#149 emitter emits ok:true on valid non-Dual catches and ok:false on gateErr, and #218 shadow log writes <=400 B pure ASCII with rollbackLatchPath:null', () => {
	// Valid non-Dual catch (no config/latch fault) -> ok:true, dual:false, caught:true
	const d1 = makeHotfixRepo();
	const s149Ok = path.join(d1.dir, 'shadow-149-ok.jsonl');
	const s218Path = path.join(d1.dir, 'shadow-218.jsonl');
	const caughtRes = runAudit(d1.dir, legacyValueBody(), 'fix: tighten guard check', [], {
		KIT_DUAL_CARD_SHADOW: s149Ok,
		SHADOW_INTAKE_218_HOTFIX_PR_BODY: s218Path,
	});
	assert.equal(caughtRes.status, 1, caughtRes.out);
	assert.doesNotMatch(caughtRes.stderr, /ReferenceError/);
	assert.ok(fs.existsSync(s149Ok), 'shadow-149 row written');
	const row149 = JSON.parse(fs.readFileSync(s149Ok, 'utf8').trim());
	assert.equal(row149.shadow, 'shadow-intake-149-dual-card-gate');
	assert.equal(row149.ok, true);
	assert.equal(row149.dual, false);
	assert.equal(row149.caught, true);
	assert.equal(row149.rollbackLatchPath, null);
	assert.ok(fs.existsSync(s218Path), 'shadow-218 row written on non-passing audit');
	const row218Fail = JSON.parse(fs.readFileSync(s218Path, 'utf8').trim());
	assert.equal(row218Fail.shadow, 'shadow-intake-218-hotfix-pr-body');
	assert.equal(row218Fail.ok, true, 'valid non-passing audit without gate/config fault must emit ok:true');
	assert.equal(row218Fail.canary, false);
	assert.equal(row218Fail.rollbackLatchPath, null);

	// gateErr === true via corrupt kit.config.json -> #149 and #218 emit ok:false
	const dBadCfg = kitTemp.makeTemp('badcfg-');
	fs.writeFileSync(path.join(dBadCfg, 'VERSION'), '2.5.0\n');
	fs.writeFileSync(path.join(dBadCfg, 'kit.config.json'), '{not-json');
	const s149BadCfg = path.join(dBadCfg, 'shadow-149-badcfg.jsonl');
	const s218BadCfg = path.join(dBadCfg, 'shadow-218-badcfg.jsonl');
	const badCfgRes = runAudit(dBadCfg, legacyValueBody(), 'fix: tighten guard check', [], {
		KIT_DUAL_CARD_SHADOW: s149BadCfg,
		SHADOW_INTAKE_218_HOTFIX_PR_BODY: s218BadCfg,
	});
	assert.equal(badCfgRes.status, 1);
	assert.equal(JSON.parse(fs.readFileSync(s149BadCfg, 'utf8').trim()).ok, false);
	const row218BadCfg = JSON.parse(fs.readFileSync(s218BadCfg, 'utf8').trim());
	assert.equal(row218BadCfg.ok, false);
	assert.equal(row218BadCfg.canary, false);
	assert.equal(row218BadCfg.rollbackLatchPath, null);

	// gateErr === true via corrupt v4 rollback latch on non-Dual path -> #149 emits ok:false (no ReferenceError)
	const dBadLatch = makeHotfixRepo();
	fs.writeFileSync(path.join(dBadLatch.dir, '.git', 'evt-0422-pr-body-v4-rollback.json'), '{corrupt');
	const s149BadLatch = path.join(dBadLatch.dir, 'shadow-149-badlatch.jsonl');
	const badLatchRes = runAudit(dBadLatch.dir, legacyValueBody(), 'fix: tighten guard check', [], { KIT_DUAL_CARD_SHADOW: s149BadLatch });
	assert.equal(badLatchRes.status, 1);
	assert.doesNotMatch(badLatchRes.stderr, /ReferenceError/);
	assert.equal(JSON.parse(fs.readFileSync(s149BadLatch, 'utf8').trim()).ok, false);

	// #218 shadow log on exempt hotfix run: 1 pure-ASCII JSONL row <= 400 B, rollbackLatchPath: null
	const s218Exempt = path.join(d1.dir, 'shadow-218-exempt.jsonl');
	const okHotfix = runAudit(d1.dir, hotfixDualBody(), 'fix: protect hook scripts in workflow-guard', [], {
		SHADOW_INTAKE_218_HOTFIX_PR_BODY: s218Exempt,
	});
	assert.equal(okHotfix.status, 0, okHotfix.out);
	assert.ok(fs.existsSync(s218Exempt), 'shadow-218 row written');
	const rawLine = fs.readFileSync(s218Exempt, 'utf8').trim();
	assert.ok(Buffer.byteLength(rawLine, 'utf8') <= 400, `row too long: ${Buffer.byteLength(rawLine, 'utf8')} B`);
	assert.equal(/[^\x20-\x7e]/.test(rawLine), false, 'row must be pure ASCII');
	const row218 = JSON.parse(rawLine);
	assert.equal(row218.shadow, 'shadow-intake-218-hotfix-pr-body');
	assert.equal(row218.rollbackLatchPath, null);
	assert.equal(row218.exempt, true);
	assert.equal(row218.ok, true);
	assert.equal(row218.canary, false);
	assert.match(row218.rowSha256, /^[0-9a-f]{64}$/);
});

// why: guards rule:ci-gate - twin drift between user/kit-tools/audits/ and project/.claude/ audit copies
test('twin byte-parity holds for version-bump-check.mjs and pr-body-audit.mjs', () => {
	assert.equal(typeof bump.resolveAuditBase, 'function', 'version-bump-check.mjs exports resolveAuditBase');
	assert.equal(typeof bump.hotfixVisualsExemptCheck, 'function', 'version-bump-check.mjs exports hotfixVisualsExemptCheck');
	for (const name of ['version-bump-check.mjs', 'pr-body-audit.mjs']) {
		const a = fs.readFileSync(path.join(REPO_ROOT, 'user', 'kit-tools', 'audits', name));
		const b = fs.readFileSync(path.join(REPO_ROOT, 'project', '.claude', name));
		assert.equal(a.equals(b), true, `${name} must be byte-identical between user/kit-tools/audits/ and project/.claude/`);
	}
});
