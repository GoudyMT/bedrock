// Aligned-2R, the sweep's last round: the pool the sweep draws reviewers from spreads across model families, the sweep
// guard reads the text of every shape a tool payload comes in, the debugging skill makes its "no cause" verdict earn
// itself, and the outward guards give the same verdict twice. Each new export is read in a child process that prints
// one marked JSON line, so a missing export is an assertion and never a crashed load. Model ids are read from the model
// table at run time and families are told apart by position, so no test text names a vendor.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { MODEL_CATALOG } from '../user/kit-tools/model-table.mjs';
import { APPROVE, FIX_EXIT, approveRun, featureContract, gitTree, require } from './kit-helpers.mjs';

kitTemp.sessionRoot();
const MARK = '@@RESULT@@';
const pickable = Object.values(MODEL_CATALOG).filter((m) => m.autoAssign && !m.advisoryOnly);
const FAMILIES = [...new Set(pickable.map((m) => m.family))].sort();
const idsOf = (family) => pickable.filter((m) => m.family === family).map((m) => m.id);
const [FIRST, SECOND] = FAMILIES;
const caps = (...families) => ({ providers: families.map((f) => ({ models: idsOf(f) })) });

// Runs approve.mjs's exports on the given capabilities in a child process: resolvePool twice on equal input, the family
// of each id, FIX_EXIT, and the taxonomy check on a findings list under and over 40960 bytes.
function viaApprove(scenarios) {
	const CHILD = `
const m = await import(process.env.APPROVE_URL);
const input = JSON.parse(process.env.SCENARIOS);
const out = { types: { resolvePool: typeof m.resolvePool, modelFamilyOf: typeof m.modelFamilyOf, validateSweepTaxonomy: typeof m.validateSweepTaxonomy }, FIX_EXIT: m.FIX_EXIT };
if (typeof m.resolvePool === 'function') {
	out.pools = Object.fromEntries(Object.entries(input.caps).map(([k, c]) => [k, [m.resolvePool(c), m.resolvePool(structuredClone(c))]]));
}
if (typeof m.modelFamilyOf === 'function') out.families = input.ids.map((id) => m.modelFamilyOf(id));
if (typeof m.validateSweepTaxonomy === 'function') {
	const finding = (i, pad) => ({ id: 'F' + i, severity: 'high', class: 'Important', status: 'fixed', claim: 'x'.repeat(pad) });
	const small = Array.from({ length: 2 }, (_, i) => finding(i, 100));
	const big = Array.from({ length: 30 }, (_, i) => finding(i, 2000));
	out.small = m.validateSweepTaxonomy({ round: 1, findings: small });
	out.big = m.validateSweepTaxonomy({ round: 1, findings: big });
	out.bigBytes = Buffer.byteLength(JSON.stringify(big));
}
process.stdout.write('\\n${MARK}' + JSON.stringify(out) + '\\n');
`;
	const dir = kitTemp.makeTemp('aligned-');
	const script = path.join(dir, 'child.mjs');
	fs.writeFileSync(script, CHILD);
	const ran = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, APPROVE_URL: pathToFileURL(APPROVE).href, SCENARIOS: JSON.stringify(scenarios) } });
	const line = ran.stdout.split('\n').find((l) => l.startsWith(MARK));
	assert.ok(line, `the child printed no result line: ${ran.stderr.slice(0, 300)}`);
	return JSON.parse(line.slice(MARK.length));
}

// why: catches an approve.mjs that does not export the pool resolver, spreads reviewers over one family when two are live, hides a single-family pool, or loses the one-sweep refusal and the exit 3 on an oversized findings list
test('NEW-1 NEW-15 approve resolvePool enforces cross-family spread and one-sweep rule without resweepOf', () => {
	assert.ok(FAMILIES.length >= 2, 'the model table names at least two families to spread over');
	const ids = [...idsOf(FIRST), ...idsOf(SECOND), `host/${idsOf(FIRST)[0]}`, 'mystery-model-9'];
	const got = viaApprove({ caps: { two: caps(FIRST, SECOND), one: caps(FIRST) }, ids });
	assert.deepEqual([got.types.resolvePool, got.types.modelFamilyOf], ['function', 'function'], 'approve.mjs exports resolvePool and modelFamilyOf');
	assert.equal(got.FIX_EXIT, 3);
	assert.equal(FIX_EXIT, 3);
	// modelFamilyOf: a hosted copy is the family of the model it serves, an unknown id is in none.
	assert.deepEqual(got.families, [...idsOf(FIRST).map(() => FIRST), ...idsOf(SECOND).map(() => SECOND), FIRST, null]);
	// Two live families: both are active, cross-family review is available, there is no single-family notice, and the
	// senior tier holds a model of each family, so a spread of roles has a distinct family to take for each seat.
	const [two] = got.pools.two;
	assert.deepEqual(two.activeFamilies, [FIRST, SECOND].sort());
	assert.equal(two.crossFamilyAvailable, true);
	assert.equal(two.singleFamilyNotice, null);
	assert.deepEqual([...new Set(two.byTier['tier-3'].map((id) => got.families[ids.indexOf(id)]))].sort(), [FIRST, SECOND].sort(), 'the senior tier spans both families');
	// One live family: the notice says so, and there is nothing to spread over.
	const [one] = got.pools.one;
	assert.deepEqual(one.activeFamilies, [FIRST]);
	assert.equal(one.crossFamilyAvailable, false);
	assert.match(one.singleFamilyNotice, new RegExp(`^Single active model family \\(${FIRST}\\)`));
	// An oversized findings list is sent back to fix (exit 3) with the size named; a small clean one is not.
	assert.equal(got.types.validateSweepTaxonomy, 'function');
	assert.ok(got.bigBytes > 40960, 'the oversized list is over 40960 bytes');
	assert.equal(got.small.exit, 0, JSON.stringify(got.small));
	assert.equal(got.big.exit, FIX_EXIT, JSON.stringify(got.big).slice(0, 300));
	assert.match(got.big.faults.join('\n'), /40960/, 'the fault names the size limit');
	// One sweep per branch: a contract that names a re-sweep is refused flat, with no override.
	const r = approveRun({ ...featureContract(), resweepOf: 'sweeps/contract.json' });
	assert.equal(r.status, 1, r.stdout);
	assert.match(r.stdout, /REFUSED - one sweep per branch[\s\S]*there is no re-sweep/);
});

