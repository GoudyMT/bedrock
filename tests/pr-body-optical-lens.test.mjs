import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { problems, v4GateProblems } from '../scripts/build-record.mjs';

kitTemp.sessionRoot();
const AUDIT = path.resolve('user/kit-tools/audits/pr-body-audit.mjs');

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
