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
	const r = spawnSync(process.execPath, [AUDIT, bodyFile, title, ...extraArgs], {
		cwd: dir,
		env: { ...process.env, ...env },
		encoding: 'utf8',
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('kit.config.json flips cardFormat to dual and configures recall dayCap and shadows', () => {
	const cfg = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8'));
	assert.equal(cfg.cardFormat, 'dual');
	assert.equal(cfg.recall.dayCap, 10000);
	assert.equal(cfg.recall.rollbackLatchPath, null);
	assert.equal(cfg['shadow-intake-152-model-downshift'].rollbackLatchPath, null);
	assert.equal(cfg.dualCardGate.rollbackLatchPath, null);
	assert.equal(cfg.opticalLens.rollbackLatchPath, null);
});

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

	// Rollback via .kit/optical-lens-rollback.json disables optical-lens gate without affecting v4
	fs.mkdirSync(path.join(dir, '.kit'), { recursive: true });
	fs.writeFileSync(path.join(dir, '.kit', 'optical-lens-rollback.json'), JSON.stringify({ rollback: true }));
	const rolled = runAudit(dir, badLensBody, 'feat: recall wall-clock speedup', ['--optical-lens-enforce']);
	assert.doesNotMatch(rolled.out, /optical lens/i);
});

test('pr-body SKILL.md stays under 14000 bytes and documents Dual Card v4 and PR Optical Lens', () => {
	const skill = fs.readFileSync(path.resolve('user/skills/pr-body/SKILL.md'), 'utf8');
	assert.ok(Buffer.byteLength(skill, 'utf8') < 14000, 'pr-body SKILL.md under 14000 B');
	assert.match(skill, /never copy a legacy Value Card/i);
	assert.match(skill, /optical-lens: required/);
	assert.match(skill, /\[CP\]/);
	assert.match(skill, /\[A\]/);
});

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