// why: catches a sweep guard that cannot read the text of a nested or structured tool payload, or a debugging skill that lets a no cause verdict stand with no same turn refutation
test('K433 sweep-guard extractSweepText and debugging Weekly 5 refutation checks catch misses', () => {
	const guard = require(path.resolve('user/kit-hooks/sweep-guard.cjs'));
	assert.equal(typeof guard.check, 'function', 'the guard\'s own check is still exported');
	assert.equal(typeof guard.extractSweepText, 'function', 'sweep-guard.cjs exports extractSweepText');
	const extract = guard.extractSweepText;
	assert.equal(extract('plain finding text'), 'plain finding text');
	assert.match(extract({ message: 'verdict: no findings' }), /verdict: no findings/);
	assert.match(extract({ content: [{ type: 'text', text: 'first finding' }, { type: 'text', text: 'second finding' }] }), /first finding[\s\S]*second finding/, 'a list of text blocks is read whole, in order');
	assert.match(extract({ result: { items: [{ text: 'deep verdict' }, ['text held in a list in a list']] } }), /deep verdict[\s\S]*text held in a list in a list/, 'nested objects and lists are read');
	assert.match(extract({ tool_response: { content: 'a string content' } }), /a string content/);
	for (const none of [null, undefined, 42, true, {}, []]) assert.equal(extract(none), '', `${JSON.stringify(none)} holds no text`);
	const loop = { text: 'before the loop' };
	loop.self = loop;
	assert.match(extract(loop), /before the loop/, 'a payload that holds itself is read once and ends');
	// Parity between the tiers: the text of a crashed reviewer's report reads the same as one that finished.
	const blocks = [{ type: 'text', text: 'Sweep: 0123456789abcdef role 2' }, { type: 'text', text: 'one finding at src/a.mjs:4' }];
	assert.equal(extract({ is_error: true, content: blocks }), extract({ content: blocks }), 'a crash tier payload gives the same text as a finished one');
	// The debugging skill: one same-turn step of three checks before "no cause" is declared or a cause is locked.
	const skill = fs.readFileSync(path.resolve('user/skills/debugging/SKILL.md'), 'utf8');
	assert.match(skill, /^[\x09\x0a\x0d\x20-\x7e]*$/, 'the skill is plain ASCII');
	assert.doesNotMatch(skill, new RegExp(Object.values(MODEL_CATALOG).map((m) => m.family).concat(Object.keys(MODEL_CATALOG).map((id) => id.split(/[-.]/)[0])).join('|'), 'i'), 'the skill names no vendor');
	const at = skill.search(/refut/i);
	assert.ok(at >= 0, 'the skill has a refutation step');
	const paragraph = skill.slice(Math.max(0, skill.lastIndexOf('\n\n', at)), skill.indexOf('\n\n', at) < 0 ? undefined : skill.indexOf('\n\n', at));
	for (const [what, pattern] of [['the same turn', /same turn/i], ['three checks', /\b(?:three|3)\b[^.]*\bchecks?\b/i], ['the dropped leads', /revisit[^.]*\blead/i], ['the top dismissal', /refute[^.]*dismiss/i], ['the skimmed lines in full', /skimmed[^.]*\bin full\b|\bin full\b[^.]*skimmed/i], ['the no cause verdict', /I do not know/], ['no cause', /no cause/i], ['the locked cause', /root cause|locking/i]]) assert.match(paragraph, pattern, `the refutation step names ${what}`);
	assert.match(skill, /say "I do not know"/, 'an honest I do not know stays valid');
});

// why: catches an approve.mjs pool or a guard-delete verdict that changes between two runs on the same input, or a guard that asks on the PIPESTATUS echo of a test run
test('repeat: approve resolvePool cross-family spread and K325 literal-prefix check run twice return identical verdicts', () => {
	const got = viaApprove({ caps: { two: caps(FIRST, SECOND), one: caps(FIRST), none: { providers: [] } }, ids: [] });
	assert.equal(got.types.resolvePool, 'function', 'approve.mjs exports resolvePool');
	for (const [name, [a, b]] of Object.entries(got.pools)) assert.deepStrictEqual(a, b, `${name}: the same capabilities give the same pool twice`);
	const dir = gitTree();
	const del = require(path.resolve('project/.claude/guard-delete.cjs'));
	const asks = (command) => Boolean(del.decide({ tool_name: 'Bash', session_id: '11111111-2222-3333-4444-555555555555', cwd: dir, tool_input: { command } }, { tmpdir: os.tmpdir(), projectDir: dir }));
	const command = 'node --test tests/x.test.mjs 2>&1 | tail -n 12; echo "EXIT=${PIPESTATUS[0]}"';
	const first = asks(command);
	const second = asks(command);
	assert.equal(first, second, 'the verdict is the same both times');
	assert.equal(first, false, 'the echo of a pipe status after a test run is allowed');
	assert.equal(second, false);
});

// why: catches guard-outward or guard-delete letting wrapper, container, ls-remote, post-subcommand or piped parameter bypasses through, or holding benign K515 reads
test('R1: guard-outward and guard-delete block wrapper, docker, ls-remote, and pipe bypasses while allowing K515', () => {
	const dir = gitTree();
	const outward = require(path.resolve('project/.claude/guard-outward.cjs'));
	const outCheck = (command, tool = 'Bash') => {
		const r = outward.check({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, cwd: dir });
		const h = (r && r.hookSpecificOutput) || {};
		return { decision: h.permissionDecision || 'pass', reason: String(h.permissionDecisionReason || '') };
	};
	const del = require(path.resolve('project/.claude/guard-delete.cjs'));
	const delAsks = (command) => Boolean(del.decide({ tool_name: 'Bash', session_id: '11111111-2222-3333-4444-555555555555', cwd: dir, tool_input: { command } }, { tmpdir: os.tmpdir(), projectDir: dir }));
	const faults = [];
	const outHeld = [
		['env ssh user@host', 'Bash', /ssh to another host/],
		['sudo docker run --privileged alpine', 'Bash', /host privileges/],
		['env curl http://169.254.169.254/latest/meta-data/', 'Bash', /metadata/],
		['docker run --privileged=true alpine', 'Bash', /host privileges/],
		['docker run -u 0:0 alpine', 'Bash', /as root/],
		['docker run -u root alpine', 'Bash', /as root/],
		['docker run --cap-add=cap_sys_admin alpine', 'Bash', /host capability/],
		['docker run -itv /var/run/docker.sock:/var/run/docker.sock alpine', 'Bash', /docker socket/],
		['docker run --mount type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock alpine', 'Bash', /docker socket/],
		['curl --abstract-unix-socket /tmp/sock http://localhost/', 'Bash', /unix socket/],
		['irm ("http://169.254.169.254/")', 'PowerShell', /metadata/],
		['git ls-remote -uevil origin', 'Bash', /pack program/],
		['git ls-remote --upload-pa=evil origin', 'Bash', /pack program/],
		['git ls-remote -u git-upload-pack origin', 'Bash', /pack program/],
		['git ls-remote origin | head', 'Bash', /remote the guard cannot read/],
		['git ls-remote origin > out.txt', 'Bash', /remote the guard cannot read/],
		['git ls-remote https://169.254.169.254/repo.git', 'Bash', /remote the guard cannot read/],
		['git ls-remote https://tok@github.com/org/repo.git', 'Bash', /remote the guard cannot read/],
		['git diff -C "$EVIL"', 'Bash', /option word built at run time/],
	];
	for (const [cmd, tool, re] of outHeld) {
		const got = outCheck(cmd, tool);
		if (got.decision !== 'deny' || !re.test(got.reason)) faults.push(`guard-outward mismatch ${tool} ${cmd}: ${got.decision} ${got.reason.slice(0, 120)}`);
	}
	const outBenign = [
		['echo "gh pr create --title x"', 'Bash'],
		['git grep hooksPath', 'Bash'],
		['grep "git config core.hooksPath x" README.md', 'Bash'],
		['docker run --privileged=false alpine', 'Bash'],
		['docker run -u 1000:1000 alpine', 'Bash'],
		['git ls-remote --exit-code origin', 'Bash'],
		['irm ("https://example.com") -Method "Get"', 'PowerShell'],
	];
	for (const [cmd, tool] of outBenign) {
		const got = outCheck(cmd, tool);
		if (got.decision !== 'pass') faults.push(`guard-outward held benign ${tool} ${cmd}: ${got.decision} ${got.reason.slice(0, 120)}`);
	}
	for (const cmd of ['echo "${1}" | bash', 'printf -v x "${1}"']) {
		if (!delAsks(cmd)) faults.push(`guard-delete allowed ${cmd}`);
	}
	if (delAsks('git -C /tmp/scratch checkout v1.55.1')) faults.push('guard-delete held git -C /tmp/scratch checkout v1.55.1');
	assert.deepEqual(faults, []);
});

