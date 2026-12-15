// The reviewer hook's dollar reserve (K357): a reviewer is stopped when its spend plus the reserve reaches the
// ceiling. The reserve is twice the dearest call so far plus room for the report, so one dear call no longer
// stops a role that has most of its ceiling left. Prices are list prices of sonnet-5-5: $10 per million output tokens.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { runHook, gitTree } from './kit-helpers.mjs';

const { dollars, reportDollars } = createRequire(import.meta.url)('../user/kit-hooks/prices.cjs');

kitTemp.sessionRoot();

// Output tokens of each call at sonnet-5-5: 4,500 is $0.045, 500 is $0.005, 14,000 is $0.14.
const CHEAP = [4500, 4500, 4500, 500];
const DEAR = 14000;
const brief = (ceilingLine) => ['Sweep: 0123456789abcdef role 1', 'Call cap: 40. A call is one message.', ceilingLine, '', 'Role: reviewer', 'Question: Is it right?', ''].join('\n');

// A reviewer transcript: the brief, then one assistant message per call, each { output, model }.
function verdict(ceilingLine, calls, cwd) {
	const dir = kitTemp.makeTemp('reserve-');
	const session = path.join(dir, 'session-1');
	fs.mkdirSync(path.join(session, 'subagents'), { recursive: true });
	const lines = [{ message: { role: 'user', content: brief(ceilingLine) } }];
	calls.forEach((c, i) => {
		const { output, model, reread = 0, input = 0, create = 0 } = typeof c === 'number' ? { output: c, model: 'claude-sonnet-5-5' } : c;
		lines.push({ message: { role: 'assistant', id: `m${i}`, model, usage: { input_tokens: input, cache_read_input_tokens: reread, cache_creation_input_tokens: create, output_tokens: output } } });
	});
	fs.writeFileSync(path.join(session, 'subagents', 'agent-r1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
	const r = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', transcript_path: `${session}.jsonl`, agent_id: 'r1', agent_type: 'reviewer', ...(cwd ? { cwd } : {}), tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
}

// why: guards rule:swarm-contract (a reviewer keeps the budget its contract set: ceiling $1.44, four cheap calls then one $0.14 call, the next tool is allowed) (K357 S1)
test('ceiling $1.44, four cheap calls then one $0.14 call: the next tool is allowed, not refused with "Dollar ceiling reached ($0.28 of $1.44)"', () => {
	const v = verdict('Dollar ceiling: $1.44', [...CHEAP, DEAR]);
	assert.equal(v.permissionDecision, 'allow', v.permissionDecisionReason);
});

// why: catches a reviewer whose spend plus twice its dearest call plus the report reaches the ceiling is still stopped (K357 S2)
test('a reviewer whose spend plus twice its dearest call plus the report reaches the ceiling is still stopped', () => {
	// spend $0.28 + 2 x $0.14 + report $0.05 = $0.61
	const stopped = verdict('Dollar ceiling: $0.60', [...CHEAP, DEAR]);
	assert.equal(stopped.permissionDecision, 'deny', 'spend and reserve over the ceiling');
	assert.match(stopped.permissionDecisionReason, /Dollar ceiling reached \(\$0\.28 of \$0\.60\)/);
	// The exact edge, from the price table in the hook's order: spend, then twice the dearest call plus the report.
	const spends = [...CHEAP, DEAR].map((o) => dollars({ output_tokens: o }, 'claude-sonnet-5-5'));
	const edge = spends.reduce((t, x) => t + x, 0) + (2 * Math.max(...spends) + reportDollars('claude-sonnet-5-5'));
	const at = verdict(`Dollar ceiling: $${edge}`, [...CHEAP, DEAR]);
	assert.equal(at.permissionDecision, 'deny', 'a ceiling equal to spend plus reserve');
	const above = verdict(`Dollar ceiling: $${edge + 1e-9}`, [...CHEAP, DEAR]);
	assert.equal(above.permissionDecision, 'allow', above.permissionDecisionReason);
	const room = verdict('Dollar ceiling: $0.62', [...CHEAP, DEAR]);
	assert.equal(room.permissionDecision, 'allow', room.permissionDecisionReason);
	// M8: the reserve also holds the report call's input: the last call's context (here 2,000,000 cache-read tokens)
	// re-read at its model's cache-read price. The edge moves up by that amount, pinned both sides.
	const REREAD = 2000000;
	const calls = [...CHEAP, { output: DEAR, model: 'claude-sonnet-5-5', reread: REREAD }];
	const spend2 = [...CHEAP.map((o) => dollars({ output_tokens: o }, 'claude-sonnet-5-5')), dollars({ output_tokens: DEAR, cache_read_input_tokens: REREAD }, 'claude-sonnet-5-5')];
	const reread = dollars({ cache_read_input_tokens: REREAD }, 'claude-sonnet-5-5');
	const edge2 = spend2.reduce((t, x) => t + x, 0) + (2 * Math.max(...spend2) + reportDollars('claude-sonnet-5-5') + reread);
	const atReread = verdict(`Dollar ceiling: $${edge2}`, calls);
	assert.equal(atReread.permissionDecision, 'deny', 'a ceiling equal to spend plus reserve with the report call input');
	const justBelow = verdict(`Dollar ceiling: $${edge2 - 1e-9}`, calls);
	assert.equal(justBelow.permissionDecision, 'deny', 'just below the new edge');
	const aboveReread = verdict(`Dollar ceiling: $${edge2 + 1e-9}`, calls);
	assert.equal(aboveReread.permissionDecision, 'allow', aboveReread.permissionDecisionReason);
	// M8, second case: the dearest call is an earlier one (with a big context of its own), the last call is small, on a
	// model with another cache-read price, and has all three input kinds. The report call re-reads the LAST call's whole
	// context (input + cache read + cache creation) at the LAST call's model's cache-read price.
	const first = { output: DEAR, model: 'claude-sonnet-5-5', reread: 1000000 };
	const tail = { output: 500, model: 'claude-opus-5', input: 1000, reread: 3000, create: 2000 };
	const calls2 = [first, ...CHEAP.slice(0, 3).map((o) => ({ output: o, model: 'claude-sonnet-5-5' })), tail];
	const spend3 = calls2.map((c) => dollars({ output_tokens: c.output, input_tokens: c.input, cache_read_input_tokens: c.reread, cache_creation_input_tokens: c.create }, c.model));
	const context = tail.input + tail.reread + tail.create;
	const reread3 = dollars({ cache_read_input_tokens: context }, tail.model);
	const edge3 = spend3.reduce((t, x) => t + x, 0) + (2 * Math.max(...spend3) + reportDollars(tail.model) + reread3);
	assert.equal(Math.max(...spend3), spend3[0], 'the dearest call is the first one');
	assert.equal(verdict(`Dollar ceiling: $${edge3}`, calls2).permissionDecision, 'deny', 'at the edge with the last call re-read at its own price');
	assert.equal(verdict(`Dollar ceiling: $${edge3 - 1e-9}`, calls2).permissionDecision, 'deny', 'just below the edge');
	const above3 = verdict(`Dollar ceiling: $${edge3 + 1e-9}`, calls2);
	assert.equal(above3.permissionDecision, 'allow', above3.permissionDecisionReason);
});

// why: catches a call on an unknown model is priced at the dearest model, so the reserve only grows, logged (K357 S3)
test('a call on an unknown model is priced at the dearest model, so the reserve only grows, logged', () => {
	// The dearest model's output is $40 per million (fable-5-2 MAX_PRICE): the dear call is $0.56, spend $0.70, reserve 2 x 0.56 + 0.20 = 1.32 ($2.02 total).
	const unknown = [...CHEAP, { output: DEAR, model: 'claude-mystery-9' }];
	const repo = gitTree();
	const logRows = () => {
		const f = path.join(repo, '.git', 'kit-guard-open.log');
		return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
	};
	const stopped = verdict('Dollar ceiling: $2.00', unknown, repo);
	assert.equal(stopped.permissionDecision, 'deny', 'priced at the dearest model');
	assert.match(stopped.permissionDecisionReason, /Dollar ceiling reached \(\$0\.70 of \$2\.00\)/);
	// Logged: one row in the git folder's log, naming the model and the pricing.
	const rows = logRows();
	assert.equal(rows.length, 1, 'one row for the unknown model');
	assert.match(rows[0].cause, /claude-mystery-9/);
	assert.match(rows[0].cause, /priced at the dearest/);
	const room = verdict('Dollar ceiling: $2.05', unknown, repo);
	assert.equal(room.permissionDecision, 'allow', room.permissionDecisionReason);
	// The same calls on a known model reserve less and log nothing more.
	const known = verdict('Dollar ceiling: $1.30', [...CHEAP, DEAR], repo);
	assert.equal(known.permissionDecision, 'allow', known.permissionDecisionReason);
	assert.equal(logRows().length, rows.length + 1, 'only the unknown-model run added a row');
});

// why: catches a call-cap or dollar-ceiling deny that is a long paragraph over 128 bytes or offers a bypass, a model id with an effort, agy or build suffix priced as unknown, and a plan-check line over 250 bytes (K423 Intake 38 Intake 47 U2-S6)
test('K423 call-cap and plan-check enforce reserve and compact Springboard diagnostics', async () => {
	const { capHook } = await import('./kit-helpers.mjs');
	// Each section runs on its own, so one failing section never hides the others; the faults are asserted once at the end.
	const faults = [];
	const soft = (label, fn) => {
		try { fn(); } catch (e) { if (e && e.code === 'ERR_ASSERTION') faults.push(`${label}: ${e.message}`); else throw e; }
	};
	// Springboard diagnostic: what + where + exact fix + next command in at most 128 bytes for a hook deny, 0 bytes for an allow,
	// and no bypass hint. The held wording a test pins stays: "Dollar ceiling reached ($spent of $ceiling)".
	soft('dollar ceiling deny', () => {
		const stopped = verdict('Dollar ceiling: $0.60', [...CHEAP, DEAR]);
		assert.equal(stopped.permissionDecision, 'deny');
		const reason = stopped.permissionDecisionReason;
		assert.match(reason, /^Dollar ceiling reached \(\$0\.28 of \$0\.60\)/, reason);
		assert.ok(Buffer.byteLength(reason) <= 128, `a hook deny is at most 128 bytes, this one is ${Buffer.byteLength(reason)}: ${reason}`);
		assert.match(reason, /hand-?back|report/i, `it names the next step: ${reason}`);
		assert.doesNotMatch(reason, /bypass|override|no-verify|work around|ignore this/i, `no bypass hint: ${reason}`);
		const allowed = verdict('Dollar ceiling: $1.44', [...CHEAP, DEAR]);
		assert.equal(allowed.permissionDecision, 'allow');
		assert.equal(allowed.permissionDecisionReason, undefined, 'an allow says nothing (0 B)');
		assert.equal(verdict('Dollar ceiling: $0.60', [...CHEAP, DEAR]).permissionDecisionReason, reason, 'repeat: the same transcript gives the same words');
	});
	// Intake 38: the call cap's own deny is the same compact shape. Under the cap an allow is silent; at the cap (10 of 12, the last
	// two calls being the refused one and the report) the deny keeps its held opening and its next step, in at most 128 bytes.
	soft('call cap deny', () => {
		const capDir = kitTemp.makeTemp('cap-diag-');
		const quiet = capHook(capDir, 9, 12);
		assert.equal(quiet.permissionDecision, 'allow');
		assert.equal(quiet.permissionDecisionReason, undefined, 'a call under the cap says nothing (0 B)');
		const capStop = capHook(capDir, 10, 12);
		assert.equal(capStop.permissionDecision, 'deny');
		const capReason = capStop.permissionDecisionReason;
		assert.match(capReason, /^Call cap reached \(10 of 12\)/, capReason);
		assert.match(capReason, /hand in your report/, capReason);
		assert.ok(Buffer.byteLength(capReason) <= 128, `a call-cap deny is at most 128 bytes, this one is ${Buffer.byteLength(capReason)}: ${capReason}`);
		assert.doesNotMatch(capReason, /bypass|override|no-verify|work around/i, capReason);
		assert.equal(capHook(capDir, 10, 12).permissionDecisionReason, capReason, 'repeat: the same transcript gives the same words');
	});
	// Intake 47 P0: a model id is read as the model it names before it is priced. An effort suffix, an agy spelling and a build
	// spelling each price at their own model (far under the ceiling); an id that is no model at all stays at the dearest price and
	// is logged once. prices.cjs is not edited.
	soft('model id normalization', () => {
		const calls = (model) => [...CHEAP.map((output) => ({ output, model })), { output: DEAR, model }];
		const repo = gitTree();
		const logRows = () => {
			const f = path.join(repo, '.git', 'kit-guard-open.log');
			return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
		};
		const priced = [];
		for (const [model, ceiling] of [['claude-sonnet-5-5-high', '$1.44'], ['claude-opus-5-5-xhigh', '$1.44'], ['gemini-flash-worker-agy', '$0.60'], ['grok-4.7-build', '$1.00']]) {
			const v = verdict(`Dollar ceiling: ${ceiling}`, calls(model), repo);
			if (v.permissionDecision !== 'allow') priced.push(`${model} under ${ceiling} is priced as unknown: ${v.permissionDecisionReason}`);
		}
		assert.deepEqual(priced, [], 'each normalized id is priced at its own model');
		assert.deepEqual(logRows(), [], 'a normalized id is a known model: no unknown-model row');
		const unknown = verdict('Dollar ceiling: $2.00', calls('claude-mystery-9'), repo);
		assert.equal(unknown.permissionDecision, 'deny');
		assert.match(unknown.permissionDecisionReason, /Dollar ceiling reached \(\$1\.12 of \$2\.00\)/, 'an unknown id is priced at the dearest: 28000 output tokens at $40 per million');
		assert.equal(logRows().length, 1, 'one row for the unknown model');
		const unknownEffort = verdict('Dollar ceiling: $2.00', calls('claude-mystery-9-high'), repo);
		assert.equal(unknownEffort.permissionDecision, 'deny', 'an unknown family with an effort suffix is still unknown');
		assert.match(unknownEffort.permissionDecisionReason, /Dollar ceiling reached \(\$1\.12 of \$2\.00\)/, unknownEffort.permissionDecisionReason);
		assert.equal(logRows().length, 2, 'unknown family with effort suffix also logs an unknown-model row');
	});
	// plan-check: a refusal is one short line that names the file; no line over 250 bytes, no bypass hint. The plan is read by a
	// relative path and the temp folder is scrubbed from the output, so a line's length never depends on where the OS keeps temp.
	const { spawnSync } = await import('node:child_process');
	const dir = kitTemp.makeTemp('plan-lock-diag-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir }).status, 0);
	const head = '| Id | Title | Files (exact; mark new files) | Tests to write first, and the failure each must show | Done when | Risk | Category | Tester | Runs | Built by |';
	const row = (id, f) => `| ${id} | t | \`${f}\` | x -> spec-1 | x | low | logic |  | parallel | builder |`;
	fs.writeFileSync(path.join(dir, 'plan.md'), ['# Batch plan - x', '', '## Units', '', head, '|---|---|---|---|---|---|---|---|---|---|', row('U1', 'src/a.mjs'), row('U2', 'src/b.mjs'), '', '## Collision list', ''].join('\n'));
	const r = spawnSync(process.execPath, [path.resolve('user/kit-tools/plan-check.mjs'), 'plan.md', '--lock-rows'], { cwd: dir, encoding: 'utf8' });
	const real = fs.realpathSync.native(dir);
	const scrub = (s) => [real, dir, real.replace(/\\/g, '/'), dir.replace(/\\/g, '/')].reduce((t, p) => t.split(p).join('.'), s);
	const text = scrub(r.stdout);
	soft('plan-check lock diagnostic', () => {
		assert.equal(r.status, 1, r.stdout + r.stderr);
		const faultLines = text.split('\n').filter((l) => l.startsWith('fault:') && /kit-plan-lock\.json/.test(l));
		assert.equal(faultLines.length, 1, text);
		for (const l of text.split('\n')) assert.ok(Buffer.byteLength(l) <= 250, `a CLI diagnostic line is at most 250 bytes: ${Buffer.byteLength(l)} ${l}`);
		assert.doesNotMatch(text, /bypass|override|no-verify/i);
		assert.match(faultLines[0], /plan-check|--lock-rows|--preflight|flow-check|run /, `it names the next command: ${faultLines[0]}`);
	});
	assert.deepEqual(faults, []);
});

// why: catches call-cap ignoring Gemini prompt, cached, or thinking tokens, or double-counting cachedContentTokenCount inside promptTokenCount (K532)
// planted: {"file":"user/kit-hooks/call-cap.cjs","was":"const cached = Math.max(0, Number(u.cachedContentTokenCount) || 0);","to":"const cached = 0;"}
test('K532 call-cap geminiRoleCalls bills prompt cached and thinking tokens without double-counting cached reads', () => {
	const dir = kitTemp.makeTemp('cap-k532-billing-');
	const checkRows = (name, rows) => {
		const tp = path.join(dir, `${name}.jsonl`);
		fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
		const r = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', transcript_path: tp, agent_id: `g-${name}`, agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
	};
	const row = (usageMetadata) => ({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', usageMetadata });
	// At gemini-4-neon ($3/1M input, $0.15/1M cacheRead): prompt 500k w/ 400k cached = 100k uncached ($0.30) + 400k cached ($0.06) = $0.36 (allow).
	const noDoubleCount = checkRows('cached-no-double', [row({ promptTokenCount: 500000, cachedContentTokenCount: 400000, candidatesTokenCount: 0 })]);
	assert.equal(noDoubleCount.permissionDecision, 'allow', `cached reads double-counted: ${noDoubleCount.permissionDecisionReason}`);
	// Prompt 334k uncached = $1.002 >= $1.00 (deny).
	const promptDeny = checkRows('prompt-over', [row({ promptTokenCount: 334000, cachedContentTokenCount: 0, candidatesTokenCount: 0 })]);
	assert.equal(promptDeny.permissionDecision, 'deny', 'prompt tokens over $1.00 must deny');
	assert.match(String(promptDeny.permissionDecisionReason), /Dollar ceiling reached \(\$1\.00 of \$1\.00\)/);
	// Thinking 66,667 at $15/1M output = $1.000005 >= $1.00 (deny).
	const thinkDeny = checkRows('think-over', [row({ promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 66667 })]);
	assert.equal(thinkDeny.permissionDecision, 'deny', 'thinking tokens over $1.00 must deny');
});

// why: catches call-cap billing only the last Gemini row, so rows each under $1.00 run past the $1.00 ceiling together (K532)
test('K532 call-cap sums every Gemini row: two rows each under $1.00 and together over it are refused', () => {
	const dir = kitTemp.makeTemp('cap-k532-sum-');
	const tp = path.join(dir, 'two-rows.jsonl');
	// Each row: 200,000 uncached prompt tokens at gemini-4-neon's $3 per million = $0.60; together $1.20.
	const row = { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', usageMetadata: { promptTokenCount: 200000, candidatesTokenCount: 0 } };
	fs.writeFileSync(tp, [row, row].map((r) => JSON.stringify(r)).join('\n') + '\n');
	const r = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', transcript_path: tp, agent_id: 'g-sum', agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
	assert.equal(r.status, 0, r.stderr);
	const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
	assert.equal(out.permissionDecision, 'deny', 'two $0.60 rows are $1.20, over the $1.00 ceiling');
	assert.match(String(out.permissionDecisionReason), /Dollar ceiling reached \(\$1\.20 of \$1\.00\)/);
});

// why: catches call-cap billing $0 for flat Gemini token rows or tool-use prompt tokens, widening explore and researcher past their own limits, or letting a Gemini reviewer run unmetered (K532)
test('K532 call-cap bills flat and tool-use Gemini tokens, keeps each role\'s own lower limits, and meters a Gemini reviewer', () => {
	const dir = kitTemp.makeTemp('cap-k532-shapes-');
	const run = (name, rows, agentType = 'builder') => {
		const tp = path.join(dir, `${name}.jsonl`);
		fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
		const r = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', transcript_path: tp, agent_id: `g-${name}`, agent_type: agentType, tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
	};
	const planner = (extra) => ({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', ...extra });
	const faults = [];
	// Flat row: 500k input ($1.50) + 400k cache reads ($0.06) + 100k output ($1.50) = $3.06.
	const flat = run('flat', [planner({ input_tokens: 500000, cache_read_tokens: 400000, output_tokens: 100000 })]);
	if (flat.permissionDecision !== 'deny' || !/\(\$3\.06 of \$1\.00\)/.test(String(flat.permissionDecisionReason))) faults.push(`flat row not billed: ${JSON.stringify(flat)}`);
	// A flat row under the ceiling still passes: 10k input = $0.03.
	if (run('flat-under', [planner({ input_tokens: 10000, cache_read_tokens: 0, output_tokens: 0 })]).permissionDecision !== 'allow') faults.push('flat row under $1.00 refused');
	// Negative flat counts are zero: 334k input = $1.00 with a negative output that must not lower it.
	const flatNeg = run('flat-neg', [planner({ input_tokens: 334000, output_tokens: -500000 })]);
	if (flatNeg.permissionDecision !== 'deny') faults.push(`negative flat output lowered the spend: ${JSON.stringify(flatNeg)}`);
	// Tool-use prompt tokens are input: 1,000 prompt + 500,000 tool-use = $1.503.
	const tool = run('tool-use', [planner({ usageMetadata: { promptTokenCount: 1000, toolUsePromptTokenCount: 500000, candidatesTokenCount: 0 } })]);
	if (tool.permissionDecision !== 'deny' || !/\(\$1\.50 of \$1\.00\)/.test(String(tool.permissionDecisionReason))) faults.push(`tool-use prompt tokens not billed: ${JSON.stringify(tool)}`);
	// explore and researcher keep $0.25 and 40 calls: one $0.30 row (20k output) is over, 40 tiny rows are at the cap.
	for (const role of ['explore', 'researcher']) {
		const dear = run(`${role}-dear`, [planner({ usageMetadata: { candidatesTokenCount: 20000 } })], role);
		if (dear.permissionDecision !== 'deny' || !/of \$0\.25\)/.test(String(dear.permissionDecisionReason))) faults.push(`${role} $0.30 not held at $0.25: ${JSON.stringify(dear)}`);
		const many = run(`${role}-many`, Array.from({ length: 40 }, () => planner({ usageMetadata: { promptTokenCount: 10 } })), role);
		if (many.permissionDecision !== 'deny' || !/40 of 40 calls/.test(String(many.permissionDecisionReason))) faults.push(`${role} 40 calls not held: ${JSON.stringify(many)}`);
		if (run(`${role}-ok`, [planner({ usageMetadata: { candidatesTokenCount: 10000 } })], role).permissionDecision !== 'allow') faults.push(`${role} $0.15 refused`);
	}
	// A builder still runs to 60 calls and $1.00 on Gemini: 59 tiny rows pass.
	if (run('builder-59', Array.from({ length: 59 }, () => planner({ usageMetadata: { promptTokenCount: 10 } }))).permissionDecision !== 'allow') faults.push('builder 59 Gemini calls refused');
	// A Gemini reviewer has no Claude subagent transcript: its own Gemini rows are metered ($13.50 here).
	const rev = run('reviewer', [planner({ usageMetadata: { promptTokenCount: 4000000, candidatesTokenCount: 100000 } })], 'reviewer');
	if (rev.permissionDecision !== 'deny' || !/Dollar ceiling reached/.test(String(rev.permissionDecisionReason))) faults.push(`Gemini reviewer unmetered: ${JSON.stringify(rev)}`);
	if (run('reviewer-ok', [planner({ usageMetadata: { promptTokenCount: 1000 } })], 'reviewer').permissionDecision !== 'allow') faults.push('Gemini reviewer under its ceiling refused');
	assert.deepEqual(faults, []);
});

// why: catches call-cap mispricing Gemini prompt, thinking, or mixed cached+prompt+output boundaries around the $1.00 ceiling (K532)
test('K532 call-cap crosses one dollar via prompt thinking and cached tokens preserving B5A reserve tests', () => {
	const dir = kitTemp.makeTemp('cap-k532-edges-');
	const checkRows = (name, rows) => {
		const tp = path.join(dir, `${name}.jsonl`);
		fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
		const r = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', transcript_path: tp, agent_id: `g-${name}`, agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
	};
	const row = (usageMetadata) => ({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', usageMetadata });
	assert.equal(checkRows('p-under', [row({ promptTokenCount: 333000 })]).permissionDecision, 'allow');
	assert.equal(checkRows('p-over', [row({ promptTokenCount: 334000 })]).permissionDecision, 'deny');
	assert.equal(checkRows('t-under', [row({ thoughtsTokenCount: 66000 })]).permissionDecision, 'allow');
	assert.equal(checkRows('t-over', [row({ thoughtsTokenCount: 66667 })]).permissionDecision, 'deny');
	assert.equal(checkRows('mixed-over', [row({ promptTokenCount: 500000, cachedContentTokenCount: 200000, candidatesTokenCount: 10000 })]).permissionDecision, 'deny');
	assert.equal(checkRows('mixed-under', [row({ promptTokenCount: 500000, cachedContentTokenCount: 400000, thoughtsTokenCount: 40000 })]).permissionDecision, 'allow');
	assert.equal(checkRows('c-under', [row({ candidatesTokenCount: 66000 })]).permissionDecision, 'allow');
	assert.equal(checkRows('c-over', [row({ candidatesTokenCount: 66667 })]).permissionDecision, 'deny');
});

// why: catches non-deterministic hold or dollar-ceiling answers across repeated runs of guard-outward and call-cap
test('repeat: guard-outward K531/K533 and call-cap K532 run twice return identical hold and dollar verdicts', () => {
	const guard = createRequire(import.meta.url)('../project/.claude/guard-outward.cjs');
	const ask = (command) => {
		const out = guard.check({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: path.resolve('.') });
		return out ? out.hookSpecificOutput : null;
	};
	for (const [cmd, want] of [
		['git rebase --exec="ssh user@host" HEAD~1', 'deny'],
		['docker run -v C:/work:/dst --userns=host alpine', 'deny'],
		['git bisect run ./test.sh', null],
	]) {
		const r1 = ask(cmd);
		const r2 = ask(cmd);
		assert.deepEqual(r1, r2, `guard-outward repeatability mismatch on ${cmd}`);
		assert.equal(r1 ? r1.permissionDecision : null, want, `expected ${want} on ${cmd}`);
	}
	const dir = kitTemp.makeTemp('cap-k532-repeat-');
	const runCap = (name, usageMetadata) => {
		const tp = path.join(dir, `${name}.jsonl`);
		fs.writeFileSync(tp, JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', usageMetadata }) + '\n');
		const call = () => {
			const r = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', transcript_path: tp, agent_id: `g-${name}`, agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
		};
		return [call(), call()];
	};
	const [d1, d2] = runCap('rep-deny', { promptTokenCount: 334000, cachedContentTokenCount: 0, candidatesTokenCount: 0 });
	assert.deepEqual(d1, d2);
	assert.equal(d1.permissionDecision, 'deny');
	const [a1, a2] = runCap('rep-allow', { promptTokenCount: 500000, cachedContentTokenCount: 400000, candidatesTokenCount: 0 });
	assert.deepEqual(a1, a2);
	assert.equal(a1.permissionDecision, 'allow');
});

// ---- Intake 113 C5 (Arm A): role limits for every subagent role, a default for the unlisted ones, and the spend flush ----

// why: guards rule:swarm-contract (a writer, an orchestrator, a test-reviewer and a drafter each stop at their own call and dollar ceiling in at most 128 ASCII bytes; a role no table lists gets the default 120 calls and $6, and a role named like an Object.prototype key is unlisted, never unlimited)
test('C5 role limits: writer 120/$2.50, orchestrator 150/$8, test-reviewer 60/$3, drafter 60/$1, and a default of 120 calls and $6 for the rest', () => {
	const CAP_HOOK = 'user/kit-hooks/call-cap.cjs';
	// A subagent transcript of n calls, each with the given usage (sonnet-5-5: 30,000 output tokens is $0.30), under a lead transcript path.
	const subTranscript = (n, per = { output_tokens: 10 }, id = 's1') => {
		const dir = kitTemp.makeTemp('cap-role-');
		const session = path.join(dir, 'session-1');
		fs.mkdirSync(path.join(session, 'subagents'), { recursive: true });
		const lines = [{ message: { role: 'user', content: 'brief' } }];
		for (let i = 0; i < n; i++) lines.push({ message: { role: 'assistant', id: `m${i}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...per } } });
		fs.writeFileSync(path.join(session, 'subagents', `agent-${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
		return `${session}.jsonl`;
	};
	const answer = (type, n, per, id = 's1') => {
		const r = runHook(CAP_HOOK, { hook_event_name: 'PreToolUse', transcript_path: subTranscript(n, per, id), agent_id: id, agent_type: type, tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
	};
	const dear = { output_tokens: 30000 };
	for (const [role, limit] of [['writer', 120], ['orchestrator', 150], ['test-reviewer', 60], ['drafter', 60]]) {
		const under = answer(role, limit - 1);
		assert.equal(under.permissionDecision, 'allow', `${role} at ${limit - 1} calls: ${under.permissionDecisionReason}`);
		const at = answer(role, limit);
		assert.equal(at.permissionDecision, 'deny', `${role} at ${limit} calls`);
		assert.match(at.permissionDecisionReason, new RegExp(`^Role call ceiling reached for ${role} \\(${limit} of ${limit} calls\\)`));
		assert.match(at.permissionDecisionReason, /^[\x20-\x7e]+$/, 'the refusal is ASCII');
		assert.ok(Buffer.byteLength(at.permissionDecisionReason) <= 128, `${role}: ${Buffer.byteLength(at.permissionDecisionReason)} bytes`);
	}
	for (const [role, over, under] of [['writer', 9, 8], ['orchestrator', 27, 26], ['test-reviewer', 11, 9], ['drafter', 4, 3], ['general-purpose', 21, 19]]) {
		const ok = answer(role, under, dear);
		assert.equal(ok.permissionDecision, 'allow', `${role} with ${under} dear calls: ${ok.permissionDecisionReason}`);
		const held = answer(role, over, dear);
		assert.equal(held.permissionDecision, 'deny', `${role} with ${over} dear calls`);
		assert.match(held.permissionDecisionReason, new RegExp(`^Role dollar ceiling reached for ${role} `));
		assert.match(held.permissionDecisionReason, /^[\x20-\x7e]+$/);
		assert.ok(Buffer.byteLength(held.permissionDecisionReason) <= 128, `${role}: ${Buffer.byteLength(held.permissionDecisionReason)} bytes`);
	}
	assert.equal(answer('test-reviewer', 45, { output_tokens: 3500 }).permissionDecision, 'allow', 'a 45-call test-reviewer at about $1.58 is no false positive');
	for (const role of ['general-purpose', 'constructor', '__proto__', 'toString', 'hasOwnProperty']) {
		assert.equal(answer(role, 119).permissionDecision, 'allow', `${role} at 119 calls`);
		const at = answer(role, 120);
		assert.equal(at.permissionDecision, 'deny', `${role} at 120 calls is held by the default`);
		assert.match(at.permissionDecisionReason, /\(120 of 120 calls\)/);
	}
	const long = answer('x'.repeat(90), 120);
	assert.equal(long.permissionDecision, 'deny');
	assert.match(long.permissionDecisionReason, /^[\x20-\x7e]+$/);
	assert.ok(Buffer.byteLength(long.permissionDecisionReason) <= 128, `a long role name: ${Buffer.byteLength(long.permissionDecisionReason)} bytes`);
	// The lead is no subagent: no agent_id, no role limit, whatever agent_type says (the --agent session).
	const lead = runHook(CAP_HOOK, { hook_event_name: 'PreToolUse', transcript_path: subTranscript(500), agent_type: 'drafter', tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
	assert.equal(lead.status, 0, lead.stderr);
	assert.equal(lead.stdout, '', 'a lead call with a role name is allowed with 0 bytes');
});

// why: guards rule:swarm-contract (a Gemini subagent of an unlisted role is held at 60 calls, the Gemini default, where the Claude default is 120)
test('C5 a Gemini subagent of an unlisted role is held at the Gemini default of 60 calls', () => {
	const rows = (n) => `${Array.from({ length: n }, () => JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', usageMetadata: { promptTokenCount: 10 } })).join('\n')}\n`;
	const answer = (n) => {
		const tp = path.join(kitTemp.makeTemp('cap-gem-'), 'planner.jsonl');
		fs.writeFileSync(tp, rows(n));
		const r = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', transcript_path: tp, agent_id: 'g1', agent_type: 'general-purpose', tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
	};
	assert.equal(answer(59).permissionDecision, 'allow');
	const held = answer(60);
	assert.equal(held.permissionDecision, 'deny');
	assert.match(held.permissionDecisionReason, /\(60 of 60 calls\)/);
});

// why: guards rule:swarm-contract (isSubagentInput is the agent_id test alone, so a --agent lead keeps its context watch; flushSpend books a subagent's own transcript under a tx hash key and never opens the Claude lead's transcript_path; a Gemini JSONL is booked by its path, a small tail waits for the throttle unless flushed, and a flush with no cwd books nothing)
test('C5 isSubagentInput and flushSpend: the agent_id test, the tx key, no lead transcript, the $0.05 throttle and the cwd rule', async () => {
	const { createHash } = await import('node:crypto');
	const txKeyOf = (file) => `tx:${createHash('sha256').update(file).digest('hex').slice(0, 24)}`;
	const cap = createRequire(import.meta.url)(path.resolve('user/kit-hooks/call-cap.cjs'));
	assert.equal(typeof cap.isSubagentInput, 'function', 'call-cap.cjs exports isSubagentInput');
	assert.equal(cap.isSubagentInput({ agent_id: 'a1' }), true);
	assert.equal(cap.isSubagentInput({ agentId: 'a1' }), true);
	assert.equal(cap.isSubagentInput({ agent_type: 'builder' }), false, 'a --agent lead is no subagent');
	assert.equal(cap.isSubagentInput({ agent_id: '', agent_type: 'builder' }), false);
	assert.equal(cap.isSubagentInput({}), false);
	assert.equal(cap.isSubagentInput(null), false);
	assert.equal(typeof cap.flushSpend, 'function', 'call-cap.cjs exports flushSpend');
	const repo = gitTree();
	const session = path.join(kitTemp.makeTemp('cap-flush-'), 'session-1');
	fs.mkdirSync(path.join(session, 'subagents'), { recursive: true });
	const file = path.join(session, 'subagents', 'agent-f1.jsonl');
	const rows = [{ message: { role: 'user', content: 'brief' } }];
	// Sonnet-5-5: 30,000 output tokens is $0.30 a call, so five calls are $1.50.
	for (let i = 0; i < 5; i++) rows.push({ message: { role: 'assistant', id: `m${i}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 30000 } } });
	fs.writeFileSync(file, `${rows.map((l) => JSON.stringify(l)).join('\n')}\n`);
	// The lead's own transcript holds $50 a row: a flush that read it would show.
	const tp = `${session}.jsonl`;
	fs.writeFileSync(tp, `${JSON.stringify({ message: { role: 'assistant', id: 'lead1', model: 'claude-sonnet-5-5', usage: { output_tokens: 5000000 } } })}\n`);
	const stateFile = path.join(repo, '.git', 'kit-spend-state.json');
	const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
	const lead = cap.flushSpend({ cwd: repo, session_id: 'sess', transcript_path: tp }, { flush: true });
	assert.equal(lead.skipped, 'lead', 'a call with no agent_id is the lead and books nothing');
	assert.equal(fs.existsSync(stateFile), false);
	const r = cap.flushSpend({ cwd: repo, session_id: 'sess', agent_id: 'f1', agent_type: 'writer', transcript_path: tp }, { flush: true });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual(Object.keys(state().agentUsd), [txKeyOf(file)]);
	assert.ok(Math.abs(state().usdRun - 1.5) < 1e-6, `the subagent's $1.50 and not the lead's $50: ${state().usdRun}`);
	// A subagent whose own file is missing falls back to nothing: never to the lead's transcript.
	const none = cap.flushSpend({ cwd: repo, session_id: 'sess', agent_id: 'gone', agent_type: 'writer', transcript_path: tp }, { flush: true });
	assert.equal(none.skipped, 'no-transcript');
	assert.ok(Math.abs(state().usdRun - 1.5) < 1e-6, 'still $1.50');
	// A Gemini planner JSONL is keyed by its own path.
	const gemRepo = gitTree();
	const gem = path.join(kitTemp.makeTemp('cap-gem-flush-'), 'planner.jsonl');
	fs.writeFileSync(gem, `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 10 } })}\n`);
	const input = { cwd: gemRepo, session_id: 'sess', agent_id: 'g1', agent_type: 'writer', transcript_path: gem };
	const small = cap.flushSpend(input, {});
	assert.equal(small.skipped, 'throttled', JSON.stringify(small));
	const flushed = cap.flushSpend(input, { flush: true });
	assert.equal(flushed.ok, true, JSON.stringify(flushed));
	const s = JSON.parse(fs.readFileSync(path.join(gemRepo, '.git', 'kit-spend-state.json'), 'utf8'));
	assert.deepEqual(Object.keys(s.agentUsd), [txKeyOf(gem)]);
	assert.ok(s.usdRun > 0, 'the tail is booked');
	const noCwd = cap.flushSpend({ session_id: 'sess', agent_id: 'g1', agent_type: 'writer', transcript_path: gem }, { flush: true });
	assert.equal(noCwd.skipped, 'no-cwd', 'a flush with no cwd never guesses a git folder');
});

// why: guards rule:code-standards - call-cap.cjs no longer holds the dead leadTokensIn
test('C5 call-cap.cjs no longer holds the dead leadTokensIn', () => {
	const text = fs.readFileSync('user/kit-hooks/call-cap.cjs', 'utf8');
	assert.doesNotMatch(text, /leadTokensIn/);
	assert.match(text, /function leadScan\(/, 'leadScan, the live reader, stays');
});

// why: guards rule:security-standards (flushSpend never reads a Claude lead UUID transcript_path even if its prose mentions PLANNER_RESPONSE)
test('C5 flushSpend skips Claude lead UUID transcript_path when subagent file is absent', () => {
	const cap = createRequire(import.meta.url)('../user/kit-hooks/call-cap.cjs');
	assert.equal(typeof cap.flushSpend, 'function', 'flushSpend exported');
	const dir = kitTemp.makeTemp('cap-no-lead-read-');
	const leadTx = path.join(dir, '12345678-1234-1234-1234-123456789abc.jsonl');
	fs.writeFileSync(leadTx, `${JSON.stringify({ type: 'user', message: { content: 'mentioning PLANNER_RESPONSE in prose' } })}\n`);
	const res = cap.flushSpend({ cwd: process.cwd(), session_id: '12345678-1234-1234-1234-123456789abc', agent_id: 'sub99', agent_type: 'writer', transcript_path: leadTx }, { flush: true });
	assert.equal(res.skipped, 'no-transcript', JSON.stringify(res));
});

// why: catches an adapter child that names itself by agentId alone being metered against agent-undefined.jsonl (so its cap never stops it) and a crash on its call failing open as if it were the lead (sweep R2-F4)
test('R2-F4 call-cap reads agentId like agent_id: the reviewer meter finds its own transcript, and a crash on its call is held, not let through', () => {
	const dir = kitTemp.makeTemp('cap-agentid-');
	const session = path.join(dir, 'session-1');
	fs.mkdirSync(path.join(session, 'subagents'), { recursive: true });
	const lines = [{ message: { role: 'user', content: brief('Dollar ceiling: $0.60') } }];
	[...CHEAP, DEAR].forEach((output, i) => lines.push({ message: { role: 'assistant', id: `m${i}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: output } } }));
	fs.writeFileSync(path.join(session, 'subagents', 'agent-r7.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
	const ask = (ids) => {
		const r = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', transcript_path: `${session}.jsonl`, ...ids, agent_type: 'reviewer', tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: 'allow' };
	};
	const control = ask({ agent_id: 'r7' });
	assert.equal(control.permissionDecision, 'deny', 'control: agent_id finds the transcript and the ceiling holds');
	const byAgentId = ask({ agentId: 'r7' });
	assert.equal(byAgentId.permissionDecision, 'deny', `agentId alone decided ${byAgentId.permissionDecision}: ${byAgentId.permissionDecisionReason}`);
	assert.equal(byAgentId.permissionDecisionReason, control.permissionDecisionReason, 'the same words for either field');
	// A crash inside check on an agentId caller answers by the hook's tier (a deny), never the lead's fail-open null.
	const cap = createRequire(import.meta.url)('../user/kit-hooks/call-cap.cjs');
	const repo = gitTree();
	const boom = { hook_event_name: 'PreToolUse', cwd: repo, agentId: 'r8', agent_type: 'builder', tool_name: 'Read' };
	Object.defineProperty(boom, 'tool_input', { get() { throw new Error('boom from tool_input'); } });
	const out = cap.check(boom);
	assert.ok(out && out.hookSpecificOutput, `an agentId crash answered ${JSON.stringify(out)}`);
	assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
	const lead = { hook_event_name: 'PreToolUse', cwd: repo, tool_name: 'Read' };
	Object.defineProperty(lead, 'tool_input', { get() { throw new Error('boom from tool_input'); } });
	assert.equal(cap.check(lead), null, 'control: the lead crash still passes');
});

// why: catches a Gemini planner transcript whose first row is longer than the old 512-byte sniff (a long system row) going unbooked, so a child's spend never reaches the run total (sweep R2-F5)
test('R2-F5 flushSpend finds a PLANNER_RESPONSE row past a long first line, and still never reads a Claude lead UUID transcript', () => {
	const cap = createRequire(import.meta.url)('../user/kit-hooks/call-cap.cjs');
	assert.equal(typeof cap.flushSpend, 'function', 'flushSpend exported');
	const repo = gitTree();
	const gem = path.join(kitTemp.makeTemp('cap-gem-long-'), 'planner.jsonl');
	const first = JSON.stringify({ type: 'SYSTEM', text: 'x'.repeat(4000) });
	const row = JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 10 } });
	fs.writeFileSync(gem, `${first}\n${row}\n`);
	const booked = cap.flushSpend({ cwd: repo, session_id: 'sess', agentId: 'g9', agent_type: 'writer', transcript_path: gem }, { flush: true });
	assert.equal(booked.ok, true, JSON.stringify(booked));
	// Control: the same long row on a Claude lead UUID file is still never read.
	const lead = path.join(kitTemp.makeTemp('cap-gem-lead-'), '12345678-1234-1234-1234-123456789abc.jsonl');
	fs.writeFileSync(lead, `${first}\n${row}\n`);
	const skipped = cap.flushSpend({ cwd: repo, session_id: 'sess', agent_id: 'sub9', agent_type: 'writer', transcript_path: lead }, { flush: true });
	assert.equal(skipped.skipped, 'no-transcript', JSON.stringify(skipped));
	// Control: a planner row named only deep in the file (past the sniffed lines) is not hunted for.
	const deep = path.join(kitTemp.makeTemp('cap-gem-deep-'), 'planner.jsonl');
	fs.writeFileSync(deep, `${Array.from({ length: 20 }, () => JSON.stringify({ type: 'NOTE' })).join('\n')}\n${row}\n`);
	assert.equal(cap.flushSpend({ cwd: repo, session_id: 'sess', agentId: 'g10', agent_type: 'writer', transcript_path: deep }, { flush: true }).skipped, 'no-transcript');
});

// why: catches clean calls emitting non-zero stdout bytes, missing context-rot warn at >=100K tokens, or ignoring mask52-rollback.json (#52)
test('call-cap context-rot and observation-masking meter keeps 0 B allow on clean calls, warns at >=100K tokens, and honors mask52-rollback.json', () => {
	const cap = createRequire(import.meta.url)('../user/kit-hooks/call-cap.cjs');
	assert.equal(typeof cap.contextRotMeter, 'function', 'call-cap exports contextRotMeter');

	const repo = gitTree();
	const dir = kitTemp.makeTemp('cap-rot52-');
	const makeLeadTx = (name, tokens) => {
		const p = path.join(dir, name);
		const row = { message: { role: 'assistant', id: 'm1', model: 'claude-sonnet-5-5', usage: { input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 } } };
		fs.writeFileSync(p, `${JSON.stringify(row)}\n`);
		return p;
	};

	// Clean call below 100K tokens: strictly 0 B allow stdout.
	const cleanTx = makeLeadTx('clean.jsonl', 45000);
	const cleanRes = runHook('user/kit-hooks/call-cap.cjs', {
		hook_event_name: 'PreToolUse',
		cwd: repo,
		session_id: 'rot-clean-1',
		transcript_path: cleanTx,
		tool_name: 'Read',
		tool_input: { file_path: 'a.txt', limit: 20 },
	});
	assert.equal(cleanRes.status, 0, cleanRes.stderr);
	assert.equal(cleanRes.stdout, '', 'clean allow must emit 0 bytes on stdout');

	// Context at 105K tokens (>= 100K warn threshold, below 350K lead state cap): emits warn additionalContext without denying.
	const warnTx = makeLeadTx('warn.jsonl', 105000);
	const warnRes = runHook('user/kit-hooks/call-cap.cjs', {
		hook_event_name: 'PreToolUse',
		cwd: repo,
		session_id: 'rot-warn-1',
		transcript_path: warnTx,
		tool_name: 'Read',
		tool_input: { file_path: 'a.txt', limit: 20 },
	});
	assert.equal(warnRes.status, 0, warnRes.stderr);
	assert.ok(warnRes.stdout.length > 0, 'context-rot warn at 105K must emit hookSpecificOutput');
	const warnOut = JSON.parse(warnRes.stdout).hookSpecificOutput;
	assert.notEqual(warnOut.permissionDecision, 'deny', 'context-rot warn must not deny');
	assert.match(String(warnOut.additionalContext || ''), /105,000|105000|context|rot|mask/i);
	assert.ok(Buffer.byteLength(String(warnOut.additionalContext || ''), 'utf8') <= 128, 'warn context stays <= 128 B');

	// Rollback latch <git-common>/mask52-rollback.json disables context-rot warning (back to 0 B allow).
	fs.writeFileSync(path.join(repo, '.git', 'mask52-rollback.json'), JSON.stringify({ active: true, reason: 'rollback test' }) + '\n');
	const latchedRes = runHook('user/kit-hooks/call-cap.cjs', {
		hook_event_name: 'PreToolUse',
		cwd: repo,
		session_id: 'rot-warn-2',
		transcript_path: warnTx,
		tool_name: 'Read',
		tool_input: { file_path: 'a.txt', limit: 20 },
	});
	assert.equal(latchedRes.status, 0, latchedRes.stderr);
	assert.equal(latchedRes.stdout, '', 'latched mask52-rollback.json must return 0 B allow');
});

// why: catches call-cap missing nested Try-1/Try-2 budgets, Checker 60K cap, live drift-tripwire caller, Phase-1 silent observe / Phase-2 1-shot 85% warn + rollback latch, or opt-in lead 250K advisory
test('call-cap adopts lock-core nested budgets, Checker 60K cap, live drift-tripwire caller, 2-phase 85% role signal, and opt-in lead 250K advisory', async () => {
	const cap = createRequire(import.meta.url)('../user/kit-hooks/call-cap.cjs');
	assert.equal(typeof cap.budgetsFor, 'function', 'call-cap.cjs must export budgetsFor');
	assert.equal(typeof cap.hasInversion, 'function', 'call-cap.cjs must export hasInversion');
	assert.equal(typeof cap.readHarnessSignalsRollback, 'function', 'call-cap.cjs must export readHarnessSignalsRollback');
	assert.equal(typeof cap.evaluateDriftTripwire, 'function', 'call-cap.cjs must export evaluateDriftTripwire');

	// 1. Nested hook budgets: default 8500ms, Try-1 < 5500, Try-2 < 3000, clamp <5.5s, 0 inversion.
	const b10 = cap.budgetsFor(10000);
	assert.equal(cap.hasInversion(b10), false, `default budget must have no inversion: ${JSON.stringify(b10)}`);
	assert.equal(b10.totalMs, 8500);
	assert.ok(b10.try1.innerMs < b10.try1.outerMs && b10.try2.innerMs < b10.try2.outerMs);
	const b4 = cap.budgetsFor(4000);
	assert.equal(cap.hasInversion(b4), false, `host < 5.5s clamp must have no inversion: ${JSON.stringify(b4)}`);
	assert.ok(b4.hostMarginMs > 0 && b4.totalMs < 4000);

	// 2. Checker 60K cap denies mutating call at 60,000 tokens (while builder at 60,000 is allowed under 110K).
	const repo = gitTree();
	const dir = kitTemp.makeTemp('cap-u3-');
	const sess = path.join(dir, 'sess');
	fs.mkdirSync(path.join(sess, 'subagents'), { recursive: true });
	const mkSub = (id, count, tok) => {
		const rows = [{ message: { role: 'user', content: 'Do the unit.' } }];
		for (let i = 0; i < count; i += 1) {
			rows.push({ message: { role: 'assistant', id: `m-${id}-${i}`, model: 'claude-haiku-5-5', usage: { input_tokens: 0, cache_read_input_tokens: tok, cache_creation_input_tokens: 0, output_tokens: 10 }, content: [{ type: 'text', text: 'ok' }] } });
		}
		fs.writeFileSync(path.join(sess, 'subagents', `agent-${id}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
	};
	mkSub('chk60', 1, 60000);
	const chkOut = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, transcript_path: `${sess}.jsonl`, agent_id: 'chk60', agent_type: 'checker', tool_name: 'Write', tool_input: { file_path: 'a.txt', content: 'x' } });
	assert.equal(chkOut.status, 0, chkOut.stderr);
	assert.equal(JSON.parse(chkOut.stdout).hookSpecificOutput.permissionDecision, 'deny', 'checker at 60K must deny mutating tools');

	// 3. Silent observe mode emits 0 B at >=85% role cap (keeping clean allow output empty).
	mkSub('b105', 105, 5000); // 105 / 120 = 87.5% >= 85%
	const p1 = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, session_id: 's-p1', transcript_path: `${sess}.jsonl`, agent_id: 'b105', agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'a.txt' } });
	assert.equal(p1.status, 0, p1.stderr);
	assert.equal(p1.stdout, '', 'silent observe mode must emit 0 B stdout at >=85% role cap');

	// Opt-in advisory mode emits stateful 1-shot additionalContext once, then 0 B on repeat; merges knee warn when both fire.
	const sigDir = kitTemp.makeTemp('cap-sig-p2-');
	const p2First = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, session_id: 's-p2', transcript_path: `${sess}.jsonl`, agent_id: 'b105', agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'a.txt' }, _signalStateDir: sigDir }, { KIT_HARNESS_SIGNALS_PHASE: '2' });
	assert.equal(p2First.status, 0, p2First.stderr);
	const p2Obj = JSON.parse(p2First.stdout).hookSpecificOutput;
	assert.equal(p2Obj.permissionDecision, undefined, 'advisory mode must not emit permissionDecision allow');
	assert.match(String(p2Obj.additionalContext || ''), /85%|87%|calls|budget/i);

	const p2Second = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, session_id: 's-p2', transcript_path: `${sess}.jsonl`, agent_id: 'b105', agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'a.txt' }, _signalStateDir: sigDir }, { KIT_HARNESS_SIGNALS_PHASE: '2' });
	assert.equal(p2Second.stdout, '', '1-shot dedup must suppress repeat warn');

	// Merge knee warn and 85% role warn into one additionalContext.
	mkSub('b105k', 105, 96000); // both >=85% calls AND >=85% of 110K context
	const merged = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, session_id: 's-merge', transcript_path: `${sess}.jsonl`, agent_id: 'b105k', agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'a.txt' }, _signalStateDir: sigDir }, { KIT_HARNESS_SIGNALS_PHASE: '2' });
	const mergedCtx = JSON.parse(merged.stdout).hookSpecificOutput.additionalContext;
	assert.match(mergedCtx, /Context at/i, 'merged warn must include knee warn');
	assert.match(mergedCtx, /calls|role/i, 'merged warn must include role warn');

	// harness-signals-rollback.json disables opt-in advisory warn.
	fs.writeFileSync(path.join(repo, '.git', 'harness-signals-rollback.json'), JSON.stringify({ active: true, reason: 'halt', at: new Date().toISOString() }) + '\n');
	assert.equal(cap.readHarnessSignalsRollback(path.join(repo, '.git')).active, true);
	const rbOut = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, session_id: 's-rb', transcript_path: `${sess}.jsonl`, agent_id: 'b105', agent_type: 'builder', tool_name: 'Read', tool_input: { file_path: 'a.txt' }, _signalStateDir: sigDir }, { KIT_HARNESS_SIGNALS_PHASE: '2' });
	assert.equal(rbOut.stdout, '', 'active harness-signals-rollback.json must disable advisory mode');
	fs.rmSync(path.join(repo, '.git', 'harness-signals-rollback.json'), { force: true });

	// 4. Live caller wiring: call-cap -> drift-tripwire.mjs in observe mode records stale SHA without hard-blocking.
	const driftMod = await import('../user/kit-tools/drift-tripwire.mjs');
	fs.writeFileSync(path.join(repo, 'pinned.txt'), 'original\n');
	const table = driftMod.buildInvariantTable(repo, ['pinned.txt']);
	driftMod.writeInvariantTable(path.join(repo, '.git', 'INVARIANT_TABLE.json'), table);
	fs.writeFileSync(path.join(repo, 'pinned.txt'), 'mutated\n');
	const obs = cap.evaluateDriftTripwire({ cwd: repo, agent_id: 'b1', tool_name: 'Read', tool_input: { file_path: 'pinned.txt' } }, { commonDir: path.join(repo, '.git'), rootDir: repo, mode: 'observe' });
	assert.equal(obs.allow, true, 'observe mode during soak must not hard-block');
	assert.equal(obs.staleSha, true, 'drift-tripwire must detect stale SHA via live caller');

	// 5. Opt-in Lead 250K advisory with flat Gemini PLANNER_RESPONSE (never hard-blocks).
	const leadTx = path.join(dir, 'lead-flat-gem.jsonl');
	fs.writeFileSync(leadTx, `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', input_tokens: 190000, cache_read_tokens: 70000, output_tokens: 500 })}\n`);
	const leadAdv = runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, session_id: 'lead-m8', transcript_path: leadTx, tool_name: 'Read', tool_input: { file_path: 'pinned.txt' }, lead_handoff: true });
	assert.equal(leadAdv.status, 0, leadAdv.stderr);
	const leadJson = JSON.parse(leadAdv.stdout).hookSpecificOutput;
	assert.equal(leadJson.permissionDecision, undefined, 'lead handoff advisory must never hard-block');
	assert.match(String(leadJson.additionalContext || ''), /260,500|250,000|handoff/i);
	assert.equal(fs.existsSync(path.join(repo, '.kit', 'lead-handoff-state.json')), true, 'lead handoff must write .kit/lead-handoff-state.json');
});

// why: catches evaluateDriftTripwire reading files from the main checkout (dirname of the common dir) instead of the linked worktree, and a Try-1 inner budget out of step with kit-start.cjs
test('call-cap drift tripwire reads the linked worktree, and Try-1 inner budget is 3000 ms', async () => {
	const cap = createRequire(import.meta.url)('../user/kit-hooks/call-cap.cjs');
	assert.equal(typeof cap.budgetsFor, 'function', 'call-cap exports budgetsFor');
	assert.equal(cap.budgetsFor(10000).try1.innerMs, 3000, 'Try-1 inner budget must match kit-start.cjs (5500/3000)');
	assert.equal(cap.hasInversion(cap.budgetsFor(6000)), false);

	const repo = kitTemp.makeTemp('cap-drift-wt-');
	const g = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
	assert.equal(g(repo, 'init', '-q', '-b', 'main').status, 0);
	fs.writeFileSync(path.join(repo, 'pinned.txt'), 'original\n');
	assert.equal(g(repo, 'add', '.').status, 0);
	assert.equal(g(repo, 'commit', '-q', '-m', 'chore: init').status, 0);
	const wt = path.join(kitTemp.makeTemp('cap-drift-wt2-'), 'wt');
	const added = g(repo, 'worktree', 'add', '-q', wt);
	assert.equal(added.status, 0, added.stderr);
	const common = g(wt, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();

	const driftMod = await import('../user/kit-tools/drift-tripwire.mjs');
	driftMod.writeInvariantTable(path.join(common, 'INVARIANT_TABLE.json'), driftMod.buildInvariantTable(wt, ['pinned.txt']));
	// Only the worktree copy drifts; the main checkout keeps the pinned bytes.
	fs.writeFileSync(path.join(wt, 'pinned.txt'), 'mutated in worktree\n');
	const sub = path.join(wt, 'sub');
	fs.mkdirSync(sub);
	const obs = cap.evaluateDriftTripwire({ cwd: sub, agent_id: 'b1', tool_name: 'Read', tool_input: { file_path: 'pinned.txt' } }, { mode: 'observe' });
	assert.equal(obs.allow, true, 'observe mode must not hard-block');
	assert.equal(obs.staleSha, true, `drift must be read from the worktree top, not the main checkout: ${JSON.stringify(obs)}`);
});
