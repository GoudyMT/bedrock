// Advisory Lead self-handoff (Bedrock-only opt-in): writes non-plan .kit/lead-handoff-state.json <=4096B pure ASCII,
// fixes flat Gemini PLANNER_RESPONSE token reading, enforces 0 hard-block deadlock, 0 *HANDOFF.md bypass allowlist,
// and 0 internal workspace symbol leaks.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const MOD = path.resolve('user/kit-tools/lead-handoff.mjs');

// why: catches lead-handoff failing to read flat Gemini PLANNER_RESPONSE rows, writing >4096B or non-ASCII state, or hard-blocking the lead
test('lead-handoff writes opt-in advisory .kit/lead-handoff-state.json <=4096B ASCII, reads flat Gemini PLANNER_RESPONSE, and never hard-blocks', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lead-handoff.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	assert.equal(typeof mod.readLeadTokens, 'function', 'lead-handoff.mjs must export readLeadTokens');
	assert.equal(typeof mod.writeLeadHandoffState, 'function', 'lead-handoff.mjs must export writeLeadHandoffState');
	assert.equal(typeof mod.readLeadHandoffState, 'function', 'lead-handoff.mjs must export readLeadHandoffState');
	assert.equal(typeof mod.evaluateLeadHandoff, 'function', 'lead-handoff.mjs must export evaluateLeadHandoff');
	assert.equal(mod.LEAD_ADVISORY_CAP, 250000);
	assert.equal(mod.STATE_MAX_BYTES, 4096);

	const root = kitTemp.makeTemp('lead-ho-');
	// Flat Gemini PLANNER_RESPONSE row (no usageMetadata object).
	const flatTx = path.join(root, 'flat-gemini.jsonl');
	fs.writeFileSync(flatTx, `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', input_tokens: 180000, cache_read_tokens: 80000, output_tokens: 2000 })}\n`);
	const flatRead = mod.readLeadTokens(flatTx);
	assert.equal(flatRead.provider, 'gemini');
	assert.equal(flatRead.tokens, 262000, `flat Gemini PLANNER_RESPONSE must sum flat fields, got ${JSON.stringify(flatRead)}`);

	// Default opt-in = false emits no advisory and writes nothing.
	const notOpted = mod.evaluateLeadHandoff({ repoRoot: root, transcriptPath: flatTx, optIn: false });
	assert.equal(notOpted.advisory, false);
	assert.equal(notOpted.decision, 'allow');
	assert.equal(notOpted.hardBlock, false);
	assert.equal(fs.existsSync(path.join(root, '.kit', 'lead-handoff-state.json')), false);

	// Opt-in = true at >= 250K writes .kit/lead-handoff-state.json and returns advisory allow (NEVER deny/hard-block).
	const opted = mod.evaluateLeadHandoff({ repoRoot: root, transcriptPath: flatTx, optIn: true });
	assert.equal(opted.advisory, true);
	assert.equal(opted.decision, 'allow');
	assert.equal(opted.hardBlock, false);
	assert.ok(typeof opted.additionalContext === 'string' && opted.additionalContext.length > 0 && opted.additionalContext.length <= 160);

	const stateFile = path.join(root, '.kit', 'lead-handoff-state.json');
	assert.equal(fs.existsSync(stateFile), true, '.kit/lead-handoff-state.json must be written');
	const raw = fs.readFileSync(stateFile);
	assert.ok(raw.length <= 4096, 'state file must be <= 4096 B');
	assert.match(raw.toString('utf8'), /^[\x09\x0a\x0d\x20-\x7e]+$/, 'state file must be pure ASCII');
	const parsed = mod.readLeadHandoffState(root);
	assert.equal(parsed.ok, true, JSON.stringify(parsed));
	assert.equal(parsed.state.role, 'lead');
	assert.equal(parsed.state.tokens, 262000);
	assert.equal(typeof parsed.state.advisory, 'string');
	assert.equal(typeof parsed.state.nextStep, 'string');
	assert.ok(!Number.isNaN(Date.parse(parsed.state.at)));
});

// why: catches lead-handoff writing through symlinks, accepting oversize/non-ASCII state, or leaking Method-Kit/T3/HANDOFF.md symbols
test('lead-handoff denies symlink/oversize/non-ASCII state and contains zero HANDOFF.md bypass or external workspace symbol leaks', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lead-handoff.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	const src = fs.readFileSync(MOD, 'utf8');

	// Zero external workspace symbols and zero *HANDOFF.md bypass allowlist.
	assert.doesNotMatch(src, /Method-Kit|HUB-HANDOFF\.md|BUILD-LEAD-SOP|t3-code/i, 'lead-handoff.mjs must not leak external workspace symbols');
	assert.doesNotMatch(src, /HANDOFF\.md/i, 'lead-handoff.mjs must have zero *HANDOFF.md bypass allowlist');

	const root = kitTemp.makeTemp('lead-ho-deny-');
	// Oversize write refused.
	const over = mod.writeLeadHandoffState(root, { tokens: 260000, advisory: 'x'.repeat(4200), nextStep: 'rotate' });
	assert.equal(over.ok, false, 'oversize >4096B state must be refused');

	// Non-ASCII write refused.
	const nonAscii = mod.writeLeadHandoffState(root, { tokens: 260000, advisory: 'bad-\u00e9', nextStep: 'rotate' });
	assert.equal(nonAscii.ok, false, 'non-ASCII state must be refused');

	// Symlink target refused fail-closed.
	const kitDir = path.join(root, '.kit');
	fs.mkdirSync(kitDir, { recursive: true });
	const decoy = path.join(root, 'outside.json');
	fs.writeFileSync(decoy, '{}');
	const statePath = path.join(kitDir, 'lead-handoff-state.json');
	let linked = true;
	try { fs.symlinkSync(decoy, statePath); } catch { linked = false; }
	if (linked) {
		const symW = mod.writeLeadHandoffState(root, { tokens: 260000, advisory: 'rotate soon', nextStep: 'start fresh' });
		assert.equal(symW.ok, false);
		assert.equal(symW.exitCode, 2);
		assert.equal(symW.hookFault, true);
		const symR = mod.readLeadHandoffState(root);
		assert.equal(symR.ok, false);
		assert.equal(symR.exitCode, 2);
		assert.equal(symR.hookFault, true);
	}
});