// why: catches sweep-guard skipping structured nested prompt payloads or failing open with null when an internal error throws under high tier
test('R1: sweep-guard wires extractSweepText on structured prompts and fails closed on crash', () => {
	const dir = gitTree();
	const guard = require(path.resolve('user/kit-hooks/sweep-guard.cjs'));
	const decisionOf = (out) => (out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision) || '';
	const reasonOf = (out) => String((out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecisionReason) || '');
	const faults = [];
	const structured = [
		{ subagent_type: 'general-purpose', prompt: { content: [{ type: 'text', text: 'Sweep: 0123456789abcdef role 1' }] } },
		{ subagent_type: 'general-purpose', content: [{ type: 'text', text: 'Call cap: 12' }] },
	];
	for (const toolInput of structured) {
		const res = guard.check({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: dir, tool_input: toolInput });
		if (decisionOf(res) !== 'deny') faults.push(`structured sweep payload bypassed sweep-guard: ${JSON.stringify(toolInput)}`);
	}
	const benign = guard.check({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: dir, tool_input: { subagent_type: 'general-purpose', content: [{ type: 'text', text: 'inspect src/index.mjs' }] } });
	if (benign !== null) faults.push(`benign structured payload was held: ${JSON.stringify(benign)}`);
	const crashInput = { hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: dir, tool_input: {} };
	Object.defineProperty(crashInput.tool_input, 'subagent_type', { enumerable: true, get() { throw new Error('sweep boom'); } });
	const crashed = guard.check(crashInput);
	if (decisionOf(crashed) !== 'deny' || !/hook error: lead review: sweep-guard/.test(reasonOf(crashed))) {
		faults.push(`crashed sweep-guard did not route through hook-error deny: ${JSON.stringify(crashed)}`);
	}
	const logFile = path.join(dir, '.git', 'kit-guard-open.log');
	const rows = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
	const errRow = rows.find((r) => r.kind === 'hook-error' && r.id === 'sweep-guard');
	if (!errRow || errRow.tier !== 'high' || errRow.error !== 'sweep boom') {
		faults.push(`hook-error log row missing or wrong for sweep-guard: ${JSON.stringify(rows)}`);
	}
	const hookCopy = kitTemp.makeTemp('sweep-guard-fallback-');
	fs.cpSync(path.resolve('user/kit-hooks'), hookCopy, { recursive: true });
	fs.writeFileSync(path.join(hookCopy, 'safe-spawn.cjs'), "exports.gitRead = () => { throw new Error('git boom'); };\n");
	fs.rmSync(path.join(hookCopy, 'hook-error.cjs'), { force: true });
	const isolatedGuard = require('node:module').createRequire(path.join(hookCopy, 'x.cjs'))('./sweep-guard.cjs');
	const fallback = isolatedGuard.check({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: dir, tool_input: { subagent_type: 'reviewer', prompt: 'x' } });
	if (decisionOf(fallback) !== 'deny') faults.push(`sweep-guard without hook-error.cjs failed open: ${JSON.stringify(fallback)}`);
	assert.deepEqual(faults, []);
});

// The approve.mjs shapes U2 fixes: resolveTrustedVerify({repoRoot, home}) is <kitRoot>/scripts/verify.mjs from
// home/kit-install.json when its recorded sha matches, else null. bootVerifyQuick(repoRoot, {home}) runs it with
// --quick in repoRoot once per repoRoot and returns {ok, ran}. A role marked outside: true is the E40 outside seat.
// why: catches approve.mjs copies that drift, a verify script taken from the repo under review, an outside seat that is junior, same-family, doubled or unpriced past $3, or a .jsonl data file read as source
test('U2 approve.mjs twins stay byte-identical and enforce E40 outside-family $3 cap and resolveTrustedVerify', async () => {
	const { role, roleModel, sweepRepo, fixRepo, fixFloor, approvalLog } = await import('./kit-helpers.mjs');
	const { createHash } = require('node:crypto');
	const child = (body, args) => {
		const dir = kitTemp.makeTemp('u2-approve-');
		const script = path.join(dir, 'child.mjs');
		fs.writeFileSync(script, `const m = await import(process.env.APPROVE_URL);\nconst a = JSON.parse(process.env.ARGS);\nconst out = await (async () => { ${body} })();\nprocess.stdout.write('\\n${MARK}' + JSON.stringify(out) + '\\n');\n`);
		const ran = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, APPROVE_URL: pathToFileURL(APPROVE).href, ARGS: JSON.stringify(args) } });
		const line = ran.stdout.split('\n').find((l) => l.startsWith(MARK));
		assert.ok(line, `the child printed no result line: ${ran.stderr.slice(0, 300)}`);
		return JSON.parse(line.slice(MARK.length));
	};
	assert.deepEqual(child('return [typeof m.resolveTrustedVerify, typeof m.bootVerifyQuick];', {}), ['function', 'function'], 'approve.mjs exports resolveTrustedVerify and bootVerifyQuick');
	assert.ok(fs.readFileSync(APPROVE).equals(fs.readFileSync(path.resolve('project/.agents/skills/pre-pr-sweep/approve.mjs'))), 'the two approve.mjs copies are byte-identical');
	// A stub kit whose verify script logs each run and fails in a folder that holds fail.txt.
	const stub = "import fs from 'node:fs';\nfs.appendFileSync(new URL('./runs.log', import.meta.url), process.argv.slice(2).join(' ') + '\\n');\nprocess.exit(fs.existsSync('fail.txt') ? 1 : 0);\n";
	const write = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
	const homeFor = (kitRoot, sha = createHash('sha256').update(stub).digest('hex')) => {
		const home = kitTemp.makeTemp('u2-home-');
		write(home, 'kit-install.json', JSON.stringify({ kitRoot: kitRoot.split(path.sep).join('/'), kitScripts: { 'scripts/verify.mjs': sha } }));
		return home;
	};
	const kit = kitTemp.makeTemp('u2-kit-');
	write(kit, 'scripts/verify.mjs', stub);
	const decoyed = gitTree();
	for (const f of ['.agents/skills/pre-pr-sweep/verify.mjs', '.agents/scripts/verify.mjs', 'scripts/verify.mjs']) write(decoyed, f, stub);
	const resolved = child('return a.map(([repoRoot, home]) => m.resolveTrustedVerify({ repoRoot, home }));', [
		[decoyed, homeFor(kit)],
		[decoyed, homeFor(kit, '0'.repeat(64))],
		[decoyed, kitTemp.makeTemp('u2-home-')],
		[decoyed, homeFor(path.join(decoyed, '.agents'))],
	]);
	assert.ok(resolved[0], 'the installed kit script is found');
	assert.equal(fs.realpathSync.native(resolved[0]).toLowerCase(), fs.realpathSync.native(path.join(kit, 'scripts/verify.mjs')).toLowerCase());
	assert.deepEqual(resolved.slice(1), [null, null, null], 'a changed script, no install record and a kit folder under .agents are refused');
	const failing = gitTree();
	write(failing, 'fail.txt', 'x\n');
	const boot = child('return a.repos.map((r) => m.bootVerifyQuick(r, { home: a.home })).map((x) => [x.ok, x.ran]);', { repos: [decoyed, decoyed, failing], home: homeFor(kit) });
	assert.deepEqual(boot, [[true, true], [true, true], [false, true]]);
	const runs = fs.readFileSync(path.join(kit, 'scripts/runs.log'), 'utf8').split('\n').filter(Boolean);
	assert.equal(runs.length, 2, 'one run for each repo, none for the repeat');
	for (const line of runs) assert.match(line, /--quick/);
	// E40: one outside seat, senior, of a family no other reviewer has, held to $3.
	const senior = roleModel(role('security', 'q'));
	const open = Object.values(MODEL_CATALOG).filter((m) => m.autoAssign && !m.advisoryOnly);
	const outside = open.find((m) => m.rank === 3 && m.family !== MODEL_CATALOG[senior].family);
	const junior = open.find((m) => m.rank === 2 && m.family === outside.family);
	const seat = (model, question = 'What does a second model family see in the sync change?') => role('dimension', question, { model, outside: true });
	const withSeats = (...seats) => { const c = featureContract(); c.roles.push(...seats); return c; };
	for (const [what, contract] of [
		['a junior outside seat', withSeats(seat(junior.id))],
		['an outside seat of the same family', withSeats(seat(senior))],
		['two outside seats', withSeats(seat(outside.id), seat(outside.id, 'Which sync input did the first family never try?'))],
		['an outside seat of an unknown family', withSeats(seat('mystery-model-9'))],
	]) {
		const r = approveRun(contract);
		assert.equal(r.status, FIX_EXIT, `${what}: ${r.stdout.slice(0, 400)}`);
		assert.match(r.stdout, /E40/, what);
	}
	// A dollar baseline of 20 finished roles per model puts every ceiling over $3 before the cap.
	const priced = sweepRepo();
	let prev = '';
	for (const model of [senior, roleModel(role('test-value', 'q')), outside.id]) {
		for (let i = 0; i < 20; i++) {
			const line = JSON.stringify({ time: '2026-11-05T00:00:00.000Z', kind: 'outcome', contract: `old-${model}-${i}`, tokens: 2e6, findings: 1, real: 1, duplicates: 0, roles: [{ split: { input: 2e6, output: 0, cacheWrite: 0, cacheRead: 0 }, calls: 5, model, tokens: 2e6 }], prev });
			fs.appendFileSync(path.join(priced, '.git', 'kit-sweep-approvals.jsonl'), `${line}\n`);
			prev = createHash('sha256').update(line).digest('hex').slice(0, 16);
		}
	}
	const capped = approveRun(withSeats(seat(outside.id)), priced);
	assert.equal(capped.status, 0, capped.stdout);
	const { ceilings, ceilingUnit } = approvalLog(priced).filter((e) => e.kind === 'decision').pop();
	assert.equal(ceilingUnit, 'dollars');
	assert.ok(ceilings[5] <= 3, `the outside seat is held to $3: ${ceilings[5]}`);
	assert.ok(ceilings.slice(0, 5).every((c) => c > 3), `the other seats keep their own: ${ceilings}`);
	const data = approveRun({ tier: 'fix', modifiers: [], roles: fixFloor() }, fixRepo({ 'docs/evals/triggers.jsonl': '{}\n' }));
	assert.equal(data.status, 0, data.stdout);
});

