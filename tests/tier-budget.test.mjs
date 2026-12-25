// Intake #202 B1: tests for the locked 4-Tier budget catalog (T1 5 / T2 5 / T3 7 / T4 4 incl. Codex Astro).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MODEL_CATALOG } from '../user/kit-tools/model-table.mjs';
import {
	HOLD_CODES,
	SWEEP_MAX,
	TIER_CATALOG,
	catalogSummary,
	checkSweepCount,
	checkTierBudget,
	classifyScope,
	isBannedClaude56,
	isValidHoldCode,
	resolveTierEntry,
} from '../user/kit-tools/tier-budget.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'user', 'kit-tools', 'tier-budget.mjs');

// why: catches non-ASCII bytes or drifting tier counts away from the locked #202 4-Tier catalog (5/5/7/4)
test('TIER_CATALOG matches locked 5/5/7/4 counts, all 20 model-table entries, gemini-helium T2, and Codex Astro T4', () => {
	const src = fs.readFileSync(CLI, 'utf8');
	assert.ok([...src].every((c) => c.charCodeAt(0) < 128), 'tier-budget.mjs must be pure ASCII');
	const summary = catalogSummary();
	assert.deepEqual(summary.counts, { T1: 5, T2: 5, T3: 7, T4: 4 });
	assert.equal(summary.total, 21);

	const allEntries = [1, 2, 3, 4].flatMap((t) => TIER_CATALOG[t]);
	const byId = new Map(allEntries.map((e) => [e.id, e]));
	for (const [id, meta] of Object.entries(MODEL_CATALOG)) {
		assert.ok(byId.has(id), `missing model-table entry ${id}`);
		assert.equal(byId.get(id).family, meta.family, `${id} family mismatch`);
		assert.equal(byId.get(id).tier, meta.rank, `${id} tier mismatch`);
	}
	assert.equal(resolveTierEntry('gemini-helium').tier, 2);
	assert.equal(resolveTierEntry('gemini-helium').rank, 2);
	assert.equal(resolveTierEntry('Astro').id, 'codex-astro');
	assert.equal(resolveTierEntry('Astro').family, 'openai');
	assert.equal(resolveTierEntry('Astro').tier, 4);
	assert.equal(resolveTierEntry('codex-astro').advisoryOnly, true);
});

// why: catches effort-qualified seats gaining rank without their required effort
test('resolveTierEntry enforces effort gates for gemini-4-hydrogen@med+ and grok-4.7@xhigh', () => {
	assert.equal(resolveTierEntry('gemini-4-hydrogen', 'low').effectiveTier, 1);
	assert.equal(resolveTierEntry('gemini-4-hydrogen', 'medium').effectiveTier, 2);
	assert.equal(resolveTierEntry('gemini-4-hydrogen', 'high').effectiveTier, 2);
	assert.equal(resolveTierEntry('grok-4.7', 'high').effectiveTier, 2);
	assert.equal(resolveTierEntry('grok-4.7', 'xhigh').effectiveTier, 3);
});

// why: catches silent escalation above target tier without sameTierTried or jumping more than +1
test('checkTierBudget enforces +1 fallback requiring sameTierTried and blocks +2 jumps', () => {
	const same = checkTierBudget({ targetTier: 'T2', model: 'claude-sonnet-5-5' });
	assert.equal(same.ok, true);
	assert.equal(same.code, 'OK');

	const noSameTier = checkTierBudget({ targetTier: 'T2', model: 'claude-opus-5-5', fallback: true, sameTierTried: false });
	assert.equal(noSameTier.ok, false);
	assert.equal(noSameTier.code, 'TIER_CEILING');

	const noFallbackFlag = checkTierBudget({ targetTier: 'T2', model: 'claude-opus-5-5', fallback: false, sameTierTried: true });
	assert.equal(noFallbackFlag.ok, false);
	assert.equal(noFallbackFlag.code, 'TIER_CEILING');

	const plusOne = checkTierBudget({ targetTier: 'T2', model: 'claude-opus-5-5', fallback: true, sameTierTried: true });
	assert.equal(plusOne.ok, true);
	assert.equal(plusOne.code, 'FALLBACK_PLUS_ONE');
	assert.equal(plusOne.fallbackUsed, true);

	const plusTwo = checkTierBudget({ targetTier: 'T2', model: 'claude-fable-5-2', fallback: true, sameTierTried: true });
	assert.equal(plusTwo.ok, false);
	assert.equal(plusTwo.code, 'TIER_CEILING');

	const astroFallback = checkTierBudget({ targetTier: 'T3', model: 'Astro', fallback: true, sameTierTried: true });
	assert.equal(astroFallback.ok, true);
	assert.equal(astroFallback.model, 'codex-astro');
});

