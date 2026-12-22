import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as buildRecord from '../scripts/build-record.mjs';
const { problems, v4GateProblems } = buildRecord;

kitTemp.sessionRoot();
const AUDIT = path.resolve('user/kit-tools/audits/pr-body-audit.mjs');
const LEAN_AUDIT = path.resolve('user/kit-tools/audits/pr-body-audit-lean.mjs');

function makeTempKit(extra = {}) {
	const dir = kitTemp.makeTemp('u9-lens-');
	fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ cardFormat: 'dual', brand: 'Bedrock' }, null, 2));
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.0\n');
	for (const [rel, val] of Object.entries(extra)) {
		const full = path.join(dir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, val);
	}
	return dir;
}

function runAudit(dir, bodyText, title = 'feat: update memory retrieval', extraArgs = [], env = {}) {
	const bodyFile = path.join(dir, 'pr-body.md');
	fs.writeFileSync(bodyFile, bodyText);
	const merged = { ...process.env, ...env };
	for (const [k, v] of Object.entries(env)) if (v === undefined) delete merged[k];
	const r = spawnSync(process.execPath, [AUDIT, bodyFile, title, ...extraArgs], {
		cwd: dir,
		env: merged,
		encoding: 'utf8',
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function initRepo(dir) {
	const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	return path.join(dir, '.git');
}

const NO_CI = { CI: undefined, GITHUB_ACTIONS: undefined };
const lensRow = (out) => /^(PASS|FAIL|SHADOW)\s+PR optical lens checks\s+(.*)$/m.exec(out);

function dualBody(extraSummary = '') {
	return [
		'## Memory Retrieval (v2.4.0)',
		'',
		'First plain sentence here. Second plain sentence here.',
		'',
		'### Visuals',
		'What to look at: overview chart.',
		'',
		'### 1. Core change',
		'- What: updated recall orchestration cleanly.',
		'- Why: cuts wait time without lowering the quality bar.',
		'- Before: sequential checks took too long.',
		'- After: parallel checks finish faster.',
		'- Impact: faster feedback on every build.',
		'',
		'### Safety checks and rollback',
		'- Revert this PR to roll back.',
		'',
		'**End Human Review**',
		'---',
		'**Start Agent Review**',
		'',
		'<details>',
		'<summary>Catch-up record</summary>',
		'',
		'### Summary',
		`- Done.${extraSummary}`,
		'### Design decisions',
		'- Done.',
		'### Verification',
		'- Done.',
		'### Review',
		'- Done.',
		'</details>',
		'',
	].join('\n');
}

// why: guards rule:kit-standards (catches regression in kit.config.json flips cardFormat to dual and configures recall dayCap and shadows)
test('kit.config.json flips cardFormat to dual and configures recall dayCap and shadows', () => {
	const cfg = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8'));
	assert.equal(cfg.cardFormat, 'dual');
	assert.equal(cfg.recall.dayCap, 10000);
	assert.equal(cfg.recall.rollbackLatchPath, null);
	assert.equal(cfg['shadow-intake-152-model-downshift'].rollbackLatchPath, null);
	assert.equal(cfg.dualCardGate.rollbackLatchPath, null);
	assert.equal(cfg.opticalLens.rollbackLatchPath, null);
});

// why: catches regression in build-record enforces Dual Card on >= 2.3.4 patches, grandfathers <= 2.3.3, and rejects bad card shapes
test('build-record enforces Dual Card on >= 2.3.4 patches, grandfathers <= 2.3.3, and rejects bad card shapes', () => {
	const dir = makeTempKit();
	const baseRec = {
		version: '2.3.4',
		date: '2026-12-20',
		level: 'patch',
		brand: 'Bedrock',
		buildTitle: 'Patch Test',
		summary: 'One plain sentence.',
		items: [{ id: 'a1', kind: 'fixed', title: 'Fix', detail: 'Fixed an edge case cleanly.' }],
	};
	// Missing card on >= 2.3.4 patch fails closed
	const miss = v4GateProblems(baseRec, { root: dir });
	assert.ok(miss.some((p) => /card/i.test(p)), `expected missing card fault: ${miss.join('; ')}`);

	// Empty object, array, and null card all fail closed
	for (const badCard of [null, {}, []]) {
		const p = problems({ ...baseRec, card: badCard }, { root: dir });
		assert.ok(p.length > 0, `expected failure for bad card ${JSON.stringify(badCard)}`);
	}

	// <= 2.3.3 patch without card stays grandfathered
	const grand = v4GateProblems({ ...baseRec, version: '2.3.3' }, { root: dir });
	assert.equal(grand.length, 0, `expected <= 2.3.3 grandfathered: ${grand.join('; ')}`);

	// Corrupt kit.config.json triggers hookFault
	const badDir = makeTempKit({ 'kit.config.json': '{not json' });
	const fault = v4GateProblems(baseRec, { root: badDir });
	assert.ok(fault.some((x) => /hookFault/i.test(x)), `expected hookFault: ${fault.join('; ')}`);
});

// why: catches regression in pr-body-audit fails closed on non-Dual body for >= 2.3.4 unless kit.config.json opts out to value
test('pr-body-audit fails closed on non-Dual body for >= 2.3.4 unless kit.config.json opts out to value', () => {
	const valueBody = [
		'## Memory Retrieval: clean patch',
		'',
		'One plain line.',
		'',
		'### Summary',
		'- Fix one issue.',
		'',
		'### Design decisions',
		'- Keep it simple.',
		'',
		'### Verification',
		'- Unit tests pass.',
		'',
		'### Review',
		'- All dimensions clear.',
		'',
	].join('\n');

	const dir = makeTempKit();
	const blocked = runAudit(dir, valueBody, 'feat: memory retrieval');
	assert.equal(blocked.code, 1, blocked.out);
	assert.match(blocked.out, /dual card/i);

	// Opt-out via kit.config.json cardFormat: "value" allows Value Card
	const optOutDir = makeTempKit({ 'kit.config.json': JSON.stringify({ cardFormat: 'value', brand: 'Bedrock' }) });
	const allowed = runAudit(optOutDir, valueBody, 'feat: memory retrieval');
	assert.doesNotMatch(allowed.out, /PR Body v4 dual card required/i);
});

// why: catches regression in pr-body-audit optical lens uses precision compound trigger, catch-all comment, [CP]/[A] gating, and rollback
test('pr-body-audit optical lens uses precision compound trigger, catch-all comment, [CP]/[A] gating, and rollback', () => {
	const dir = makeTempKit();
	const baseDual = [
		'## Memory Retrieval (v2.4.0)',
		'',
		'First plain sentence here. Second plain sentence here.',
		'',
		'### Visuals',
		'What to look at: overview chart.',
		'',
		'### 1. Core change',
		'- What: updated recall orchestration cleanly.',
		'- Why: cuts wait time without lowering the quality bar.',
		'- Before: sequential checks took too long.',
		'- After: parallel checks finish faster.',
		'- Impact: faster feedback on every build.',
		'',
		'### Safety checks and rollback',
		'- Revert this PR to roll back.',
		'',
		'**End Human Review**',
		'---',
		'**Start Agent Review**',
		'',
		'<details>',
		'<summary>Catch-up record</summary>',
		'',
		'### Summary',
		'- Done.',
		'### Design decisions',
		'- Done.',
		'### Verification',
		'- Done.',
		'### Review',
		'- Done.',
		'</details>',
		'',
	].join('\n');

	// Generic "routing" / "concurrency" title does NOT trigger optical lens
	const generic = runAudit(dir, baseDual, 'feat: improve request routing and concurrency');
	assert.doesNotMatch(generic.out, /optical lens/i);

	// Compound trigger + bad [CP] on C=8 warns in shadow mode and fails with --optical-lens-enforce
	const badLensBody = baseDual.replace('### Summary\n- Done.', '### Summary\n- Done.\n\n| Tier | Value | Tag |\n|---|---|---|\n| C=8 | 24.4m | [CP] |');
	const shadowFile = path.join(dir, 'optical-shadow.jsonl');
	const enforced = runAudit(dir, badLensBody, 'feat: recall wall-clock speedup', ['--optical-lens-enforce'], { KIT_OPTICAL_LENS_SHADOW: shadowFile });
	assert.equal(enforced.code, 1, enforced.out);
	assert.match(enforced.out, /optical lens/i);
	assert.ok(fs.existsSync(shadowFile), 'shadow row emitted');
	const row = JSON.parse(fs.readFileSync(shadowFile, 'utf8').trim());
	assert.equal(row.shadow, 'shadow-intake-153-pr-optical-lens');
	assert.equal(row.rollbackLatchPath, null);
	assert.match(row.rowSha256, /^[0-9a-f]{64}$/);

	// Owner rollback via <git-common-dir>/optical-lens-rollback.json disables optical lens locally
	const common = initRepo(dir);
	fs.writeFileSync(path.join(common, 'optical-lens-rollback.json'), JSON.stringify({ rollback: true }));
	const rolled = runAudit(dir, badLensBody, 'feat: recall wall-clock speedup', ['--optical-lens-enforce'], NO_CI);
	assert.doesNotMatch(rolled.out, /PR optical lens checks/i);
});

// why: catches a rollback latch a pull request controls: only the owner's git common folder file may switch the lens off, and CI never reads it
test('pr-body-audit optical lens rollback reads only the git common folder file and is ignored in CI', () => {
	const dir = makeTempKit();
	const common = initRepo(dir);
	const badLensBody = dualBody().replace('### Summary\n- Done.', '### Summary\n- Done.\n\n| Tier | Value | Tag |\n|---|---|---|\n| C=8 | 24.4m | [CP] |');
	const title = 'feat: recall wall-clock speedup';
	const enforce = ['--optical-lens-enforce'];

	const armed = runAudit(dir, badLensBody, title, enforce, NO_CI);
	assert.match(armed.out, /^FAIL\s+PR optical lens checks/m, armed.out);

	// The working-tree switch a PR could commit is no longer read.
	fs.mkdirSync(path.join(dir, '.kit'), { recursive: true });
	fs.writeFileSync(path.join(dir, '.kit', 'optical-lens-rollback.json'), JSON.stringify({ rollback: true }));
	const treeLatch = runAudit(dir, badLensBody, title, enforce, NO_CI);
	assert.match(treeLatch.out, /^FAIL\s+PR optical lens checks/m, `the .kit file must not roll back the lens: ${treeLatch.out}`);

	// The git common folder file rolls the lens back locally.
	const latchFile = path.join(common, 'optical-lens-rollback.json');
	fs.writeFileSync(latchFile, JSON.stringify({ rollback: true }));
	const rolled = runAudit(dir, badLensBody, title, enforce, NO_CI);
	assert.equal(lensRow(rolled.out), null, `rolled back: ${rolled.out}`);
	assert.doesNotMatch(rolled.out, /optical lens/i);

	// CI and GITHUB_ACTIONS each ignore the latch, so the lens still fails there.
	for (const env of [{ CI: 'true', GITHUB_ACTIONS: undefined }, { CI: undefined, GITHUB_ACTIONS: 'true' }]) {
		const inCi = runAudit(dir, badLensBody, title, enforce, env);
		assert.equal(inCi.code, 1, inCi.out);
		assert.match(inCi.out, /^FAIL\s+PR optical lens checks/m, `${JSON.stringify(env)}: ${inCi.out}`);
	}

	// A latch that says rollback: false keeps the lens on, and a corrupt one is a named fault, never a silent off.
	fs.writeFileSync(latchFile, JSON.stringify({ rollback: false }));
	assert.match(runAudit(dir, badLensBody, title, enforce, NO_CI).out, /^FAIL\s+PR optical lens checks/m);
	fs.writeFileSync(latchFile, '{not json');
	const corrupt = runAudit(dir, badLensBody, title, enforce, NO_CI);
	assert.equal(corrupt.code, 1, corrupt.out);
	assert.match(corrupt.out, /^FAIL\s+optical lens rollback latch is valid/m);
});

// why: catches the lens failing a clean body, failing open on a shadow run, or missing a trigger or a bad row spelled a way the page still shows
test('pr-body-audit optical lens passes a clean enforce body, warns in shadow by default, and reads numeric, tilde and entity spellings', () => {
	const dir = makeTempKit();
	initRepo(dir);
	const title = 'feat: recall wall-clock speedup';
	const enforce = ['--optical-lens-enforce'];
	const badRow = '| C=10 | 31.0m | [CP] |';
	const tableOf = (row) => `\n\n| Tier | Value | Tag |\n|---|---|---|\n${row}`;
	const withRow = (row) => dualBody(tableOf(row));

	// A verified row ([CP] on C=4, [A] on C=10) passes under --optical-lens-enforce.
	const clean = runAudit(dir, withRow('| C=4 | 6.1m | [CP] |\n| C=10 | 31.0m | [A] |'), title, enforce, NO_CI);
	const cleanRow = lensRow(clean.out);
	assert.ok(cleanRow, clean.out);
	assert.equal(cleanRow[1], 'PASS', clean.out);
	assert.match(cleanRow[2], /\bok\b/);

	// Without the enforce flag a bad row only warns: the row is a SHADOW and the lens adds no failure of its own.
	const shadow = runAudit(dir, withRow(badRow), title, [], NO_CI);
	const shadowRow = lensRow(shadow.out);
	assert.ok(shadowRow, shadow.out);
	assert.equal(shadowRow[1], 'SHADOW', shadow.out);
	assert.match(shadowRow[2], /C>=8/);
	assert.doesNotMatch(shadow.out, /^FAIL\s+PR optical lens checks/m);

	// A numeric C=10 [CP] row trips under enforce.
	const numeric = runAudit(dir, withRow(badRow), title, enforce, NO_CI);
	assert.equal(numeric.code, 1, numeric.out);
	assert.equal(lensRow(numeric.out)[1], 'FAIL', numeric.out);
	assert.match(numeric.out, /unverified tier \(C>=8\) must carry \[A\], never \[CP\]/);

	// A tilde-fenced mermaid block trips under enforce; a backtick one too.
	for (const fence of ['~~~', '```']) {
		const body = dualBody(`\n\n${fence}mermaid\ngraph TD\n${fence}`);
		const res = runAudit(dir, body, title, enforce, NO_CI);
		assert.equal(lensRow(res.out)?.[1], 'FAIL', `${fence}: ${res.out}`);
		assert.match(res.out, /Mermaid diagram banned/, fence);
	}

	// Entity-encoded spellings are read as the page shows them: the trigger, the fence and the tag row.
	const generic = 'feat: update memory retrieval';
	const encodedTrigger = runAudit(dir, dualBody(tableOf(badRow)).replace('updated recall orchestration', 'updated recall&#32;wall-clock'), generic, enforce, NO_CI);
	assert.equal(lensRow(encodedTrigger.out)?.[1], 'FAIL', `an encoded trigger still arms the lens: ${encodedTrigger.out}`);
	const encodedFence = runAudit(dir, dualBody('\n\n&#126;&#126;&#126;mermaid\ngraph TD\n&#126;&#126;&#126;'), title, enforce, NO_CI);
	assert.equal(lensRow(encodedFence.out)?.[1], 'FAIL', encodedFence.out);
	assert.match(encodedFence.out, /Mermaid diagram banned/);
	const encodedRow = runAudit(dir, withRow('| C&#61;10 | 31.0m | &#91;CP&#93; |'), title, enforce, NO_CI);
	assert.equal(lensRow(encodedRow.out)?.[1], 'FAIL', encodedRow.out);
	assert.match(encodedRow.out, /never \[CP\]/);
});

// why: doc claim: pr-body SKILL.md stays under 14000 bytes and documents Dual Card v4 and PR Optical Lens
test('pr-body SKILL.md stays under 14000 bytes and documents Dual Card v4 and PR Optical Lens', () => {
	const skill = fs.readFileSync(path.resolve('user/skills/pr-body/SKILL.md'), 'utf8');
	assert.ok(Buffer.byteLength(skill, 'utf8') < 14000, 'pr-body SKILL.md under 14000 B');
	assert.match(skill, /never copy a legacy Value Card/i);
	assert.match(skill, /optical-lens: required/);
	assert.match(skill, /\[CP\]/);
	assert.match(skill, /\[A\]/);
});

// why: catches regression in pr-body-audit refuses spoofed low H1 version when repo VERSION is >= 2.3.4
test('pr-body-audit refuses spoofed low H1 version when repo VERSION is >= 2.3.4', () => {
	const spoofedBody = [
		'## Memory Retrieval: clean patch (v1.0.0)',
		'',
		'One plain line.',
		'',
		'### Summary',
		'- Fix one issue.',
		'',
		'### Design decisions',
		'- Keep it simple.',
		'',
		'### Verification',
		'- Unit tests pass.',
		'',
		'### Review',
		'- All dimensions clear.',
		'',
	].join('\n');
	const dir = makeTempKit();
	const res = runAudit(dir, spoofedBody, 'feat: clean patch (v1.0.0)');
	assert.equal(res.code, 1, res.out);
	assert.match(res.out, /PR Body v4 dual card required/i);
});

const PIN_SHA = 'a'.repeat(40);
const SVG_FLOW = '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="440" viewBox="0 0 920 440"><rect width="920" height="440"/><rect x="40" y="60" width="180" height="70"/><rect x="300" y="60" width="260" height="110"/><path d="M 220 95 L 300 115"/><circle cx="430" cy="300" r="40"/></svg>';
const SVG_BARS = '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="440" viewBox="0 0 920 440"><rect width="920" height="440"/><rect x="80" y="280" width="80" height="120"/><rect x="200" y="200" width="80" height="200"/><rect x="320" y="250" width="80" height="150"/></svg>';

function validDualBody({ version = '2.4.0', title = 'Memory Retrieval', visuals = null, metricsLines = [], supportingLines = [], foldVisuals = false } = {}) {
	const vis = visuals || [`What to look at: overview chart.\n\n![Chart: overview](https://github.com/o/r/raw/${PIN_SHA}/docs/visuals/v${version}-a.svg)`];
	const visInner = [
		...vis,
		...(metricsLines.length ? ['', ...metricsLines] : []),
		...(supportingLines.length ? ['', '**Supporting metrics:**', '', ...supportingLines] : []),
	].join('\n');
	const visBlock = foldVisuals
		? `<details>\n<summary>Visuals: overview</summary>\n\n${visInner}\n</details>`
		: `### Visuals\n\n${visInner}`;
	return [
		`## ${title} (v${version})`,
		'',
		'First plain sentence here. Second plain sentence here.',
		'',
		visBlock,
		'',
		'### 1. Core change',
		'- What: updated startup scheduling cleanly.',
		'- Why: cuts wait time without lowering the quality bar.',
		'- Before: sequential checks took too long.',
		'- After: parallel checks finish faster.',
		'- Impact: faster feedback on every build.',
		'',
		'### Safety checks and rollback',
		'- Revert this PR to roll back.',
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
		'### Summary',
		'',
		'| Where | Before | After |',
		'|---|---|---|',
		'| Startup flow | sequential checks | parallel checks |',
		'',
		'### Design decisions',
		'',
		'- **Parallelism:** cuts wait time cleanly.',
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
		'Version alignment: YES. No user-facing version bump is due here.',
		'</details>',
	].join('\n');
}

function validLeanBody() {
	return [
		'## Memory: tighten recall checks',
		'<!-- pr-body:lean-v4 -->',
		'',
		'Tightens recall check validation for local runs.',
		'',
		'### 1. Validation update',
		'What: normalizes trailing blank lines before checking the fold.',
		'Why: avoids false failures on Windows exports.',
		'Before: extra blank lines broke the fold check.',
		'After: trailing ASCII spaces and newlines are normalized.',
		'',
		'### Safety checks and rollback',
		'- Revert this PR to roll back.',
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
		'Fix tier review clean across privacy, supply chain, legal, and code security.',
		'No secrets or account information in the diff.',
		'</details>',
	].join('\n');
}

function runLeanAudit(dir, bodyText, title = 'fix: tighten recall checks', env = {}) {
	const bodyFile = path.join(dir, 'lean-body.md');
	fs.writeFileSync(bodyFile, bodyText);
	const merged = { ...process.env, ...env };
	for (const [k, v] of Object.entries(env)) if (v === undefined) delete merged[k];
	const r = spawnSync(process.execPath, [LEAN_AUDIT, bodyFile, title], {
		cwd: dir,
		env: merged,
		encoding: 'utf8',
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function recordV241(overrides = {}) {
	const base = {
		version: '2.4.1',
		date: '2026-12-21',
		level: 'patch',
		area: 'Startup',
		title: 'fix: speed up cold starts',
		headline: 'Cold starts finish in under half a second.',
		brand: 'Bedrock',
		buildTitle: 'Faster Cold Starts',
		items: [{
			id: 'i1',
			kind: 'fixed',
			reach: 'projects',
			text: 'Cold starts finish in under half a second.',
			where: 'Cold start',
			before: '2.0 s wait on cold start',
			after: '0.4 s wait on cold start',
			evidence: 'measured locally',
		}],
		decisions: [{ decision: 'Reuse index', why: 'Avoids re-reading unchanged files on launch.' }],
		verification: ['Startup checks pass.'],
		tests: { before: 100, after: 105 },
		sweep: {
			tier: 'Fix',
			commit: '1234567890ab',
			dimensions: [{ name: 'Code security', result: 'clean' }],
			findings: { critical: 0, high: 0, medium: 0, low: 0 },
			fixes: [],
		},
		card: {
			brief: 'Cold starts now finish in under half a second. Unchanged files are skipped automatically.',
			areas: [{
				title: 'Faster cold launch',
				what: 'Caches file metadata across clean runs.',
				why: 'Cuts startup latency on every fresh session cleanly.',
				before: 'every launch scanned all files from scratch',
				after: 'clean runs reuse the cached index immediately',
				impact: 'saves over a second on every start',
			}],
			metrics: [{ name: 'Cold start latency', before: 2.0, after: 0.4, unit: 's', basis: 'measured', source: 'local run' }],
			visuals: [
				{ alt: 'Chart: cold start flow', src: `https://github.com/o/r/raw/${PIN_SHA}/docs/visuals/v2.4.1-flow.svg`, look: 'Flow from cache hit to ready state.' },
				{ alt: 'Chart: cold start timing', src: `https://github.com/o/r/raw/${PIN_SHA}/docs/visuals/v2.4.1-bars.svg`, look: 'Before and after timing bars.' },
			],
		},
		release: {
			brand: 'Bedrock',
			headline: 'Cold starts now finish in under half a second.',
			visualCaption: 'Cold starts drop from two seconds to under half a second.',
			items: ['Cold starts finish in under half a second on a fresh session.'],
			safety: 'Revert this release to restore the prior startup path.',
		},
	};
	return {
		...base,
		...overrides,
		card: overrides.card ? { ...base.card, ...overrides.card } : base.card,
		release: overrides.release ? { ...base.release, ...overrides.release } : base.release,
	};
}

// why: catches regression in #175 trailing ASCII [ \n]+$ normalization across LF, CRLF, CR, and trailing spaces (9/9 positive matrix)
test('pr-body-audit and Lean accept 9/9 trailing LF, CRLF, CR, blank-line, and ASCII-space endings', () => {
	const dir = makeTempKit();
	const base = validDualBody({ version: '2.4.0' });
	const endings = [
		['no trailing newline', ''],
		['single LF', '\n'],
		['double LF', '\n\n'],
		['triple LF', '\n\n\n'],
		['single CRLF', '\r\n'],
		['double CRLF', '\r\n\r\n'],
		['double CR', '\r\r'],
		['trailing ASCII spaces + LF', '   \n'],
		['mixed ASCII spaces + double CRLF', '  \r\n  \r\n'],
	];
	assert.equal(endings.length, 9);
	for (const [label, tail] of endings) {
		const raw = label.includes('CRLF') ? base.replace(/\n/g, '\r\n') + tail : label.includes('CR') ? base.replace(/\n/g, '\r') + tail : base + tail;
		const res = runAudit(dir, raw, 'fix: speed up memory retrieval');
		assert.equal(res.code, 0, `${label} failed:\n${res.out}`);
		assert.match(res.out, /AUDIT PASSED/, label);
	}
	const leanBase = validLeanBody();
	for (const [label, tail] of [['double CRLF', '\r\n\r\n'], ['triple LF', '\n\n\n'], ['ASCII spaces + CRLF', '   \r\n']]) {
		const raw = label.includes('CRLF') ? leanBase.replace(/\n/g, '\r\n') + tail : leanBase + tail;
		const res = runLeanAudit(dir, raw);
		assert.equal(res.code, 0, `Lean ${label} failed:\n${res.out}`);
		assert.match(res.out, /AUDIT PASSED/, `Lean ${label}`);
	}
});

// why: catches regression in #175 adversarial negative matrix (15/15 rejected; strictly NOT .trimEnd() so \t, NBSP, and BOM stay rejected)
// planted: {"file":"user/kit-tools/audits/pr-body-audit.mjs","was":"const trimTail = (s) => { let e = s.length; while (e > 0 && (s[e - 1] === ' ' || s[e - 1] === '\\n')) e--; return s.slice(0, e); };","to":"const trimTail = (s) => s.trimEnd();"}
test('pr-body-audit and Lean reject 15/15 adversarial defects including trailing tab, NBSP, and BOM', () => {
	const dir = makeTempKit();
	const base = validDualBody({ version: '2.4.0' });
	const leanBase = validLeanBody();
	const stdNegatives = [
		['1 broken fold (missing </details>)', base.replace(/\n<\/details>$/, '')],
		['2 missing Catch-up record', base.slice(0, base.indexOf('<details>'))],
		['3 trailing prose after </details>', `${base}\nTrailing prose line.\n`],
		['4 extra fold after Catch-up record', `${base}\n<details>\n<summary>Extra</summary>\n\nExtra.\n</details>\n`],
		['5 legacy Value Card on >= 2.3.4', '## Memory: update\n\nOne line.\n\n### Summary\n\n| Where | Before | After |\n|---|---|---|\n| a | b | c |\n\n### Design decisions\n- d\n\n### Verification\n- v\n\n### Review\n- r\n'],
		['6 lean marker in Standard body', base.replace('## Memory Retrieval (v2.4.0)', '## Memory Retrieval (v2.4.0)\n<!-- pr-body:lean-v4 -->')],
		['7 trailing NBSP \\u00A0', `${base}\u00A0\n`],
		['8 trailing BOM \\uFEFF', `${base}\uFEFF\n`],
		['9 trailing TAB \\t', `${base}\t\n`],
		['10 unclosed code fence', base.replace('- Unit tests pass.', '- Unit tests pass.\n```text\nunclosed')],
		['11 optical lens C=8 [CP]', base.replace('| Startup flow | sequential checks | parallel checks |', '| Startup flow | sequential checks | parallel checks |\n| C=8 | 24.4m | [CP] |'), 'feat: recall wall-clock speedup', ['--optical-lens-enforce']],
		['12 missing Visuals section', base.replace(/### Visuals[\s\S]*?(?=### 1\.)/, '')],
	];
	for (const [label, text, title = 'fix: speed up memory retrieval', args = []] of stdNegatives) {
		const res = runAudit(dir, text, title, args, NO_CI);
		assert.equal(res.code, 1, `Standard negative "${label}" unexpectedly passed:\n${res.out}`);
	}
	const leanNegatives = [
		['13 bad line-2 marker in Lean', leanBase.replace('<!-- pr-body:lean-v4 -->', 'not a marker')],
		['14 legacy Lean headings on >= 2.3.2', '## Memory: tighten recall checks\n\nFraming line.\n\n**Changes**\n- One.\n\n**Gates**\n- [x] Fix tier clean across privacy, supply chain, legal, code security, secrets or account information.\n\n**Notes** - none.\n'],
		['15a Lean trailing TAB \\t', `${leanBase}\t\n`],
		['15b Lean trailing NBSP \\u00A0', `${leanBase}\u00A0\n`],
		['15c Lean trailing BOM \\uFEFF', `${leanBase}\uFEFF\n`],
	];
	for (const [label, text] of leanNegatives) {
		const res = runLeanAudit(dir, text);
		assert.equal(res.code, 1, `Lean negative "${label}" unexpectedly passed:\n${res.out}`);
	}
	assert.equal(stdNegatives.length + 3, 15, '12 Standard + 3 Lean classes = 15/15 negative gates');
});

// why: catches regression in #168 build-record L1.5/L1.6 Flowers-First, supportingMetrics, 2-metric slot-0 fix, and plumbingIsHeadline
test('build-record enforces >= 2.4.1 L1.5 visuals, L1.6 Flowers-First, 2-metric slot-0 fix, supportingMetrics, and plumbingIsHeadline', () => {
	assert.equal(typeof buildRecord.flowersFirstProblems, 'function', 'build-record exports flowersFirstProblems');
	assert.equal(typeof buildRecord.plumbingIsHeadline, 'function', 'build-record exports plumbingIsHeadline');
	const dir = makeTempKit({ VERSION: '2.4.1\n' });
	const svgs = {
		'docs/visuals/v2.4.1-flow.svg': SVG_FLOW,
		'docs/visuals/v2.4.1-bars.svg': SVG_BARS,
	};

	// L1.5: 2.4.1 requires >= 2 bespoke visuals; 2.4.0 is grandfathered.
	const oneVis = recordV241({ card: { visuals: [recordV241().card.visuals[0]] } });
	assert.ok(problems(oneVis, { root: dir, svgs }).some((p) => /L1\.5.*at least 2/.test(p)), '1 visual on 2.4.1 fails L1.5');
	assert.deepEqual(problems(recordV241(), { root: dir, svgs }), [], '2 bespoke visuals on 2.4.1 pass');
	const grand240 = recordV241({ version: '2.4.0', card: { visuals: [recordV241().card.visuals[0]] } });
	assert.ok(!problems(grand240, { root: dir, svgs }).some((p) => /L1\.5/.test(p)), '2.4.0 is grandfathered from L1.5');

	// L1.6: plumbing-only metrics caught; 2-metric slot-0 plumbing caught; Dirt & Grass Below passes.
	const plumbingOnly = recordV241({
		card: { metrics: [{ name: 'Test count', before: 100, after: 105, basis: 'measured', source: 'ci' }] },
	});
	assert.ok(buildRecord.flowersFirstProblems(plumbingOnly, { root: dir }).some((p) => /L1\.6.*Flowers First/i.test(p)), 'plumbing-only caught');
	const slot0TwoMetrics = recordV241({
		card: {
			metrics: [
				{ name: 'Test count', before: 100, after: 105, basis: 'measured', source: 'ci' },
				{ name: 'Cold start latency', before: 2.0, after: 0.4, unit: 's', basis: 'measured', source: 'local run' },
			],
		},
	});
	const slot0Hits = buildRecord.flowersFirstProblems(slot0TwoMetrics, { root: dir });
	assert.ok(slot0Hits.some((p) => /L1\.6.*slot 0|metrics\[0\]/i.test(p)), `2-metric slot-0 plumbing must be caught: ${slot0Hits.join('; ')}`);
	// Shadow mode default does not fail problems(); flowersMode: 'enforce' does.
	const shadowSeen = [];
	assert.deepEqual(problems(slot0TwoMetrics, { root: dir, svgs, onFlowersShadow: (h) => shadowSeen.push(...h) }), []);
	assert.ok(shadowSeen.length > 0, 'shadow callback notified');
	assert.ok(problems(slot0TwoMetrics, { root: dir, svgs, flowersMode: 'enforce' }).some((p) => /L1\.6/i.test(p)));

	// Flowers First + Dirt & Grass Below (card.supportingMetrics + release.supportingItems) passes and renders cleanly.
	const cleanFlowers = recordV241({
		card: {
			supportingMetrics: [
				{ name: 'Test count', before: 100, after: 105, basis: 'measured', source: 'ci' },
				{ name: 'Shadow allowlist rows', before: 3, after: 4, basis: 'code', source: 'config' },
			],
		},
		release: {
			supportingItems: ['Shadow allowlist rows and test coverage were expanded for safety.'],
		},
	});
	assert.deepEqual(buildRecord.flowersFirstProblems(cleanFlowers, { root: dir }), []);
	assert.deepEqual(problems(cleanFlowers, { root: dir, svgs, flowersMode: 'enforce' }), []);
	const renderedPr = buildRecord.prBody(cleanFlowers, { root: dir });
	assert.match(renderedPr, /\*\*Supporting metrics:\*\*/);
	assert.match(renderedPr, /\*\*Test count:\*\*/);
	const renderedNotes = buildRecord.notes(cleanFlowers, { root: dir });
	assert.match(renderedNotes, /### Supporting changes/);
	assert.match(renderedNotes, /Shadow allowlist rows/);

	// plumbingIsHeadline flag + title-stem overlap exempt legitimate plumbing builds; <= 2.4.0 grandfathered.
	const explicitFlag = recordV241({
		plumbingIsHeadline: true,
		card: { metrics: [{ name: 'Shadow allowlist rows', before: 3, after: 4, basis: 'code', source: 'config' }] },
	});
	assert.deepEqual(buildRecord.flowersFirstProblems(explicitFlag, { root: dir }), [], 'explicit plumbingIsHeadline exempts');
	const titleOverlap = recordV241({
		buildTitle: 'Day Cap Limits',
		card: { metrics: [{ name: 'Day cap', before: 5000, after: 10000, basis: 'code', source: 'config' }] },
	});
	assert.deepEqual(buildRecord.flowersFirstProblems(titleOverlap, { root: dir }), [], 'title overlap exempts');
	assert.deepEqual(buildRecord.flowersFirstProblems({ ...plumbingOnly, version: '2.4.0' }, { root: dir }), [], '2.4.0 grandfathered');
});

// why: catches regression in #168 pr-body-audit L1.5/L1.6, fold-conflict dedup, and #160 shadow-evt-0422 coordination
test('pr-body-audit applies L1.5/L1.6 for >= 2.4.1, avoids double fold fault, and keeps L1.5 active across evt-0422 rollback', () => {
	const dir = makeTempKit({
		VERSION: '2.4.1\n',
		'docs/visuals/v2.4.1-flow.svg': SVG_FLOW,
		'docs/visuals/v2.4.1-bars.svg': SVG_BARS,
	});
	const common = initRepo(dir);
	const twoVis = [
		`What to look at: flow.\n\n![Chart: flow](https://github.com/o/r/raw/${PIN_SHA}/docs/visuals/v2.4.1-flow.svg)`,
		'',
		`What to look at: timing.\n\n![Chart: timing](https://github.com/o/r/raw/${PIN_SHA}/docs/visuals/v2.4.1-bars.svg)`,
	];

	// Fold-conflict fix: a folded Visuals section in a dual body reports exactly one fold fault, never two.
	const foldedBody = validDualBody({ version: '2.4.1', visuals: twoVis, foldVisuals: true });
	const foldedRes = runAudit(dir, foldedBody, 'fix: speed up cold starts', [], NO_CI);
	assert.equal(foldedRes.code, 1, foldedRes.out);
	const foldHits = foldedRes.out.match(/never folded/g) || [];
	assert.equal(foldHits.length, 1, `expected exactly 1 fold fault, got ${foldHits.length}:\n${foldedRes.out}`);

	// #160 shadow-evt-0422 coordination: evt-0422 rollback latch cannot switch off #168 L1.5 (rollbackLatchPath: null).
	fs.writeFileSync(path.join(common, 'evt-0422-pr-body-v4-rollback.json'), JSON.stringify({ rollback: true }));
	const oneVisBody = validDualBody({ version: '2.4.1' });
	const underRollback = runAudit(dir, oneVisBody, 'fix: speed up cold starts', [], NO_CI);
	assert.equal(underRollback.code, 1, `L1.5 must still fail under evt-0422 rollback:\n${underRollback.out}`);
	assert.match(underRollback.out, /L1\.5.*at least 2/);
	fs.unlinkSync(path.join(common, 'evt-0422-pr-body-v4-rollback.json'));

	// L1.6 Flowers-First on 2-metric slot-0 plumbing: warns SHADOW by default, emits shadow row, fails with --flowers-enforce.
	const slot0Body = validDualBody({
		version: '2.4.1',
		visuals: twoVis,
		metricsLines: [
			'- **Test count:** 100 to 105 (+5, up; measured: ci)',
			'- **Cold start latency:** 2 to 0.4 s (-1.6 s, down; measured: local run)',
		],
	});
	const shadowFile = path.join(dir, 'flowers-shadow.jsonl');
	const shadowRes = runAudit(dir, slot0Body, 'fix: speed up cold starts', [], { ...NO_CI, SHADOW_INTAKE_168_BESPOKE: shadowFile });
	assert.equal(shadowRes.code, 0, `L1.6 shadow must stay exit 0:\n${shadowRes.out}`);
	assert.match(shadowRes.out, /^SHADOW\s+Visuals \(L1\.6\)/m, shadowRes.out);
	assert.ok(fs.existsSync(shadowFile), 'L1.6 shadow row written');
	const shadowRow = JSON.parse(fs.readFileSync(shadowFile, 'utf8').trim());
	assert.equal(shadowRow.shadow, 'shadow-intake-168-pr-visuals-bespoke');
	assert.equal(shadowRow.rollbackLatchPath, null);
	assert.match(shadowRow.rowSha256, /^[0-9a-f]{64}$/);

	const enforceRes = runAudit(dir, slot0Body, 'fix: speed up cold starts', ['--flowers-enforce'], NO_CI);
	assert.equal(enforceRes.code, 1, enforceRes.out);
	assert.match(enforceRes.out, /^FAIL\s+Visuals \(L1\.6\)/m, enforceRes.out);

	// Flowers First + **Supporting metrics:** passes --flowers-enforce.
	const cleanBody = validDualBody({
		version: '2.4.1',
		visuals: twoVis,
		metricsLines: ['- **Cold start latency:** 2 to 0.4 s (-1.6 s, down; measured: local run)'],
		supportingLines: ['- **Test count:** 100 to 105 (+5, up; measured: ci)'],
	});
	const cleanRes = runAudit(dir, cleanBody, 'fix: speed up cold starts', ['--flowers-enforce'], NO_CI);
	assert.equal(cleanRes.code, 0, cleanRes.out);
	assert.match(cleanRes.out, /^PASS\s+Visuals \(L1\.6\)/m, cleanRes.out);
});

// why: doc claim: pr-body SKILL.md states Flowers First, Dirt and Grass Below, and >= 2 bespoke visuals in portable vocabulary
test('pr-body SKILL.md documents Flowers First and >= 2 bespoke visuals in portable vocabulary', () => {
	const skill = fs.readFileSync(path.resolve('user/skills/pr-body/SKILL.md'), 'utf8');
	assert.ok(Buffer.byteLength(skill, 'utf8') < 14000, 'pr-body SKILL.md under 14000 B');
	const flowersLine = skill.split('\n').find((l) => /Flowers First/.test(l));
	assert.ok(flowersLine, 'Flowers First rule line present');
	assert.match(flowersLine, /Dirt & Grass Below/);
	assert.match(flowersLine, /2\.4\.1/);
	assert.match(flowersLine, /Supporting metrics|supportingMetrics/);
	assert.doesNotMatch(flowersLine, /Bedrock|Method-Kit|kit\.config|\.kit\//, 'portable non-Bedrock vocabulary');
	const bespokeLine = skill.split('\n').find((l) => /Bespoke visuals/i.test(l));
	assert.ok(bespokeLine, 'Bespoke visuals rule line present');
	assert.match(bespokeLine, /2 to 6|at least 2/);
	assert.doesNotMatch(bespokeLine, /Bedrock|Method-Kit|kit\.config|\.kit\//, 'portable non-Bedrock vocabulary');
	assert.doesNotMatch(skill, /[^\x09\x0a\x0d\x20-\x7e]/, 'pure ASCII');
});

// why: catches regression in R3-F7 (nonAscii on written+body without \r exemption, printable-ASCII title, disallowed named HTML entities)
test('pr-body-audit and Lean reject entity CR, non-ASCII titles, and disallowed named HTML entities while allowing lt/gt/amp/quot', () => {
	const dir = makeTempKit();
	const base = validDualBody({ version: '2.4.0' });
	const leanBase = validLeanBody();

	// Entity-encoded CR (&#13;) must fail non-ASCII check in both audits.
	const crStd = runAudit(dir, base.replace('First plain sentence', 'First&#13;plain sentence'), 'fix: speed up memory retrieval');
	assert.equal(crStd.code, 1, crStd.out);
	assert.match(crStd.out, /^FAIL\s+0 non-ASCII characters/m, crStd.out);
	const crLean = runLeanAudit(dir, leanBase.replace('Tightens recall', 'Tightens&#13;recall'));
	assert.equal(crLean.code, 1, crLean.out);
	assert.match(crLean.out, /^FAIL\s+0 non-ASCII characters/m, crLean.out);

	// Non-ASCII or control char in title must fail title check in both audits.
	const badTitleStd = runAudit(dir, base, 'fix: speed up \u2014 memory retrieval');
	assert.equal(badTitleStd.code, 1, badTitleStd.out);
	assert.match(badTitleStd.out, /^FAIL\s+title is type: subject/m, badTitleStd.out);
	const badTitleLean = runLeanAudit(dir, leanBase, 'fix: tighten \u2014 recall checks');
	assert.equal(badTitleLean.code, 1, badTitleLean.out);
	assert.match(badTitleLean.out, /^FAIL\s+title is type: subject/m, badTitleLean.out);

	// Disallowed named HTML entities (&mdash;, &nbsp;, &copy;) must fail; &lt; &gt; &amp; &quot; pass.
	for (const ent of ['&mdash;', '&nbsp;', '&copy;']) {
		const resStd = runAudit(dir, base.replace('First plain sentence', `First ${ent} sentence`), 'fix: speed up memory retrieval');
		assert.equal(resStd.code, 1, `Standard should reject ${ent}: ${resStd.out}`);
		assert.match(resStd.out, /^FAIL\s+0 non-ASCII characters/m, resStd.out);
		const resLean = runLeanAudit(dir, leanBase.replace('Tightens recall', `Tightens ${ent} recall`));
		assert.equal(resLean.code, 1, `Lean should reject ${ent}: ${resLean.out}`);
		assert.match(resLean.out, /^FAIL\s+0 non-ASCII characters/m, resLean.out);
	}
	const okEntStd = runAudit(dir, base.replace('First plain sentence', 'First &lt;a&gt; &amp; &quot;b&quot; sentence'), 'fix: speed up memory retrieval');
	assert.equal(okEntStd.code, 0, `Standard should allow lt/gt/amp/quot:\n${okEntStd.out}`);
	const okEntLean = runLeanAudit(dir, leanBase.replace('Tightens recall', 'Tightens &lt;a&gt; &amp; &quot;b&quot; recall'));
	assert.equal(okEntLean.code, 0, `Lean should allow lt/gt/amp/quot:\n${okEntLean.out}`);
});

// why: guards rule:post-merge-check (each Owner-TTY twin stays byte-identical with its user copy)
const U9_TWINS = [
	['user/kit-tools/audits/pr-body-audit.mjs', 'project/.claude/pr-body-audit.mjs', 'FLOWERS_FIRST_GATE_MODE'],
	['user/kit-tools/audits/pr-body-audit-lean.mjs', 'project/.claude/pr-body-audit-lean.mjs', 'trimTail('],
	['user/skills/pr-body/SKILL.md', 'project/.agents/skills/pr-body/SKILL.md', 'Flowers First'],
];
// why: guards rule:post-merge-check (Owner-TTY twin matches its user twin byte-for-byte)
for (const [userPath, projPath, marker] of U9_TWINS) {
	test(`twin parity: ${projPath} matches ${userPath}`, () => {
		const proj = fs.readFileSync(path.resolve(projPath), 'utf8');
		const user = fs.readFileSync(path.resolve(userPath), 'utf8');
		assert.ok(proj.includes(marker), `${projPath} is missing expected marker ${marker}`);
		assert.equal(proj, user, 'twins are byte-identical');
	});
}