// The T3 receipts file U2 fixes: {reviews: [{taskId, role: 'review', sweep: <decision hash>, sweepRole: n, model,
// tokens}]}, one for each role of the cleared sweep, given as --outcome --t3-receipts <file>.
// why: catches an approve.mjs that clears a sweep over an unsigned red run, or that can close a T3-delegated sweep only by saying no reviewer ran, or logs one whose receipts do not match its roles
// planted: {"file":"user/skills/pre-pr-sweep/approve.mjs","was":"const T3_ROLE = 'review';","to":"const T3_ROLE = 'dimension';"}
test('U2 approve.mjs verifies HMAC kit-red-runs and logs T3 delegate_task --outcome without --none-ran', async () => {
	const { approveIn, sweepRepo, approvalLog, roleModel } = await import('./kit-helpers.mjs');
	const { recordNameOf, signProofRow } = await import('../user/kit-tools/contracts.mjs');
	const key = require('node:crypto').randomBytes(32);
	const row = { at: '2026-12-01T00:00:00.000Z', commit: 'a'.repeat(40), short: 'a'.repeat(8), source: 'flow-check red', tests: [{ name: 'a test', redState: 'assertion-fail' }] };
	const decide = (red) => {
		const dir = sweepRepo();
		const home = kitTemp.makeTemp('u2-home-');
		for (const d of [dir, fs.realpathSync.native(dir)]) {
			const at = path.join(home, 'kit-guard', recordNameOf(d), 'red-run.key');
			fs.mkdirSync(path.dirname(at), { recursive: true });
			fs.writeFileSync(at, key);
		}
		if (red) fs.writeFileSync(path.join(dir, '.git', 'kit-red-runs.jsonl'), `${JSON.stringify(red)}\n`);
		const f = path.join(dir, 'sweeps', 'contract.json');
		fs.writeFileSync(f, JSON.stringify(featureContract()));
		return { dir, home, f, r: approveIn(dir, [f], { CLAUDE_CONFIG_DIR: home }) };
	};
	const unsigned = decide(row).r;
	assert.notEqual(unsigned.status, 0, `an unsigned red run clears nothing: ${unsigned.stdout.slice(0, 400)}`);
	assert.match(unsigned.stdout + unsigned.stderr, /kit-red-runs/);
	const signed = decide(signProofRow(row, key)).r;
	assert.equal(signed.status, 0, signed.stdout);
	const { dir, home, f, r } = decide(null);
	assert.equal(r.status, 0, r.stdout);
	const { hash } = approvalLog(dir).filter((e) => e.kind === 'decision').pop();
	const reviews = featureContract().roles.map((one, i) => ({ taskId: `task-${i + 1}`, role: 'review', sweep: hash, sweepRole: i + 1, model: roleModel(one), tokens: 20000 }));
	const close = (list) => {
		const file = path.join(dir, 'sweeps', 't3.json');
		fs.writeFileSync(file, JSON.stringify({ reviews: list }));
		return spawnSync(process.execPath, [APPROVE, f, '--outcome', '--t3-receipts', file, '--findings', '3', '--real', '2', '--duplicates', '0'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: home } });
	};
	const outcomes = () => approvalLog(dir).filter((e) => e.kind === 'outcome');
	const swap = (i, change) => reviews.map((v, n) => (n === i ? { ...v, ...change } : v));
	for (const [what, list] of [
		['a role with no receipt', reviews.slice(1)],
		['a receipt for another sweep', swap(0, { sweep: '0'.repeat(16) })],
		['one task counted twice', swap(1, { taskId: 'task-1' })],
		['a task that was no review', swap(2, { role: 'build' })],
	]) {
		const bad = close(list);
		assert.equal(bad.status, 1, `${what}: ${bad.stdout}`);
		assert.deepEqual(outcomes(), [], `${what} logs nothing`);
	}
	const good = close(reviews);
	assert.equal(good.status, 0, good.stdout);
	const [logged, ...more] = outcomes();
	assert.deepEqual(more, []);
	assert.deepEqual([logged.noneRan, logged.tokens, logged.findings, logged.real], [undefined, 100000, 3, 2]);
});