// why: catches sweeps exceeding 2, unknown hold codes, or wrong scope buckets
test('checkSweepCount, HOLD_CODES, and classifyScope enforce locked #202 caps', () => {
	assert.equal(SWEEP_MAX, 2);
	assert.deepEqual(HOLD_CODES, ['SECURITY_CAP', 'DEP_WAIT', 'OWNER_HOLD', 'QUOTA_HOLD']);
	assert.equal(checkSweepCount(2).ok, true);
	assert.equal(checkSweepCount(3).ok, false);
	assert.equal(checkTierBudget({ targetTier: 1, model: 'claude-haiku-5-5', sweepCount: 3 }).code, 'SWEEP_CAP');
	for (const code of HOLD_CODES) {
		assert.equal(isValidHoldCode(code), true);
		assert.equal(checkTierBudget({ targetTier: 1, model: 'claude-haiku-5-5', hold: code }).ok, true);
	}
	assert.equal(checkTierBudget({ targetTier: 1, model: 'claude-haiku-5-5', hold: 'FAKE_HOLD' }).code, 'INVALID_HOLD');
	assert.equal(classifyScope(2).label, '<3u');
	assert.equal(classifyScope(3).label, '3-4u');
	assert.equal(classifyScope(4).label, '3-4u');
	assert.equal(classifyScope(5).label, '>=5u');
});

// why: catches Claude 5.6 anywhere in the catalog or accepted by checkTierBudget, and NG #367 Opus/Carbon in recall*
test('tier-budget bans Claude 5.6 everywhere and blocks Opus/Carbon when recallContext is true', () => {
	for (const tierNum of [1, 2, 3, 4]) {
		for (const e of TIER_CATALOG[tierNum]) {
			assert.equal(isBannedClaude56(e.id), false, `${e.id} must not be Claude 5.6`);
		}
	}
	for (const bad of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-6', 'claude-fable-5-6', 'anthropic/claude-5.6', 'opus-5.6']) {
		assert.equal(isBannedClaude56(bad), true, bad);
		const res = checkTierBudget({ targetTier: 4, model: bad });
		assert.equal(res.ok, false, bad);
		assert.equal(res.code, 'CLAUDE_56_BANNED', bad);
	}
	assert.equal(checkTierBudget({ targetTier: 3, model: 'claude-opus-5-5', recallContext: true }).code, 'RECALL_MODEL_BANNED');
	assert.equal(checkTierBudget({ targetTier: 4, model: 'gemini-4-carbon', recallContext: true }).code, 'RECALL_MODEL_BANNED');
	assert.equal(checkTierBudget({ targetTier: 1, model: 'claude-haiku-5-5', recallContext: true }).ok, true);
});

// why: catches CLI regression on --summary or bad usage exit code
test('tier-budget CLI --summary prints locked counts and rejects bad flags', () => {
	const ok = spawnSync(process.execPath, [CLI, '--summary'], { encoding: 'utf8' });
	assert.equal(ok.status, 0, ok.stderr);
	const parsed = JSON.parse(ok.stdout);
	assert.deepEqual(parsed.counts, { T1: 5, T2: 5, T3: 7, T4: 4 });
	const bad = spawnSync(process.execPath, [CLI, '--nope'], { encoding: 'utf8' });
	assert.equal(bad.status, 2);
});