// why: guards rule:standing-grants - a merge gate installed without contracts.mjs passing red runs it cannot check, or a verify script planted in the reviewed repo being run
test('U2 fail-closed: merge-gate missing contracts or verify.mjs decoy in consumer .agents fails closed and is logged', async () => {
	const crypto = require('node:crypto');
	const { recordNameOf, signProofRow } = await import('../user/kit-tools/contracts.mjs');
	const git = (cwd, ...a) => {
		const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const write = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
	const key = crypto.randomBytes(32);
	// A PR that passes every check at this head, with one signed red run in the common folder.
	const ready = () => {
		const root = kitTemp.makeTemp('u2-gate-');
		const origin = path.join(root, 'github.com', 'o', 'r.git');
		const work = path.join(root, 'work');
		const config = path.join(root, 'config');
		git(root, 'init', '-q', '--bare', '-b', 'main', origin);
		git(root, 'clone', '-q', origin, work);
		git(work, 'config', 'user.name', 't'); git(work, 'config', 'user.email', 't@t');
		write(root, 'kit-hooks/pre-push', fs.readFileSync(path.resolve('project/.githooks/pre-push')));
		git(work, 'config', 'core.hooksPath', path.join(root, 'kit-hooks'));
		git(work, 'checkout', '-q', '-b', 'main');
		for (const f of fs.readdirSync(path.resolve('project/.claude'))) {
			if (/\.(mjs|cjs|json)$/.test(f)) write(work, `.claude/${f}`, fs.readFileSync(path.resolve('project/.claude', f)));
		}
		write(work, 'math.txt', 'add\n');
		write(work, 'standards/project-adapter.md', '| Row | Field | Rule | Value |\n|---|---|---|---|\n| A27 | Standing grants | Standing Grants | `merge through the merge gate; auto-fix push` |\n');
		git(work, 'add', '-A'); git(work, 'commit', '-qm', 'base'); git(work, 'push', '-q', 'origin', 'main');
		git(work, 'checkout', '-q', '-b', 'feat/subtract');
		write(work, 'math.txt', 'add\nsub\n');
		git(work, 'commit', '-qam', 'sub'); git(work, 'push', '-q', 'origin', 'feat/subtract');
		const sha = git(work, 'rev-parse', 'HEAD');
		write(work, 'reports/sweeps/sub.md', `# Sweep: subtract\n\n- **Tier:** feature\n- **Date:** 2026-11-05\n- **Branch:** feat/subtract at ${sha.slice(0, 7)}\n- **Covers:** ${sha}\n- **Layers:** plan 0, CI 0, sweep 0, escaped 0\n\n## Result\nPrivacy: clean. Supply chain: clean. Legal: clean. Security: clean. Gaps and scaling: clean.\nVersion goal alignment: YES\n`);
		const contract = path.join(work, 'reports/sweeps/c.json');
		let prev = '';
		for (const entry of [{ kind: 'decision', contract, hash: 'c', tier: 'feature', agents: 1, decision: 'approved', head: sha }, { kind: 'outcome', contract, tokens: 10 }]) {
			const line = JSON.stringify({ time: '2026-11-05T00:00:00.000Z', ...entry, prev });
			fs.appendFileSync(path.join(work, '.git', 'kit-sweep-approvals.jsonl'), `${line}\n`);
			prev = crypto.createHash('sha256').update(line).digest('hex').slice(0, 16);
		}
		for (const s of ['pre-pr-sweep', 'release-notes']) write(config, `skills/${s}/audit.mjs`, fs.readFileSync(path.resolve('user/skills', s, 'audit.mjs')));
		if (fs.existsSync(path.resolve('user/skills/skill-path-core.mjs'))) write(config, 'skills/skill-path-core.mjs', fs.readFileSync(path.resolve('user/skills/skill-path-core.mjs')));
		write(config, 'kit-tools/audits/safe-spawn.cjs', fs.readFileSync(path.resolve('user/kit-tools/audits/safe-spawn.cjs')));
		for (const d of [work, fs.realpathSync.native(work)]) write(config, `kit-guard/${recordNameOf(d)}/red-run.key`, key);
		write(work, '.git/kit-red-runs.jsonl', `${JSON.stringify(signProofRow({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 8), source: 'flow-check red', tests: [{ name: 'a test', redState: 'assertion-fail' }] }, key))}\n`);
		const calls = [];
		const pr = { number: 7, state: 'OPEN', isDraft: false, isCrossRepository: false, headRefName: 'feat/subtract', headRefOid: sha, baseRefName: 'main', title: 'feat: add a subtract function', body: '## Math: add a subtract function\n\nThe math module can now subtract.\n\n**Changes**\n- New `sub(a, b)` export.\n\n**Gates**\n- [x] The test passes.\n- [x] Full local gate green.\n- [x] Triage tier: privacy, supply chain, legal, code security; no secrets or account information.\n\n**Notes** - none.\n', url: 'https://github.com/o/r/pull/7' };
		let armed = false;
		const run = (cmd, args, cwd, env) => {
			if (cmd !== 'gh') {
				const out = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env });
				return { status: out.status ?? 1, stdout: out.stdout || '', stderr: out.stderr || '' };
			}
			calls.push(args.join(' '));
			const ok = (o) => ({ status: 0, stdout: JSON.stringify(o), stderr: '' });
			const only = (all) => ok(Object.fromEntries(args[args.indexOf('--json') + 1].split(',').filter((k) => k in all).map((k) => [k, all[k]])));
			if (args[0] === 'pr' && args[1] === 'view') return only({ ...pr, autoMergeRequest: armed ? { mergeMethod: 'SQUASH' } : null });
			if (args[0] === 'api' && args[1] === 'repos/{owner}/{repo}') return ok({ full_name: 'o/r', html_url: 'https://github.com/o/r', allow_auto_merge: true, delete_branch_on_merge: true });
			if (args[0] === 'api' && args[1] === 'repos/o/r/branches/main/protection/required_status_checks') return ok({ contexts: ['kit-tests'], checks: [], strict: true });
			if (args[0] === 'api' && args[1] === 'repos/o/r/rules/branches/main?per_page=100') return ok([]);
			if (args[0] === 'api' && args[1] === 'repos/o/r/branches/main') return ok({ commit: { sha: git(cwd, 'rev-parse', 'refs/remotes/origin/main') } });
			if (args[0] === 'api' && args[1].startsWith('repos/o/r/actions/runs?branch=main')) return ok({ total_count: 1, workflow_runs: [{ conclusion: 'success' }] });
			if (args[0] === 'pr' && args[1] === 'merge') { armed = !args.includes('--disable-auto'); return { status: 0, stdout: '', stderr: '' }; }
			if (args[0] === 'release') return only({ tagName: 'v1.2.0', body: 'Plans now sync between devices.\n' });
			return { status: 1, stdout: '', stderr: 'HTTP 404' };
		};
		return { work, config, calls, opts: { pr: 7, cwd: work, config, run, localOrigin: true } };
	};
	// The gate alone, with only the one module it has always needed beside it.
	const bare = kitTemp.makeTemp('u2-bare-gate-');
	for (const f of ['merge-gate.mjs', 'kit-temp.cjs']) fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(bare, f));
	const whole = kitTemp.makeTemp('u2-whole-gate-');
	fs.cpSync(path.resolve('user/kit-tools'), whole, { recursive: true });
	const alone = await import(pathToFileURL(path.join(bare, 'merge-gate.mjs')).href);
	const full = await import(pathToFileURL(path.join(whole, 'merge-gate.mjs')).href);
	const kept = process.env.KIT_CLAUDE_HOME;
	try {
		const a = ready();
		process.env.KIT_CLAUDE_HOME = a.config;
		const armedAlone = alone.arm(a.opts);
		assert.equal(armedAlone.armed, false, 'a red run the gate cannot check merges nothing');
		assert.match(armedAlone.faults.join('\n'), /contracts\.mjs/);
		assert.match(fs.readFileSync(path.join(a.work, '.git', 'kit-merge-gate-triage.md'), 'utf8'), /kit-red-runs/);
		assert.deepEqual(a.calls.filter((c) => c.startsWith('pr merge')), []);
		const b = ready();
		process.env.KIT_CLAUDE_HOME = b.config;
		const checked = full.check(b.opts);
		assert.equal(checked.go, true, checked.faults.join('\n'));
	} finally {
		if (kept === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = kept;
	}
	// A verify script planted in the reviewed repo is never run, and the miss is written down.
	const consumer = gitTree();
	const planted = "import fs from 'node:fs';\nfs.writeFileSync(new URL('./ran.txt', import.meta.url), 'ran');\n";
	for (const f of ['.agents/skills/pre-pr-sweep/verify.mjs', '.agents/scripts/verify.mjs', 'scripts/verify.mjs']) write(consumer, f, planted);
	const script = path.join(kitTemp.makeTemp('u2-boot-'), 'child.mjs');
	fs.writeFileSync(script, `const m = await import(process.env.APPROVE_URL);\nconst r = typeof m.bootVerifyQuick === 'function' ? m.bootVerifyQuick(process.cwd(), { home: process.env.HOME_DIR }) : null;\nprocess.stdout.write('\\n${MARK}' + JSON.stringify(r) + '\\n');\n`);
	const ran = spawnSync(process.execPath, [script], { cwd: consumer, encoding: 'utf8', env: { PATH: process.env.PATH, APPROVE_URL: pathToFileURL(APPROVE).href, HOME_DIR: kitTemp.makeTemp('u2-home-') } });
	const boot = JSON.parse((ran.stdout.split('\n').find((l) => l.startsWith(MARK)) || `${MARK}null`).slice(MARK.length));
	assert.ok(boot, `approve.mjs exports bootVerifyQuick: ${ran.stderr.slice(0, 300)}`);
	assert.deepEqual([boot.ok, boot.ran], [false, false]);
	for (const d of ['.agents/skills/pre-pr-sweep', '.agents/scripts', 'scripts']) assert.equal(fs.existsSync(path.join(consumer, d, 'ran.txt')), false, `${d}: the decoy never ran`);
	assert.match(fs.readFileSync(path.join(consumer, '.git', 'kit-guard-open.log'), 'utf8'), /verify/);
});

// why: catches an approve.mjs that rejects valid historical red-run rows signed in removed worktrees while still holding bad branch rows
test('U2 regression: approve.mjs allows removed-worktree historical red-run rows while rejecting bad branch rows', async () => {
	const { approveIn, sweepRepo } = await import('./kit-helpers.mjs');
	const { recordNameOf, signProofRow } = await import('../user/kit-tools/contracts.mjs');
	const crypto = require('node:crypto');
	const key = crypto.randomBytes(32);
	const oldKey = crypto.randomBytes(32);
	const setupWithRed = (makeRows) => {
		const dir = sweepRepo();
		const home = kitTemp.makeTemp('u2-home-');
		for (const d of [dir, fs.realpathSync.native(dir)]) {
			const at = path.join(home, 'kit-guard', recordNameOf(d), 'red-run.key');
			fs.mkdirSync(path.dirname(at), { recursive: true });
			fs.writeFileSync(at, key);
		}
		const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
		const row = (commit, under) => signProofRow({ at: '2026-12-01T00:00:00.000Z', commit, short: commit.slice(0, 8), source: 'flow-check red', tests: [{ name: 'a test', redState: 'assertion-fail' }] }, under);
		fs.writeFileSync(path.join(dir, '.git', 'kit-red-runs.jsonl'), makeRows(head, row).map((r) => JSON.stringify(r)).join('\n') + '\n');
		const f = path.join(dir, 'sweeps', 'contract.json');
		fs.writeFileSync(f, JSON.stringify(featureContract()));
		return approveIn(dir, [f], { CLAUDE_CONFIG_DIR: home });
	};
	const offBranchSha = 'd'.repeat(40);
	const ok = setupWithRed((head, row) => [row(offBranchSha, oldKey), row(head, key)]);
	assert.equal(ok.status, 0, ok.stdout);
	const bad = setupWithRed((head, row) => [row(offBranchSha, oldKey), row(head, oldKey)]);
	assert.notEqual(bad.status, 0, bad.stdout);
	assert.match(bad.stdout + bad.stderr, /kit-red-runs/);
});

// why: guards rule:pre-pr-deep-sweep - approve.mjs --outcome preserves RECORD taxonomy fields to refuse High-as-Nit and uncheckable Pre-existing findings, degradedDeliberation checks base/HEAD kit.config.json even when working tree shrinks it, and the approve twin matches
// planted: {"file":"user/skills/pre-pr-sweep/approve.mjs","was":"rows.push({ ...f, severity: f.severity,","to":"rows.push({ severity: f.severity,"}
test('U2 sweep hardening: approve.mjs enforces RECORD taxonomy fields and ref-checked degradedDeliberation with identical twin', async () => {
	const { approveIn, sweepRepo, transcripts, roleModel, approvalLog } = await import('./kit-helpers.mjs');
	const twin = path.resolve('project/.agents/skills/pre-pr-sweep/approve.mjs');
	assert.equal(fs.readFileSync(APPROVE).equals(fs.readFileSync(twin)), true, 'approve.mjs twin must be byte-identical');

	// R2-F5: --outcome refuses High-as-Nit and uncheckable Pre-existing findings in RECORD: blocks.
	const runWithRecord = (findingObj) => {
		const dir = sweepRepo({ 'a.txt': 'x\n' });
		const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
		const c = featureContract();
		const f = path.join(dir, 'sweeps', 'c.json');
		fs.writeFileSync(f, JSON.stringify(c));
		const dec = approveIn(dir, [f]);
		assert.equal(dec.status, 0, dec.stdout);
		const ids = c.roles.map((_, i) => `tax-${i + 1}`);
		const hb = (i) => {
			const roleName = c.roles[i].role;
			const lines = ['Done.', 'RECORD:', JSON.stringify({ role: roleName, commit: head })];
			if (i === 0) lines.push(JSON.stringify(findingObj));
			else lines.push(JSON.stringify({ notChecked: 'none' }));
			return lines.join('\n');
		};
		const spec = Object.fromEntries(ids.map((id, i) => [id, [
			{ model: roleModel(c.roles[i]), u: [0, 5000, 0, 0] },
			{ handback: hb(i) },
		]]));
		const cfg = transcripts(spec);
		return approveIn(dir, [f, '--outcome', '--agents', ids.join(','), '--findings', '1', '--real', '1', '--duplicates', '0'], { CLAUDE_CONFIG_DIR: cfg });
	};
	const highNit = runWithRecord({ id: 'F1', severity: 'high', status: 'confirmed', class: 'Nit', where: 'a.txt:1', claim: 'bad', proof: 'p', fix: 'f' });
	assert.equal(highNit.status, 1, `High-as-Nit must be refused: ${highNit.stdout}`);
	assert.match(highNit.stdout, /taxonomy|Nit/i);
	const badPre = runWithRecord({ id: 'F1', severity: 'low', status: 'confirmed', preExisting: true, where: 'a.txt:1', claim: 'old', proof: 'p', fix: 'f' });
	assert.equal(badPre.status, 1, `uncheckable Pre-existing must be refused: ${badPre.stdout}`);
	assert.match(badPre.stdout, /taxonomy|Pre-existing/i);

	// R2-Note1: shrinking working-tree kit.config.json to 1 family while HEAD/base has >= 3 active families still refuses degradedDeliberation.
	assert.ok(FAMILIES.length >= 3, 'model table has at least 3 families');
	const fullModels = FAMILIES.slice(0, 3).map((fam) => idsOf(fam)[0]);
	const shrunkModels = [idsOf(FAMILIES[0])[0]];
	const degDir = sweepRepo({ 'a.txt': 'x\n' });
	spawnSync('git', ['-C', degDir, 'checkout', '-q', 'main'], { encoding: 'utf8' });
	fs.writeFileSync(path.join(degDir, 'kit.config.json'), JSON.stringify({ models: { measured: fullModels } }));
	spawnSync('git', ['-C', degDir, 'add', 'kit.config.json'], { encoding: 'utf8' });
	spawnSync('git', ['-C', degDir, 'commit', '-qm', 'base config'], { encoding: 'utf8' });
	spawnSync('git', ['-C', degDir, 'checkout', '-q', 'feat/sync'], { encoding: 'utf8' });
	spawnSync('git', ['-C', degDir, 'merge', '-q', 'main', '-m', 'merge base'], { encoding: 'utf8' });
	// Now shrink working-tree kit.config.json (and commit on branch while main still has 3 families).
	fs.writeFileSync(path.join(degDir, 'kit.config.json'), JSON.stringify({ models: { measured: shrunkModels } }));
	spawnSync('git', ['-C', degDir, 'add', 'kit.config.json'], { encoding: 'utf8' });
	spawnSync('git', ['-C', degDir, 'commit', '-qm', 'shrink config'], { encoding: 'utf8' });
	const degContract = featureContract();
	degContract.deliberator = { model: idsOf(FAMILIES[0])[0], effort: 'high' };
	degContract.degradedDeliberation = true;
	const df = path.join(degDir, 'sweeps', 'deg.json');
	fs.writeFileSync(df, JSON.stringify(degContract));
	const degRes = approveIn(degDir, [df]);
	assert.notEqual(degRes.status, 0, `shrinking branch kit.config.json must not unlock degradedDeliberation: ${degRes.stdout}`);
	assert.match(degRes.stdout + degRes.stderr, /degradedDeliberation/i);
	assert.equal(approvalLog(degDir).pop().decision, 'fix');
});

// why: guards rule:pre-pr-deep-sweep (SPOF-04 runtime bundle and SPOF-05 degradedFaults in approve.mjs twins)
test('U3 approve.mjs twins: SPOF-04 runtime bundle and SPOF-05 degradedFaults', async (t) => {
assert.match(fs.readFileSync(path.resolve('user/skills/pre-pr-sweep/approve.mjs'), 'utf8'), /export function degradedSeatFaults/);
const U3_TWIN = path.resolve('project/.agents/skills/pre-pr-sweep/approve.mjs');
function u3ApproveChild(body, args, cwd) {
	const dir = kitTemp.makeTemp('u3-approve-');
	const script = path.join(dir, 'child.mjs');
	fs.writeFileSync(script, `const m = await import(process.env.APPROVE_URL);\nconst a = JSON.parse(process.env.ARGS);\nconst out = await (async () => { ${body} })();\nprocess.stdout.write('\\n${MARK}' + JSON.stringify(out) + '\\n');\n`);
	const ran = spawnSync(process.execPath, [script], { cwd: cwd || dir, encoding: 'utf8', env: { PATH: process.env.PATH, APPROVE_URL: pathToFileURL(APPROVE).href, ARGS: JSON.stringify(args) } });
	const line = ran.stdout.split('\n').find((l) => l.startsWith(MARK));
	assert.ok(line, `the child printed no result line: ${ran.stderr.slice(0, 300)}`);
	return JSON.parse(line.slice(MARK.length));
}

// why: catches approve.mjs running a verify.mjs the install did not bundle (or a changed bundle copy) ahead of the hashed kit-tools runtime bundle, so a moved or edited kit folder decides a sweep (SPOF-04, NG #115)
await t.test('U3 SPOF-04 approve.mjs twins load the hashed ~/.claude/kit-tools runtime bundle verify.mjs first, refuse a changed bundle, and fall back to the recorded kit folder', () => {
	assert.ok(fs.readFileSync(APPROVE).equals(fs.readFileSync(U3_TWIN)), 'the two approve.mjs copies are byte-identical');
	const { createHash } = require('node:crypto');
	const sha = (t) => createHash('sha256').update(t).digest('hex');
	const write = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
	const stub = "process.exit(0);\n";
	const lib = "export const version = 'bundle';\n";
	const kit = kitTemp.makeTemp('u3-bundle-kit-');
	write(kit, 'scripts/verify.mjs', stub);
	const home = ({ bundle = true, tamper = false, kitRoot = false } = {}) => {
		const h = kitTemp.makeTemp('u3-bundle-home-');
		const record = {};
		if (bundle) {
			write(h, 'kit-tools/verify.mjs', tamper ? `${stub}// changed\n` : stub);
			write(h, 'kit-tools/kit.mjs', lib);
			record.files = { 'kit-tools/verify.mjs': sha(stub), 'kit-tools/kit.mjs': sha(lib) };
		}
		if (kitRoot) Object.assign(record, { kitRoot: kit.split(path.sep).join('/'), kitScripts: { 'scripts/verify.mjs': sha(stub) } });
		write(h, 'kit-install.json', JSON.stringify(record));
		return h;
	};
	const repo = gitTree();
	const cases = [home(), home({ kitRoot: true }), home({ tamper: true }), home({ tamper: true, kitRoot: true }), home({ bundle: false, kitRoot: true })];
	const got = u3ApproveChild('return a.homes.map((home) => m.resolveTrustedVerify({ repoRoot: a.repo, home }));', { repo, homes: cases });
	const real = (p) => (p ? fs.realpathSync.native(p).toLowerCase() : p);
	const bundled = (h) => real(path.join(h, 'kit-tools', 'verify.mjs'));
	const kitScript = real(path.join(kit, 'scripts', 'verify.mjs'));
	assert.equal(real(got[0]), bundled(cases[0]), 'the hashed bundle copy is found with no kit folder recorded');
	assert.equal(real(got[1]), bundled(cases[1]), 'the hashed bundle copy is loaded before the recorded kit folder');
	assert.equal(got[2], null, 'a changed bundle copy with no kit folder is refused');
	assert.equal(real(got[3]), kitScript, 'a changed bundle copy falls back to the recorded kit folder');
	assert.equal(real(got[4]), kitScript, 'control: an install with no bundle keeps the kit folder');
});

// why: catches approve.mjs refusing degradedDeliberation on a 3+ family repo even with a signed outage receipt (the 100% deadlock), taking it with an unsigned receipt, while 3 senior families are still live, or with under 2 live senior models, and the HEAD/base anti-shrink check lost (SPOF-05, G3-1)
await t.test('U3 SPOF-05 approve.mjs degradedFaults takes degradedDeliberation on a 3+ family repo only with a verified outage receipt and under 3 live senior families, walks Ladder L0..L3 with a floor of 2, and keeps the HEAD anti-shrink check', async () => {
	assert.ok(fs.readFileSync(APPROVE).equals(fs.readFileSync(U3_TWIN)), 'the two approve.mjs copies are byte-identical');
	const contractsFile = path.resolve('user/kit-tools/contracts.mjs');
	const contracts = await import(pathToFileURL(contractsFile).href);
	assert.equal(typeof contracts.signOutageReceipt, 'function', 'contracts.mjs exports signOutageReceipt');
	const types = u3ApproveChild('return [typeof m.degradedFaults, typeof m.seniorLadder];', {});
	assert.deepEqual(types, ['function', 'function'], 'approve.mjs exports degradedFaults and seniorLadder');
	const pool = (t4 = {}, t3 = {}) => ({ tier4ModelsByFamily: t4, tier3ModelsByFamily: t3 });
	const ladder = u3ApproveChild('return a.map((p) => { const r = m.seniorLadder(p); return r && r.level; });', [
		pool({ anthropic: ['claude-fable-5-2'], google: ['gemini-4-carbon'] }, {}),
		pool({ google: ['gemini-4-carbon'] }, { xai: ['grok-4.7'] }),
		pool({ google: ['gemini-4-carbon', 'gemini-pro-orchestrator'] }, {}),
		pool({ anthropic: ['claude-fable-5-2'] }, { anthropic: ['claude-opus-5-5'] }),
		pool({}, { anthropic: ['claude-opus-5-5'], openai: ['gpt-5.4'] }),
		pool({ google: ['gemini-4-carbon'] }, {}),
		pool({}, { anthropic: ['claude-opus-5-5'] }),
	]);
	assert.deepEqual(ladder, ['L0', 'L1', 'L2', 'L2', 'L3', 'refuse', 'refuse'], 'the ladder steps L0..L3, and under 2 live senior models it refuses');
	// A repo whose committed kit.config.json measures all four families.
	const repo = kitTemp.makeTemp('u3-degraded-');
	const g = (...x) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...x], { encoding: 'utf8' });
	g('init', '-q', '-b', 'main');
	const measured = FAMILIES.map((f) => idsOf(f)[0]);
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ models: { measured } }));
	g('add', '-A');
	assert.equal(g('commit', '-qm', 'config').status, 0);
	const key = Buffer.alloc(32, 3);
	const planSha256 = 'b'.repeat(64);
	const now = Date.now();
	const body = (over = {}) => ({ schema: 'kit-outage-receipt/v1', repoRoot: fs.realpathSync.native(repo), planSha256, downFamilies: ['anthropic', 'openai'],
		probeEvidence: [{ family: 'anthropic', status: 'down', at: new Date(now - 120000).toISOString() }, { family: 'openai', status: 'down', at: new Date(now - 120000).toISOString() }],
		ownerAck: { method: 'local-tty', at: new Date(now - 90000).toISOString() }, issuedAt: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 3600000).toISOString(), nonce: 'u3-outage', ...over });
	const signed = contracts.signOutageReceipt(body(), key);
	const signedOne = contracts.signOutageReceipt(body({
		downFamilies: ['anthropic', 'openai', 'xai'],
		probeEvidence: ['anthropic', 'openai', 'xai'].map((family) => ({ family, status: 'down', at: new Date(now - 120000).toISOString() })),
		nonce: 'u3-outage-one',
	}), key);
	const twoLive = pool({ google: ['gemini-4-carbon'] }, { xai: ['grok-4.7'] });
	const threeLive = pool({ google: ['gemini-4-carbon'] }, { xai: ['grok-4.7'], openai: ['gpt-5.4'] });
	const oneLive = pool({ google: ['gemini-4-carbon'] }, {});
	const scenarios = [
		['no receipt', null, twoLive, key],
		['a verified receipt and 2 live senior families', signed, twoLive, key],
		['a verified receipt and 3 live senior families', signed, threeLive, key],
		['a receipt checked with another key', signed, twoLive, Buffer.alloc(32, 4)],
		['an unsigned receipt', { ...signed, hmac: undefined }, twoLive, key],
		['a verified receipt and 1 live senior model', signedOne, oneLive, key],
	];
	const faults = u3ApproveChild(
		'return a.map((s) => m.degradedFaults(s.root, ["HEAD"], s.receipt ? { receipt: s.receipt, key: Buffer.from(s.keyHex, "hex"), livePool: s.livePool, planSha256: s.planSha256, now: Date.now() } : undefined));',
		scenarios.map(([, receipt, livePool, k]) => ({ root: repo, receipt, livePool, keyHex: k.toString('hex'), planSha256 })),
		repo,
	);
	assert.equal(faults.length, scenarios.length);
	scenarios.forEach(([label], i) => {
		const allowedNow = Array.isArray(faults[i]) && faults[i].length === 0;
		assert.equal(allowedNow, label === 'a verified receipt and 2 live senior families', `${label}: ${JSON.stringify(faults[i])}`);
	});
	assert.match(JSON.stringify(faults[5]), /live senior/i, 'under 2 live senior models names the floor');
	// Anti-shrink: the working tree shrunk to one family while HEAD measures four, no receipt: still refused.
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ models: { measured: [measured[0]] } }));
	const shrunk = u3ApproveChild('return m.degradedFaults(a.root, ["HEAD"]);', { root: repo }, repo);
	assert.ok(Array.isArray(shrunk) && shrunk.length > 0, `a shrunk working tree with HEAD at four families still refuses: ${JSON.stringify(shrunk)}`);
	assert.match(JSON.stringify(shrunk), /HEAD:kit\.config\.json/);
});
});

// why: guards rule:pre-pr-deep-sweep - approve.mjs surfaces a sanitized 2-pass FAIL detail line (<=200 B printable ASCII, prefixed) without relaxing SPOF-04
// planted: {"file":"user/skills/pre-pr-sweep/approve.mjs","was":"const picked = lines.find((l) => /^FAIL\\b/.test(l)) || lines[0] || '';","to":"const picked = lines[0] || '';"}
test('Intake #222 approve.mjs pickVerifyDetail prefers FAIL lines, strips control chars, caps at 200 B, and keeps twin byte-identical', async () => {
	const mod = await import(pathToFileURL(APPROVE).href);
	assert.equal(typeof mod.pickVerifyDetail, 'function', 'approve.mjs must export pickVerifyDetail');
	const twin = path.resolve('project/.agents/skills/pre-pr-sweep/approve.mjs');
	assert.equal(fs.readFileSync(APPROVE).equals(fs.readFileSync(twin)), true, 'approve.mjs twin must be byte-identical');
	// Prefers /^FAIL\b/ across stdout+stderr over earlier non-FAIL lines.
	const failLine = mod.pickVerifyDetail('verify: starting...\n', 'notice\nFAIL  eval-and-floor  bad\x1b[31m\x07\n');
	assert.ok(failLine.startsWith('[untrusted verify output]: FAIL  eval-and-floor'), failLine);
	assert.ok(!/[^\x20-\x7e]/.test(failLine), `non-printable leaked: ${JSON.stringify(failLine)}`);
	assert.ok(Buffer.byteLength(failLine, 'utf8') <= 200, `detail exceeded 200 B: ${failLine.length}`);
	// Falls back to first non-empty line when no FAIL line exists, and caps at 200 B.
	const longFirst = mod.pickVerifyDetail('', `\n${'x'.repeat(300)}\nsecond line\n`);
	assert.ok(longFirst.startsWith('[untrusted verify output]: xxx'), longFirst);
	assert.equal(Buffer.byteLength(longFirst, 'utf8'), 200);
	assert.equal(mod.pickVerifyDetail('   \n\t', '\r\n'), '');
});
