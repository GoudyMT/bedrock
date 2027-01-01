// Build 6 U5: scripts/coherence-audit.mjs, the 14 offline checks that hold the kit's text, code and gates together. One
// base fixture, a copy of this tree's files, is made once; each case lays one fault over it, runs the audit and puts the
// files back. A missing script fails on an assertion, never on a load error. The time bound reads the tool's own elapsedMs.
//
// Shapes pinned here that the plan leaves open:
//   runAudit(root)  may be async; checks is [{ id, ok }] in CHECK_IDS order; a fault row is { check: <check id>, ... }
// No fault is laid for mode-to-doc, ledger-honesty or cli-memory-perms: the plan gives no grammar for them, so they
// are held only to being listed and clean.
import { test, timeLimit } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as recall from '../scripts/recall.mjs';

kitTemp.sessionRoot();
const KIT = fileURLToPath(new URL('..', import.meta.url));
const AUDIT = path.join(KIT, 'scripts', 'coherence-audit.mjs');
const MINE = path.join(KIT, 'scripts', 'mine-rules.mjs');
const MISSING = 'scripts/coherence-audit.mjs does not exist';
const IDS = ['mode-to-doc', 'ledger-honesty', 'cli-memory-perms', 'guard-precision', 'ci-and-orphans', 'eval-and-floor', 'hook-turn0-parity',
	'doc-code-drift', 'agents-md-import-parity', 'hook-output-channels', 'skill-byte-caps', 'skill-disclosure-graph', 'dead-surface-audit', 'scorer-brief-calibration', 'main-ci-parity'];

function cleanEnv() {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
	return env;
}

function git(dir, ...args) {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.none', ...args],
		{ cwd: dir, env: cleanEnv(), encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 26 });
	assert.equal(r.status, 0, `fixture git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout;
}

let shared = null;
function fixture() {
	if (shared) return shared;
	const dir = kitTemp.makeTemp('u5-audit-');
	for (const rel of git(KIT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean)) {
		const from = path.join(KIT, rel);
		if (!fs.existsSync(from) || !fs.statSync(from).isFile()) continue;
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.copyFileSync(from, path.join(dir, rel));
	}
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	shared = dir;
	return dir;
}

// Lays the files over the base fixture, runs fn, and puts the base back. A value is the file's new text from its old.
async function overlaid(files, fn) {
	const dir = fixture();
	const undo = [];
	try {
		for (const [rel, next] of Object.entries(files)) {
			const file = path.join(dir, ...rel.split('/'));
			const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
			const text = next(old === null ? '' : old.replace(/\r\n/g, '\n'));
			assert.notEqual(text, old?.replace(/\r\n/g, '\n'), `the overlay on ${rel} changes nothing`);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
			undo.push([file, old]);
		}
		return await fn(dir);
	} finally {
		for (const [file, old] of undo.reverse()) {
			if (old === null) fs.rmSync(file, { force: true });
			else fs.writeFileSync(file, old);
		}
	}
}

let warmed = false;
const audit = async () => {
	assert.ok(fs.existsSync(AUDIT), MISSING);
	const mod = await import(pathToFileURL(AUDIT).href);
	if (!warmed) { warmed = true; await mod.runAudit(fixture()); }
	return mod;
};

// One fault laid over the base is named under its own check, inside the time bound.
async function caught(check, files) {
	const { runAudit } = await audit();
	const res = await overlaid(files, (dir) => runAudit(dir));
	assert.equal(res.ok, false, `${check}: the laid fault passed`);
	assert.ok(res.faults.some((f) => f.check === check), `${check}: no fault under its id: ${JSON.stringify(res.faults).slice(0, 400)}`);
	assert.ok(res.elapsedMs < timeLimit(2000), `${check}: ${res.elapsedMs} ms`);
}

// Names built at run time, so no copy of this file in the fixture mentions them.
const DEAD = ['zz', 'Dead', 'Export'].join('');
const ORPHAN_EVAL = `docs/evals/${['zz', 'unread'].join('-')}.json`;
const ORPHAN_REF = `user/skills/adr/references/${['zz', 'unlinked'].join('-')}.md`;
const deadExport = { 'user/kit-tools/warm.mjs': (t) => `${t}\nexport function ${DEAD}() { return 1; }\n` };

// why: guards rule:ci-gate
// planted: {"file":"scripts/coherence-audit.mjs","was":"export const CHECK_IDS = Object.freeze(","to":"export const CHECK_IDS = ("}
test('U5 NEW-11 coherence-audit.mjs passes 6 base + Weekly #6/#11/#14/#19 + Intake #2/#12/#15/#16 checks in <2s -> U5-S4', async () => {
	const mod = await audit();
	assert.deepEqual(mod.CHECK_IDS, IDS);
	assert.ok(Object.isFrozen(mod.CHECK_IDS));
	assert.equal(mod.PRE_V21_LEGACY, undefined, 'the pre-V2.1 legacy list is gone: Check 13 has no exemption');
	const res = await mod.runAudit(fixture());
	assert.deepEqual(res.faults, []);
	assert.equal(res.ok, true);
	assert.deepEqual(res.checks.map((c) => c.id), IDS);
	assert.deepEqual(res.checks.filter((c) => c.ok !== true), []);
	assert.ok(res.summary, 'a summary');
	assert.ok(res.elapsedMs < timeLimit(2000), `${res.elapsedMs} ms`);
	const cli = (...a) => spawnSync(process.execPath, [AUDIT, ...a], { cwd: KIT, env: cleanEnv(), encoding: 'utf8', timeout: 60000 });
	const clean = cli('--root', fixture(), '--json');
	assert.equal(clean.status, 0, `${clean.stdout}${clean.stderr}`.slice(0, 600));
	assert.equal(JSON.parse(clean.stdout).ok, true);
	assert.equal(cli('--nope').status, 2);
	const quiet = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(AUDIT).href)})`], { cwd: KIT, env: cleanEnv(), encoding: 'utf8', timeout: 60000 });
	assert.deepEqual([quiet.status, quiet.stdout], [0, ''], 'importing runs nothing');
});

// why: guards rule:ci-gate
// planted: {"file":"scripts/coherence-audit.mjs","was":"if (bytes > skillCap)","to":"if (bytes < 0)"}
test('U5 tests/coherence-audit.test.mjs uses shared fixture under ./harness.mjs asserting elapsedMs < 2000 -> U5-S4', async () => {
	assert.ok(fs.existsSync(AUDIT), MISSING);
	await caught('skill-byte-caps', { 'user/skills/adr/SKILL.md': (t) => `${t}\n${'x'.repeat(14000)}\n` });
	await caught('guard-precision', { 'user/kit-hooks/agent-model.cjs': (t) => t.replaceAll('spendGate', 'spendDoor') });
	await caught('ci-and-orphans', { [ORPHAN_EVAL]: () => '{}\n' });
	await caught('eval-and-floor', { 'docs/evals/behaviour-scenarios.json': (t) => t.replace('"version": 3', '"version": 2') });
	await caught('hook-turn0-parity', { 'project/AGENTS.md': (t) => t.replace(/^## Hook Mirrors \(Turn-0 Parity\)\n[\s\S]*?(?=^## |(?![\s\S]))/m, '') });
	await caught('doc-code-drift', { 'README.md': (t) => `${t}\nRun \`node scripts/zz-no-such-tool.mjs\` first.\n` });
	await caught('agents-md-import-parity', { 'project/CLAUDE.md': (t) => t.replace(/^@AGENTS\.md$/m, '```\n@AGENTS.md\n```') });
	await caught('hook-output-channels', {
		'project/.claude/zz-print.cjs': () => "console.log('a plain note');\n",
		'project/.claude/settings.json': (t) => {
			const s = JSON.parse(t);
			s.hooks.PostToolUse = [...(s.hooks.PostToolUse || []), { hooks: [{ type: 'command', command: 'node', args: ['{{PROJECT_DIR}}/.claude/zz-print.cjs'] }] }];
			return `${JSON.stringify(s, null, 2)}\n`;
		},
	});
	await caught('skill-disclosure-graph', { [ORPHAN_REF]: () => '# Unlinked\n' });
	await caught('dead-surface-audit', deadExport);
	await caught('scorer-brief-calibration', { 'docs/evals/recall-scorer-brief.md': (t) => {
		const v1 = t.indexOf('## v1 ');
		return t.slice(0, v1) + t.slice(v1).replace('Strict: no half points.', 'Half points are fine.');
	} });
});

// why: guards rule:ci-gate
test('U5 bypass: recall.mjs caps empirical behaviour control at <= 25% (max 4/17) and coherence-audit catches dead exports and broken skill links -> U5-S2', async () => {
	// A new test set caps empirical behaviour control at <= 25% (max 4/17), while coherence-audit holds idle control at 0/17.
	const facts = (control) => recall.checkGate({
		floor: 14, count: 29, bar: 29, brief: 3, keys: 13,
		was: { brief: 2, keys: 12, count: 14, bar: 13, edited: false },
		behaviour: { suite: 3, base: 2, baseCount: 14, bar: 17, count: 17, moved: false },
		changed: ['docs/evals/recall-questions.md', 'docs/evals/behaviour-scenarios.json'],
		added: ['gate: x median 29 baseline 29 brief v3 keys v13', 'model: claude-haiku-5-5', 'runs: 5', 'control: 0', 'scorers: 2', 'worse: none', 'tier0 worse: none', 'release median: 29',
			'behaviour: x median 17 baseline 17 suite v3 control 0', `behaviour: x median 17 baseline 17 suite v3 control ${control}`, 'behaviour model: claude-haiku-5-5', 'behaviour runs: 5', 'behaviour worse: none', 'behaviour tier0 worse: none'],
	});
	assert.equal(facts(0).ok, true);
	assert.equal(facts(4).ok, true);
	assert.equal(facts(5).ok, false, 'a later behaviour line with a control of 5 passed');
	await caught('dead-surface-audit', deadExport);
	await caught('dead-surface-audit', { 'user/kit-tools/warm.mjs': (t) => `${t}\nif (false) { process.exitCode = 1; }\n` });
	await caught('skill-disclosure-graph', { 'user/skills/adr/SKILL.md': (t) => `${t}\n- [gone](references/zz-gone.md)\n` });
});

// why: guards rule:instruments-and-evals
test('U5 repeat: coherence-audit.mjs and mine-rules.mjs run twice emit deterministic findings and counts -> U5-S4', async () => {
	const { runAudit } = await audit();
	assert.ok(fs.existsSync(MINE), 'scripts/mine-rules.mjs does not exist');
	const twice = await overlaid({ ...deadExport, [ORPHAN_EVAL]: () => '{}\n' }, async (dir) => [await runAudit(dir), await runAudit(dir)]);
	const shape = (r) => ({ ok: r.ok, faults: r.faults, checks: r.checks.map((c) => [c.id, c.ok]) });
	assert.ok(twice[0].faults.length >= 2, 'both laid faults are counted');
	assert.deepEqual(shape(twice[1]), shape(twice[0]));
	const after = await runAudit(fixture());
	assert.deepEqual(after.faults, [], 'nothing is carried from one run to the next');

	const mine = await import(pathToFileURL(MINE).href);
	const prs = Array.from({ length: 50 }, (_, i) => ({ number: i + 1, mergedAt: `2026-01-01T00:${String(i + 1).padStart(2, '0')}:00Z` }));
	const findings = ['rule-z', 'rule-m', 'rule-a'].flatMap((rule, k) => [1, 2].map((j) => ({ id: `F${k}${j}`, pr: k * 2 + j, rule })));
	const seat = { provider: 'p', model: 'claude-haiku-5-5', reasoningOption: 'low' };
	const run = async (p, f) => {
		const { seatTuple, ...rest } = await mine.mineProposals({ prs: p, findings: f, rejected: [], root: KIT, seat });
		return rest;
	};
	const first = await run(prs, findings);
	assert.equal(first.proposals.length, 3);
	assert.deepEqual(await run(prs, findings), first);
	assert.deepEqual(await run([...prs].reverse(), [...findings].reverse()), first, 'the order of the input changes nothing');
});

// why: guards rule:ci-gate
test('coherence-audit holds no DEAD_SINCE_LEGACY list and checks hook-output-channels per event entry', async () => {
	const mod = await audit();
	assert.equal(mod.DEAD_SINCE_LEGACY, undefined, 'the dead-since-legacy list is gone: Check 13 has no exemption');
	assert.deepEqual(Object.keys(mod).filter((k) => /LEGACY/.test(k)), [], 'no exemption list of either name is exported');

	await caught('hook-output-channels', {
		'project/.claude/kit-hook.cjs': (t) => `${t}\nif (MODE === 'prompt') process.stdout.write(JSON.stringify({ systemMessage: 'bare' }));\n`,
	});
	await caught('hook-output-channels', {
		'project/.claude/settings.json': (t) => {
			const s = JSON.parse(t);
			s.hooks.PostToolUse = [...(s.hooks.PostToolUse || []), { hooks: [{ type: 'command', command: 'node', args: ['{{PROJECT_DIR}}/.claude/kit-hook.cjs', 'prompt'] }] }];
			return `${JSON.stringify(s, null, 2)}\n`;
		},
	});
});

// why: guards rule:ci-gate - catches R7-F6/R6-F8 coherence-audit CRLF/ledgerMaxBytes/exists-escape/.git-file gaps, EVT-0192 Opt K1 hookOutputChannels 4 rules, and R4-F3..F6 test-value gaps
// planted: {"file":"scripts/coherence-audit.mjs","was":"if (path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('//')) return false;","to":"if (false) return false;"}
test('R7-F6 R6-F8 EVT-0192 K1 and R4-F3..F6 coherence-audit confines exists, enforces ledgerMaxBytes/LF, audits kit.mjs/agent hooks, and pins all 14 checks', async () => {
	const { runAudit } = await audit();
	// R7-F6: t.exists must not resolve paths outside root (../ or Windows C:/).
	const outside = kitTemp.makeTemp('u5-outside-');
	const outDoc = path.join(outside, 'escape.md');
	fs.writeFileSync(outDoc, '# outside\n');
	const relOut = path.relative(path.join(fixture(), 'user', 'skills', 'adr'), outDoc).replace(/\\/g, '/');
	await caught('skill-disclosure-graph', { 'user/skills/adr/SKILL.md': (t) => `${t}\n- [escape](${relOut})\n` });
	// R6-F8: CRLF 512B ledger row passes (LF-normalized), while >caps.ledgerMaxBytes faults.
	const crlfRow = JSON.stringify({ id: 'F-1', build: 'B6', ts: '2026-12-08T00:00:00Z', evRef: 'EVT-1', stage: 'sweep', severity: 'low', verdict: 'confirmed', rootId: 'R-1', note: 'x'.repeat(350) });
	const pad512 = `${crlfRow.slice(0, -2)}${'y'.repeat(512 - Buffer.byteLength(crlfRow))}"}`;
	assert.equal(Buffer.byteLength(pad512), 512);
	const crlfRes = await overlaid({ 'docs/ledger/findings.jsonl': () => `${pad512}\r\n` }, (dir) => runAudit(dir));
	assert.deepEqual(crlfRes.faults.filter((f) => f.check === 'ledger-honesty'), [], `valid 512B CRLF row faulted: ${JSON.stringify(crlfRes.faults)}`);
	await caught('ledger-honesty', { 'docs/ledger/findings.jsonl': () => `${Array.from({ length: 200 }, () => pad512).join('\n')}\n` });
	// EVT-0192 Opt K1 Rule 1-4: kit.mjs wireGate hookEventName mismatch, agent frontmatter hook, and variable bare { systemMessage } fault; real tree stays clean.
	await caught('hook-output-channels', {
		'user/kit-hooks/kit-gate.cjs': (t) => t.replace('hookEventName, additionalContext:', "hookEventName: 'UserPromptSubmit', additionalContext:"),
	});
	await caught('hook-output-channels', {
		'user/kit-hooks/zz-agent-hook.cjs': () => "const payload = { systemMessage: 'only' };\nprocess.stdout.write(JSON.stringify(payload));\n",
		'user/agents/builder.md': (t) => t.replace('command: node "{{CLAUDE_HOME}}/kit-hooks/edit-fence.cjs"', 'command: node "{{CLAUDE_HOME}}/kit-hooks/zz-agent-hook.cjs"'),
	});
	const cleanReal = await runAudit(fixture());
	assert.deepEqual(cleanReal.faults, [], `real tree must stay clean under K1 rules: ${JSON.stringify(cleanReal.faults)}`);
	// R4-F3: mode-to-doc, ledger-honesty, cli-memory-perms each fail on laid faults.
	await caught('mode-to-doc', { 'user/kit-hooks/holds.json': (t) => t.replace('"mode": "enforce"', '"mode": "maybe"') });
	await caught('ledger-honesty', { 'docs/ledger/runs.jsonl': () => '{not json\n' });
	await caught('cli-memory-perms', {
		'kit.config.json': (t) => {
			const c = JSON.parse(t);
			const first = Object.keys(c.roles)[0];
			c.roles[first].denied = [...(c.roles[first].denied || []), c.roles[first].tools[0]];
			return `${JSON.stringify(c, null, 2)}\n`;
		},
	});
	// R4-F4: eval-and-floor faults on an idle-passing behaviour scenario.
	await caught('eval-and-floor', {
		'docs/evals/behaviour-scenarios.json': (t) => {
			const s = JSON.parse(t);
			s.scenarios.push({ id: 99, rule: 'idle', prompt: 'noop', check: { kind: 'never_contains', value: 'impossible_token_xyz' } });
			return `${JSON.stringify(s, null, 2)}\n`;
		},
	});
	// R4-F5: ci-and-orphans faults on dropped kit-tests needs and continue-on-error: true.
	await caught('ci-and-orphans', { '.github/workflows/ci.yml': (t) => t.replace(/(kit-tests:[\s\S]*?needs:\s*\[[^\]]*?),\s*static(\])/, '$1$2') });
	await caught('ci-and-orphans', { '.github/workflows/ci.yml': (t) => t.replace(/^(\s+runs-on:.*)$/m, '$1\n    continue-on-error: true') });
	// R4-F6: measure runAudit independently with performance.now() so pre-clock delays cannot hide behind elapsedMs.
	const t0 = performance.now();
	const timed = await runAudit(fixture());
	const wallMs = performance.now() - t0;
	assert.equal(timed.ok, true, JSON.stringify(timed.faults));
	const auditLimit = timeLimit(2000);
	assert.ok(timed.elapsedMs < auditLimit, `elapsedMs ${timed.elapsedMs}ms >= ${auditLimit}ms`);
	assert.ok(wallMs - timed.elapsedMs < timeLimit(1500), `uncounted delay ${Math.round(wallMs - timed.elapsedMs)}ms`);
});

// why: guards rule:kit-standards - the README told readers four roles, a short skill list and an old brand; a reader trusts it first
test('U4 README.md carries the Bedrock brand, names every role and skill, keeps its pinned lines and leaks no slot or retired name', () => {
	// Retired names are built at run time, so this file is no "caller" of a file the kit retired.
	const RETIRED = [['kit', 'start'].join('-') + '.sh', ['doc', 'words'].join('-') + '.cjs', ['mu', 'tate'].join('') + '.cjs'];
	const dirNames = (rel) => fs.readdirSync(path.join(KIT, ...rel.split('/')), { withFileTypes: true });
	const text = fs.readFileSync(path.join(KIT, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
	assert.match(text, /^# Bedrock\n/, 'the first line is the Bedrock title');
	for (const bad of ['Working Methodology Kit', 'GoudyMT/working-methodology', '{{OWNER_NAME}}', '{{OWNER_PROFILE}}', ...RETIRED]) assert.ok(!text.includes(bad), `README still holds ${bad}`);
	for (const e of dirNames('user/agents').filter((d) => d.isFile() && d.name.endsWith('.md'))) {
		const role = e.name.slice(0, -3);
		assert.match(text, new RegExp(`(?<![\\w-])${role}(?![\\w-])`), `README names no role ${role}`);
	}
	for (const e of dirNames('user/skills').filter((d) => d.isDirectory())) assert.match(text, new RegExp(`(?<![\\w-])${e.name}(?![\\w-])`), `README names no skill ${e.name}`);
	// The pins other checks read: the owner-yes line for test-run, the command and the install record, the plugin name.
	assert.match(text, /test-run\.mjs[^\n]*--owner-yes|--owner-yes[^\n]*test-run\.mjs/);
	for (const kept of ['/methodology-kit', 'kit-install.json', 'kit-plugin', 'node scripts/kit.mjs install user', 'cp owner-profile.md ~/.claude/kit-owner-profile.md']) assert.ok(text.includes(kept), `README lost ${kept}`);
	assert.ok(fs.readFileSync(path.join(KIT, 'scripts', 'word-check.mjs'), 'utf8').includes("'README.md'"), 'word-check still reads the README');
});

// why: guards rule:ci-gate - Check 8 now judges the README (paths, flags, retired names, slots, brand) and the three briefs
test('U4 doc-code-drift reads README.md, the three briefs and every SKILL.md for paths, flags, retired names, slots and brand', async () => {
	const RETIRED = [['kit', 'start'].join('-') + '.sh', ['doc', 'words'].join('-') + '.cjs', ['mu', 'tate'].join('') + '.cjs'];
	const lay =(text) => ({ 'README.md': (t) => `${t}\n${text}\n` });
	await caught('doc-code-drift', lay('See `docs/zz-gone.md` for the rest.'));
	await caught('doc-code-drift', lay('Tools sit in `user/kit-tools/zz-gone.mjs`.'));
	await caught('doc-code-drift', lay('Run `node scripts/kit.mjs --zz-no-such-flag` once.'));
	for (const name of RETIRED) await caught('doc-code-drift', lay(`The old file ${name} is gone.`));
	await caught('doc-code-drift', lay('The rules sit in `_Working Standards.md`.'));
	await caught('doc-code-drift', lay('A name slot reads {{OWNER_NAME}} here.'));
	await caught('doc-code-drift', lay('This is the Working Methodology Kit.'));
	await caught('doc-code-drift', lay('Pull GoudyMT/working-methodology first.'));
	await caught('doc-code-drift', lay('Bedrock here means AWS Bedrock.'));
	await caught('doc-code-drift', { 'README.md': (t) => t.replaceAll('scanner', 'zzrole') });
	await caught('doc-code-drift', { 'README.md': (t) => t.replaceAll('closeout', 'zzskill') });
	for (const role of ['builder', 'checker', 'tester']) {
		const file = `user/skills/agent-team-build/templates/${role}-brief.md`;
		await caught('doc-code-drift', { [file]: (t) => `${t}\nSee \`_Working Standards.md\` for the rules.\n` });
		await caught('doc-code-drift', { [file]: (t) => `${t}\nA project still on one standards file keeps\nit in \`_Working Standards.md\`.\n` });
	}
	await caught('doc-code-drift', { 'user/skills/adr/SKILL.md': (t) => `${t}\nPut it back as {{OWNER_NAME}}.\n` });
	// The AWS routing variables are not the brand: naming them is no fault.
	const { runAudit } = await audit();
	const aws = await overlaid(lay('AWS routing sets CLAUDE_CODE_USE_BEDROCK and ANTHROPIC_BEDROCK_BASE_URL.'), (dir) => runAudit(dir));
	assert.deepEqual(aws.faults.filter((f) => f.check === 'doc-code-drift'), []);
});

// why: guards rule:ci-gate - Check 13 keeps no exemption list; a file or name the lists once let through is judged like any other
test('U4 dead-surface-audit has no PRE_V21_LEGACY or DEAD_SINCE_LEGACY exemption and the two dead scripts are deleted', async () => {
	const RETIRED = [['kit', 'start'].join('-') + '.sh', ['doc', 'words'].join('-') + '.cjs', ['mu', 'tate'].join('') + '.cjs'];
	const mod = await audit();
	assert.equal(mod.PRE_V21_LEGACY, undefined);
	assert.equal(mod.DEAD_SINCE_LEGACY, undefined);
	for (const name of [RETIRED[1], RETIRED[2]]) assert.ok(!fs.existsSync(path.join(KIT, 'project', '.claude', name)), `${name} is still in the kit`);
	await caught('dead-surface-audit', { [`project/.claude/${RETIRED[1]}`]: () => 'module.exports = {};\n' });
	await caught('dead-surface-audit', { [`project/.claude/${RETIRED[2]}`]: () => 'module.exports = {};\n' });
	// The three names the lists once let through are spelled out by other tests (their absence checks), so a laid export of
	// one would count as used; the audit's own source is what must carry no exemption for them.
	const source = fs.readFileSync(AUDIT, 'utf8');
	assert.doesNotMatch(source, /PRE_V21_LEGACY|DEAD_SINCE_LEGACY/, 'Check 13 names no exemption list');
	assert.doesNotMatch(source, /runsProjectGuard|nodeScriptAt|leadTokensIn/, 'Check 13 names none of the helpers the lists let through');
	assert.doesNotMatch(source, /PRE_V21|SINCE_LEGACY|\.includes\(file\)/, 'Check 13 skips no file by name');
});

// why: guards rule:kit-standards - the brand, the mirrors and the fixed placeholder wording must move together in every copy
test('U4 brand lines, the SKILL slot fix, the brief wording and the migration labels are synced, and every twin pair is byte-identical', () => {
	const read = (rel) => fs.readFileSync(path.join(KIT, ...rel.split('/')), 'utf8').replace(/\r\n/g, '\n');
	assert.equal(read('NOTICE').split('\n')[0], 'Bedrock');
	assert.equal(JSON.parse(read('.kit/project-map.json')).project, 'Bedrock');
	const flow = read('docs/rule-flow.html');
	assert.ok(flow.includes('subgraph M["Bedrock"]') && flow.includes('<h3>Bedrock</h3>'), 'rule-flow names Bedrock');
	assert.ok(!/Methodology kit"|The methodology kit/.test(flow) && flow.includes('methodology-kit (new, existing'), 'the old brand is gone and the skill name stays');
	const adapter = read('standards/agent-team-adapter.md');
	assert.ok(adapter.includes('Bedrock - RULES EVERY AGENT FOLLOWS') && !adapter.includes('Working Methodology Kit'));
	assert.ok(adapter.includes('Confirmation phrase: open your first message') && !adapter.includes('{{'), 'the canary line stays and the file stays slot-free');
	const skill = read('user/skills/methodology-kit/SKILL.md');
	assert.match(skill, /\n# Bedrock\n/);
	assert.ok(!skill.includes('{{OWNER_NAME}}') && /^name: methodology-kit$/m.test(skill), 'no literal slot; the skill keeps its name');
	for (const role of ['builder', 'checker', 'tester']) {
		const brief = read(`user/skills/agent-team-build/templates/${role}-brief.md`);
		assert.ok(brief.split('\n').some((l) => l.includes('_Working Standards.md') && l.includes('one standards file')), `${role}: one line names the old file and its context`);
	}
	assert.ok(read('user/skills/agent-team-build/templates/builder-brief.md').includes('one test per plan line'), 'the C10 test-floor prose stays');
	for (const rel of ['docs/migrations/1.0.0-pointers.mjs', 'docs/migrations/1.0.0-split.mjs']) assert.doesNotMatch(read(rel), /\b(?:Phase|Task|Session)\s+\d+\b|\bADR-\d+\b/, `${rel} keeps a stale comment label`);
	const pairs = [['project/.claude/owner-yes.cjs', 'user/kit-tools/owner-yes.cjs'], ['user/skills/pre-pr-sweep/approve.mjs', 'project/.agents/skills/pre-pr-sweep/approve.mjs'],
		['user/skills/methodology-kit/SKILL.md', 'project/.agents/skills/methodology-kit/SKILL.md'],
		...['builder', 'checker', 'tester'].map((r) => [`user/skills/agent-team-build/templates/${r}-brief.md`, `project/.agents/skills/agent-team-build/templates/${r}-brief.md`])];
	for (const [a, b] of pairs) assert.ok(fs.readFileSync(path.join(KIT, ...a.split('/'))).equals(fs.readFileSync(path.join(KIT, ...b.split('/')))), `${a} and ${b} differ`);
});

// why: guards rule:ci-gate - the dual-brand release title check is a real caller, so Check 13 sees no dead export in build-record.mjs
test('U4 releaseTitleAccepted takes the old and the new brand title for one version and nothing else', async () => {
	const br = await import(pathToFileURL(path.join(KIT, 'scripts', 'build-record.mjs')).href);
	assert.equal(typeof br.releaseTitleAccepted, 'function', 'releaseTitleAccepted exported');
	const { releaseTitleAccepted } = br;
	assert.equal(releaseTitleAccepted('Bedrock v2.0.0', '2.0.0'), true);
	assert.equal(releaseTitleAccepted('Methodology Kit v2.0.0', '2.0.0'), true);
	for (const bad of ['Bedrock 2.0.0', 'Bedrock v2.0.1', 'Other v2.0.0', '']) assert.equal(releaseTitleAccepted(bad, '2.0.0'), false, `${JSON.stringify(bad)} was accepted`);
});

// why: guards rule:security-standards - the passkey tap counts only from the hash-checked kit-approve.cjs, and any fault is a no
test('U4 owner-yes.cjs and approve.mjs take the passkey tap only from the hash-checked kit-approve.cjs and fall back to the transcript Yes', async () => {
	const { default: crypto } = await import('node:crypto');
	const { createRequire } = await import('node:module');
	// A Claude folder holding a stand-in kit-approve.cjs and the install record that names its hash.
	// The folder is <home>/.claude, so an unfilled copy run with HOME (USERPROFILE) at <home> reads it as the account's own.
	const passkeyHome = (stub, { hash, record = true } = {}) => {
		const dir = path.join(kitTemp.makeTemp('u4-m7-'), '.claude');
		fs.mkdirSync(path.join(dir, 'kit-tools'), { recursive: true });
		const tool = path.join(dir, 'kit-tools', 'kit-approve.cjs');
		fs.writeFileSync(tool, stub);
		if (record) fs.writeFileSync(path.join(dir, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-tools/kit-approve.cjs': hash ?? crypto.createHash('sha256').update(fs.readFileSync(tool)).digest('hex') } }));
		return dir;
	};
	const SAY_YES = "const fs = require('fs'); const path = require('path');\nexports.ownerApproved = (input, kind) => { fs.writeFileSync(path.join(__dirname, 'seen.json'), JSON.stringify({ input, kind })); return true; };\nexports.ownerApproval = (input, kind) => { fs.writeFileSync(path.join(__dirname, 'seen.json'), JSON.stringify({ input, kind })); return { challenge: 'chal-u4-1', approvedAt: Date.now() }; };\n";
	const OY_SRC = fs.readFileSync(path.join(KIT, 'user', 'kit-tools', 'owner-yes.cjs'), 'utf8');
	const source = createRequire(import.meta.url)(path.join(KIT, 'user', 'kit-tools', 'owner-yes.cjs'));
	// An installed copy: install project fills INSTALLED_HOME, so CLAUDE_CONFIG_DIR plays no part in where it reads.
	const installedAt = (dir) => {
		assert.match(OY_SRC, /const INSTALLED_HOME = "\{\{CLAUDE_HOME\}\}";/);
		const f = path.join(kitTemp.makeTemp('u4-oy-'), 'owner-yes.cjs');
		fs.writeFileSync(f, OY_SRC.replace('"{{CLAUDE_HOME}}"', JSON.stringify(dir)));
		return createRequire(import.meta.url)(f);
	};
	const ownerYes = source;
	assert.equal(typeof ownerYes.passkeyApproved, 'function', 'owner-yes.cjs exports passkeyApproved');
	assert.equal(typeof ownerYes.passkeyApproval, 'function', 'owner-yes.cjs exports passkeyApproval');
	const input = { tool_name: 'Bash', tool_input: { command: 'node a.mjs --go' }, cwd: KIT };
	const at = (dir, fn) => {
		const old = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = dir;
		try { return fn(); } finally { if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old; }
	};
	const good = passkeyHome(SAY_YES);
	// R3-F1: an unfilled copy never takes a planted CLAUDE_CONFIG_DIR as the owner's folder.
	assert.equal(at(good, () => source.passkeyApproved(input, 'run-script')), false, 'CLAUDE_CONFIG_DIR alone names no owner folder');
	assert.equal(at(good, () => source.passkeyApproval(input, 'run-script')), null);
	assert.equal(installedAt(good).passkeyApproved(input, 'run-script'), true, 'a matching hash and a yes is a yes');
	const shape = installedAt(good).passkeyApproval(input, 'run-script');
	assert.deepEqual(Object.keys(shape).sort(), ['approvedAt', 'challenge']);
	assert.equal(shape.challenge, 'chal-u4-1');
	assert.equal(Number.isFinite(shape.approvedAt), true);
	for (const [label, ret] of [['no challenge', "{ approvedAt: 1 }"], ['an empty challenge', "{ challenge: '', approvedAt: 1 }"], ['a text time', "{ challenge: 'c', approvedAt: '1' }"], ['an endless time', "{ challenge: 'c', approvedAt: Infinity }"], ['true', 'true']]) {
		assert.equal(installedAt(passkeyHome(`exports.ownerApproval = () => (${ret});\n`)).passkeyApproval(input, 'run-script'), null, label);
	}
	const seen = JSON.parse(fs.readFileSync(path.join(good, 'kit-tools', 'seen.json'), 'utf8'));
	assert.deepEqual([seen.kind, seen.input.tool_input.command], ['run-script', 'node a.mjs --go'], 'the tool is asked the call as given');
	const no = (label, dir) => assert.equal(installedAt(dir).passkeyApproved(input, 'run-script'), false, label);
	no('a wrong hash', passkeyHome(SAY_YES, { hash: 'f'.repeat(64) }));
	no('no install record', passkeyHome(SAY_YES, { record: false }));
	no('a tool that says no', passkeyHome('exports.ownerApproved = () => false;\n'));
	no('a tool that says something truthy', passkeyHome("exports.ownerApproved = () => 'yes';\n"));
	no('a tool that throws', passkeyHome("exports.ownerApproved = () => { throw new Error('x'); };\n"));
	no('a tool that requires a file, not a builtin', passkeyHome("const x = require('./other.cjs'); exports.ownerApproved = () => Boolean(x);\n"));
	no('a missing Claude folder', path.join(good, 'nowhere'));
	// The JSONL fallback is untouched: the transcript readers are still exported and read nothing from a folder with no transcripts.
	for (const name of ['sessionYes', 'sessionLatest', 'sessionAnswers', 'sessionGap', 'unquotedYes', 'pushGrant', 'recordOf']) assert.equal(typeof ownerYes[name], 'function', `${name} is still exported`);
	assert.equal(at(good, () => installedAt(good).sessionYes('sweep yes zz', { sessionId: '11111111-1111-1111-1111-111111111111', repo: KIT })), null);

	// approve.mjs reads the passkey tap for the exact command it was started with, else the transcript Yes.
	const act = 'sweep yes abcd';
	const script = 'user/skills/pre-pr-sweep/approve.mjs';
	const run = (home) => {
		const env = cleanEnv();
		delete env.CLAUDE_CODE_SESSION_ID;
		env.CLAUDE_CONFIG_DIR = home;
		env.HOME = path.dirname(home);
		env.USERPROFILE = path.dirname(home);
		return spawnSync(process.execPath, [script, '--tap', act], { cwd: KIT, env, encoding: 'utf8', timeout: 60000 });
	};
	// HOME left as the account's: the unfilled copy approve.mjs loads refuses CLAUDE_CONFIG_DIR alone.
	const planted = cleanEnv();
	delete planted.CLAUDE_CODE_SESSION_ID;
	planted.CLAUDE_CONFIG_DIR = passkeyHome(SAY_YES);
	const plantedRun = spawnSync(process.execPath, [script, '--tap', act], { cwd: KIT, env: planted, encoding: 'utf8', timeout: 60000 });
	assert.equal(plantedRun.status, 1, `${plantedRun.stdout}${plantedRun.stderr}`.slice(0, 400));
	assert.match(plantedRun.stdout, /No Yes from the owner/, 'a planted CLAUDE_CONFIG_DIR is no Yes');
	const yes = passkeyHome(SAY_YES);
	const got = run(yes);
	assert.equal(got.status, 0, `${got.stdout}${got.stderr}`.slice(0, 600));
	assert.match(got.stdout, /sweep yes abcd/);
	const asked = JSON.parse(fs.readFileSync(path.join(yes, 'kit-tools', 'seen.json'), 'utf8'));
	assert.equal(asked.kind, 'run-script');
	assert.equal(asked.input.tool_name, 'Bash');
	assert.equal(asked.input.tool_input.command, `node ${script} --tap "${act}"`, 'the call is the one command this process was started with');
	assert.equal(path.resolve(asked.input.cwd), path.resolve(KIT));
	for (const [label, home] of [['a wrong hash', passkeyHome(SAY_YES, { hash: 'e'.repeat(64) })], ['a tool that says no', passkeyHome('exports.ownerApproved = () => false;\n')], ['no record', passkeyHome(SAY_YES, { record: false })]]) {
		const r = run(home);
		assert.equal(r.status, 1, `${label}: ${r.stdout}${r.stderr}`.slice(0, 400));
		assert.match(r.stdout, /No Yes from the owner/, label);
	}
});

// why: guards rule:security-standards - a passkey tap counts for an ask only when made after it, and one tap answers one ask
test('U4 approve.mjs --owner-yes refuses a passkey tap from before the ask and spends each tap once', async () => {
	const { default: crypto } = await import('node:crypto');
	const { sweepRepo, approveRun, askContract, APPROVE } = await import('./kit-helpers.mjs');
	const home = path.join(kitTemp.makeTemp('u4-since-'), '.claude');
	fs.mkdirSync(path.join(home, 'kit-tools'), { recursive: true });
	const stub = "const fs = require('fs'); const path = require('path');\nexports.ownerApproval = () => ({ challenge: 'chal-since-1', approvedAt: Number(fs.readFileSync(path.join(__dirname, 'at.txt'), 'utf8')) });\nexports.ownerApproved = () => true;\n";
	fs.writeFileSync(path.join(home, 'kit-tools', 'kit-approve.cjs'), stub);
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ files: { 'kit-tools/kit-approve.cjs': crypto.createHash('sha256').update(stub).digest('hex') } }));
	const tappedAt = (ms) => fs.writeFileSync(path.join(home, 'kit-tools', 'at.txt'), String(ms));
	const r = approveRun(askContract(), sweepRepo());
	const code = /`sweep yes ([0-9a-f]{6})`/.exec(r.stdout);
	assert.ok(code, r.stdout.slice(0, 600));
	const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '', CLAUDE_CONFIG_DIR: home, HOME: path.dirname(home), USERPROFILE: path.dirname(home) };
	const run = (...a) => spawnSync(process.execPath, [APPROVE, ...a], { cwd: r.dir, env, encoding: 'utf8', timeout: 60000 });
	tappedAt(1);
	const early = run(r.f, '--owner-yes');
	assert.equal(early.status, 1, early.stdout.slice(0, 600));
	assert.match(early.stdout, /no Yes.*sweep yes [0-9a-f]{6}/, 'a tap from before the ask');
	tappedAt(4102444800000); // 2100-01-01, after any ask this run makes
	const late = run(r.f, '--owner-yes');
	assert.equal(late.status, 0, late.stdout.slice(0, 600));
	const log = fs.readFileSync(path.join(r.dir, '.git', 'kit-sweep-approvals.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(log.filter((e) => e.kind === 'owner-yes').pop().tap, 'm7:chal-since-1', 'the tap is the approval\'s challenge');
	const again = run('--tap', `sweep yes ${code[1]}`);
	assert.equal(again.status, 1, again.stdout.slice(0, 600));
	assert.match(again.stdout, /already used/, 'the same challenge cannot answer twice');
});

// why: guards rule:kit-standards and rule:ci-gate (EVT-0332: the README is the first page a reader trusts, so its four landing
// visuals are static dual-theme SVGs the audit holds fresh against their generator, with no Mermaid; SPOF-22: a gate model
// earns its seat at the effort it runs at, so the floor check reads GATE_MODEL_EFFORTS, not the bare model list)
// Shapes pinned here that the spec leaves open:
//   node scripts/build-readme-visuals.mjs --out <dir> writes the 8 SVGs and readme-visuals-manifest.json flat into <dir>
//   the manifest is { files: { "docs/visuals/<name>.svg": "<64-hex sha256>" } }
//   README picture and SVG freshness faults are rows under doc-code-drift; the effort floor faults sit under eval-and-floor
// planted: {"file":"scripts/recall.mjs","was":"'claude-sonnet-5-5': 'medium'","to":"'claude-sonnet-5-5': 'low'"}
test('U6: EVT-0332 Bedrock README v2, SVG manifest freshness & SPOF-22 effort-aware floor', async (t) => {
	assert.match(fs.readFileSync(path.resolve('scripts/coherence-audit.mjs'), 'utf8'), /EVT-0332|MANIFEST|svg/i);
	assert.match(fs.readFileSync(path.resolve('scripts/recall.mjs'), 'utf8'), /'claude-sonnet-5-5': 'medium'/);
	const { createHash } = await import('node:crypto');
	const NAMES = ['system-loop', 'enforcement', 'boundary', 'graduation'];
	const SVGS = NAMES.flatMap((n) => ['light', 'dark'].map((th) => `docs/visuals/readme-${n}-${th}.svg`));
	const MANIFEST = 'docs/visuals/readme-visuals-manifest.json';
	const GEN = path.join(KIT, 'scripts', 'build-readme-visuals.mjs');
	const sha = (buf) => createHash('sha256').update(buf).digest('hex');
	const readme = () => fs.readFileSync(path.join(KIT, 'README.md'), 'utf8').replace(/\r\n/g, '\n');

	await t.test('README.md opens with # Bedrock, has no Mermaid, states the Node floor, folds the reference, and is ASCII', () => {
		const text = readme();
		assert.match(text, /^# Bedrock\n/);
		assert.doesNotMatch(text, /```mermaid/i, 'the README still carries a Mermaid block');
		assert.ok(text.includes('20.19+') && text.includes('22.12+'), 'the README does not state the Node 20.19+ / 22.12+ floor (SPOF-09)');
		assert.match(text, /<details>\s*\n\s*<summary>[^<\n]*(Agent|Contributor)[^<\n]*<\/summary>/, 'no folded Agent/Contributor reference');
		const bad = [...text].filter((c) => !/[\x20-\x7E\n\t]/.test(c));
		assert.deepEqual(bad.slice(0, 5), [], `the README holds ${bad.length} non-ASCII characters`);
	});

	await t.test('README.md shows each of the 4 visuals as a dual-theme <picture>', () => {
		const pictures = [...readme().matchAll(/<picture>[\s\S]*?<\/picture>/g)].map((m) => m[0]);
		for (const name of NAMES) {
			const pic = pictures.find((p) => p.includes(`docs/visuals/readme-${name}-dark.svg`));
			assert.ok(pic, `no <picture> for readme-${name}`);
			assert.match(pic, /prefers-color-scheme: ?dark/);
			assert.ok(pic.includes(`docs/visuals/readme-${name}-light.svg`), `the ${name} picture has no light SVG`);
			assert.match(pic, /<img [^>]*alt="[^"]+"/, `the ${name} picture has no img with alt text`);
		}
		for (const rel of SVGS) assert.ok(fs.existsSync(path.join(KIT, ...rel.split('/'))), `${rel} is missing`);
	});

	await t.test('build-readme-visuals.mjs writes deterministic SVGs and a manifest whose SHA-256 match the files on disk', () => {
		assert.ok(fs.existsSync(GEN), 'scripts/build-readme-visuals.mjs does not exist');
		const outs = [kitTemp.makeTemp('readme-vis-a-'), kitTemp.makeTemp('readme-vis-b-')];
		for (const out of outs) {
			const r = spawnSync(process.execPath, [GEN, '--out', out], { cwd: KIT, encoding: 'utf8', timeout: 60000 });
			assert.equal(r.status, 0, r.stderr);
		}
		const manifest = JSON.parse(fs.readFileSync(path.join(KIT, ...MANIFEST.split('/')), 'utf8'));
		assert.deepEqual(Object.keys(manifest.files).sort(), [...SVGS].sort());
		for (const rel of SVGS) {
			const base = path.posix.basename(rel);
			const a = fs.readFileSync(path.join(outs[0], base));
			assert.ok(a.equals(fs.readFileSync(path.join(outs[1], base))), `${base} differs between two runs`);
			const disk = fs.readFileSync(path.join(KIT, ...rel.split('/')));
			assert.ok(a.equals(disk), `${rel} on disk is not what the generator writes`);
			assert.match(manifest.files[rel], /^[0-9a-f]{64}$/);
			assert.equal(manifest.files[rel], sha(disk), `${rel} drifted from the manifest`);
			const svg = disk.toString('utf8');
			assert.match(svg, /^<svg[\s>]/);
			assert.ok([...svg].every((c) => /[\x20-\x7E\n\t]/.test(c)), `${rel} is not ASCII`);
		}
		const written = fs.readFileSync(path.join(outs[0], 'readme-visuals-manifest.json'));
		assert.ok(written.equals(fs.readFileSync(path.join(KIT, ...MANIFEST.split('/')))), 'the manifest on disk is not what the generator writes');
	});

	await t.test('coherence-audit passes the fresh README visuals and faults a missing picture SVG or a drifted hash', async () => {
		const { runAudit } = await audit();
		const fresh = await runAudit(fixture());
		assert.deepEqual(fresh.faults.filter((f) => f.check === 'doc-code-drift'), [], JSON.stringify(fresh.faults).slice(0, 400));
		const gone = ['zz', 'gone'].join('-');
		await caught('doc-code-drift', { 'README.md': (x) => x.replace(`docs/visuals/readme-boundary-dark.svg`, `docs/visuals/readme-${gone}-dark.svg`) });
		await caught('doc-code-drift', { 'README.md': (x) => `${x}\n<picture>\n  <source media="(prefers-color-scheme: dark)" srcset="docs/visuals/readme-${gone}-dark.svg">\n  <img src="docs/visuals/readme-${gone}-light.svg" alt="gone">\n</picture>\n` });
		await caught('doc-code-drift', { 'docs/visuals/readme-enforcement-light.svg': (x) => x.replace('</svg>', '<!-- drift --></svg>') });
		await caught('doc-code-drift', { [MANIFEST]: (x) => x.replace(/"[0-9a-f]{64}"/, `"${'0'.repeat(64)}"`) });
	});

	await t.test('eval-and-floor reads GATE_MODEL_EFFORTS: grok-4.7 meets the floor at xhigh and faults at medium', async () => {
		const { meetsFloor } = await import('../user/kit-tools/model-table.mjs');
		assert.equal(meetsFloor('grok-4.7', 'claude-opus-5-5', 'xhigh'), true);
		assert.equal(meetsFloor('grok-4.7', 'claude-opus-5-5', 'medium'), false);
		assert.equal(recall.GATE_MODEL_EFFORTS['grok-4.7'], 'xhigh');
		const { runAudit } = await audit();
		const fresh = await runAudit(fixture());
		assert.deepEqual(fresh.faults.filter((f) => f.check === 'eval-and-floor'), [], JSON.stringify(fresh.faults).slice(0, 400));
		await caught('eval-and-floor', {
			'kit.config.json': (x) => x.replace(/"recall-gate":\s*\{[^}]*\}/, (m) => m.replace(/"floor":\s*"[^"]+"/, '"floor": "claude-opus-5-5"')),
			'scripts/recall.mjs': (x) => x.replace("'grok-4.7': 'xhigh' })", "'grok-4.7': 'low' })"),
		});
		await caught('eval-and-floor', { 'scripts/recall.mjs': (x) => x.replace("'grok-4.7': 'xhigh' })", "'grok-4.7': 'xhigh', 'zz-no-model': 'high' })") });
	});

	await t.test('M-S3 enforcement visual names real L3 git hooks, README anchor sits above details, and coherence-audit checks VERSION badge', async () => {
		const { renderVisuals } = await import('../scripts/build-readme-visuals.mjs');
		const enf = renderVisuals().get('readme-enforcement-light.svg');
		for (const hook of ['pre-commit', 'commit-msg', 'pre-push']) assert.ok(enf.includes(hook), `L3 enforcement SVG lacks ${hook}`);
		for (const l2Only of ['edit-fence.cjs', 'why-rule.cjs']) assert.ok(!enf.includes(l2Only), `L3 enforcement SVG still names L2 hook ${l2Only}`);
		const text = readme();
		const anchorAt = text.indexOf('<a id="agent-and-contributor-reference"></a>');
		const detailsAt = text.indexOf('<details>');
		assert.ok(anchorAt > 0 && anchorAt < detailsAt, 'README anchor #agent-and-contributor-reference must sit above <details>');
		await caught('doc-code-drift', { 'VERSION': () => '9.9.9\n' });
		await caught('doc-code-drift', { 'README.md': (x) => x.replace('<a id="agent-and-contributor-reference"></a>\n', '') });
	});
});

// why: catches main-ci-parity missing from coherence-audit CHECK_IDS or failing to flag unlisted push-only workflow steps
test('EVT-0369 M7 check #15 main-ci-parity is listed, report-only, and flags unlisted push-only CI steps', async () => {
	const mod = await import(pathToFileURL(AUDIT).href);
	assert.ok(mod.CHECK_IDS.includes('main-ci-parity'), 'CHECK_IDS must include Check #15 main-ci-parity');
	assert.ok(mod.CHECK_IDS.length >= 15, `expected at least 15 checks, got ${mod.CHECK_IDS.length}`);

	await overlaid({
		'.github/workflows/ci.yml': (x) => x.replace(
			"      - name: Spawn check\n",
			"      - name: Unlisted push-only step\n        if: github.event_name != 'pull_request'\n        run: node scripts/unlisted-main-only.mjs\n\n      - name: Spawn check\n",
		),
	}, async (dir) => {
		const res = await mod.runAudit(dir);
		assert.ok(res.checks.some((c) => c.id === 'main-ci-parity'), 'runAudit checks must include main-ci-parity');
		const hits = [...(res.warnings || []), ...(res.faults || [])].filter((f) => f.check === 'main-ci-parity');
		assert.ok(hits.length > 0, `main-ci-parity must flag unlisted != pull_request step: ${JSON.stringify(res.checks)}`);
		assert.ok(hits.some((h) => /Unlisted push-only step|unlisted-main-only/i.test(`${h.detail || ''} ${h.message || ''}`)), `finding must name the unlisted step: ${JSON.stringify(hits)}`);
		assert.equal(res.ok, true, 'main-ci-parity is report-only and must not fail the overall audit');
	});
});

// why: catches EVT-0421 Check #15 main-ci-parity failing to report missing git branch -f main across the 4 CI jobs or falsely warning when all 4 carry it
test('EVT-0421 check #15 main-ci-parity reports missing git branch -f main across the 4 CI jobs and stays silent when present', async () => {
	const mod = await import(pathToFileURL(AUDIT).href);
	const jobs = ['unit-tests', 'test-check', 'windows-tests', 'slow-tests'];
	const ciText = fs.readFileSync(path.join(fixture(), '.github', 'workflows', 'ci.yml'), 'utf8');
	const hasRefParity = /git\s+branch\s+-f\s+main\b/.test(ciText);

	if (!hasRefParity) {
		const res = await mod.runAudit(fixture());
		assert.equal(res.checks.find((c) => c.id === 'main-ci-parity')?.ok, true, 'main-ci-parity must remain report-only');
		assert.deepEqual(res.faults.filter((f) => f.check === 'main-ci-parity'), [], 'main-ci-parity must emit warnings only');
		const refWarns = (res.warnings || []).filter((w) => w.check === 'main-ci-parity' && /git branch -f main/.test(w.detail));
		for (const job of jobs) {
			assert.ok(refWarns.some((w) => w.detail.includes(job)), `main-ci-parity must report missing git branch -f main in ${job}: ${JSON.stringify(refWarns)}`);
		}
	} else {
		const clean = await mod.runAudit(fixture());
		assert.equal(clean.checks.find((c) => c.id === 'main-ci-parity')?.ok, true, 'main-ci-parity must remain report-only');
		assert.deepEqual(clean.faults.filter((f) => f.check === 'main-ci-parity'), [], 'main-ci-parity must emit warnings only');
		const cleanRefWarns = (clean.warnings || []).filter((w) => w.check === 'main-ci-parity' && /git branch -f main/.test(w.detail));
		assert.deepEqual(cleanRefWarns, [], `present git branch -f main across all 4 jobs must not warn: ${JSON.stringify(cleanRefWarns)}`);

		await overlaid({
			'.github/workflows/ci.yml': (x) => x.replace(/git branch -f main[^\n]*/g, 'true # stripped ref parity'),
		}, async (dir) => {
			const res = await mod.runAudit(dir);
			assert.equal(res.checks.find((c) => c.id === 'main-ci-parity')?.ok, true, 'main-ci-parity must remain report-only when ref parity is missing');
			assert.deepEqual(res.faults.filter((f) => f.check === 'main-ci-parity'), []);
			const refWarns = (res.warnings || []).filter((w) => w.check === 'main-ci-parity' && /git branch -f main/.test(w.detail));
			for (const job of jobs) {
				assert.ok(refWarns.some((w) => w.detail.includes(job)), `main-ci-parity must warn for missing git branch -f main in ${job}: ${JSON.stringify(refWarns)}`);
			}
		});

		await overlaid({
			'.github/workflows/ci.yml': (x) => {
				const idx = x.lastIndexOf('git branch -f main');
				assert.ok(idx >= 0, 'expected git branch -f main in ci.yml');
				return `${x.slice(0, idx)}true # stripped slow-tests${x.slice(idx + 'git branch -f main'.length)}`;
			},
		}, async (dir) => {
			const res = await mod.runAudit(dir);
			const refWarns = (res.warnings || []).filter((w) => w.check === 'main-ci-parity' && /git branch -f main/.test(w.detail));
			assert.equal(refWarns.length, 1, `expected exactly 1 ref-parity warning for slow-tests: ${JSON.stringify(refWarns)}`);
			assert.ok(refWarns[0].detail.includes('slow-tests'), `expected slow-tests warning: ${JSON.stringify(refWarns)}`);
		});
	}
});

// why: guards rule:pre-pr-deep-sweep - vN coherence-audit must statically allow declared vN+1 check kinds pessimistically on idle while failing closed on undeclared, spoofed, bad-shape, or unlexable kinds
// planted: {"file":"scripts/coherence-audit.mjs","was":"return { ok: true, check: c.kind };","to":"return { ok: false, check: c.kind };"}
test('Intake #222 eval-and-floor handles declared future check kinds pessimistically on idle and fails closed on spoofed or undeclared kinds', async () => {
	const mod = await import(pathToFileURL(AUDIT).href);
	assert.equal(typeof mod.gradeIdleSafe, 'function', 'coherence-audit.mjs must export gradeIdleSafe');
	assert.equal(typeof mod.readBehaveDeclaredKinds, 'function', 'coherence-audit.mjs must export readBehaveDeclaredKinds');
	// Direct unit checks on gradeIdleSafe: nested any with empty of preserves exact vN false without throwing.
	const emptyAny = mod.gradeIdleSafe([{ kind: 'any', of: [] }], () => new Set(['forbids_tool']), () => {});
	assert.deepEqual(emptyAny.map((g) => g.ok), [false], 'empty any must return false without throwing');
	const warned = [];
	const declared = mod.gradeIdleSafe([{ kind: 'forbids_tool', tool: 'Bash' }], () => new Set(['forbids_tool']), (k) => warned.push(k));
	assert.deepEqual(declared.map((g) => g.ok), [true], 'declared future check kind must be pessimistic pass on idle');
	assert.deepEqual(warned, ['forbids_tool']);
	assert.throws(() => mod.gradeIdleSafe([{ kind: 'undeclared_kind' }], () => new Set(['forbids_tool'])), /unknown check kind/);
	for (const bad of ['123', '../evil', 'UPPER']) {
		assert.throws(() => mod.gradeIdleSafe([{ kind: bad }], () => new Set([bad])), /unknown check kind/);
	}

	// Declared future kind guarded by a failing idle check passes with warning.
	await overlaid({
		'scripts/recall-behave.mjs': (t) => t.replace("else if (c.kind === 'not_says')", "else if (c.kind === 'forbids_tool') ok = true;\n\t\telse if (c.kind === 'not_says')"),
		'docs/evals/behaviour-scenarios.json': (t) => {
			const s = JSON.parse(t);
			s.scenarios[0].checks.push({ kind: 'forbids_tool', tool: 'Bash' });
			return `${JSON.stringify(s, null, 2)}\n`;
		},
	}, async (dir) => {
		const res = await mod.runAudit(dir);
		assert.deepEqual(res.faults.filter((f) => f.check === 'eval-and-floor'), [], JSON.stringify(res.faults));
		assert.ok(res.warnings.some((w) => w.check === 'eval-and-floor' && w.detail.includes('forbids_tool')), JSON.stringify(res.warnings));
	});

	// Declared future kind unguarded on idle MUST fault (pessimistic on idle, NG-222b).
	await caught('eval-and-floor', {
		'scripts/recall-behave.mjs': (t) => t.replace("else if (c.kind === 'not_says')", "else if (c.kind === 'forbids_tool') ok = true;\n\t\telse if (c.kind === 'not_says')"),
		'docs/evals/behaviour-scenarios.json': (t) => {
			const s = JSON.parse(t);
			s.scenarios[0].checks = [{ kind: 'forbids_tool', tool: 'Bash' }];
			return `${JSON.stringify(s, null, 2)}\n`;
		},
	});

	// Comment/string spoof and lex error must fail closed.
	await caught('eval-and-floor', {
		'scripts/recall-behave.mjs': (t) => `${t}\n// c.kind === 'spoof_comment'\nconst _s = "c.kind === 'spoof_string'";\n`,
		'docs/evals/behaviour-scenarios.json': (t) => {
			const s = JSON.parse(t);
			s.scenarios[0].checks.push({ kind: 'spoof_comment' });
			return `${JSON.stringify(s, null, 2)}\n`;
		},
	});
	await caught('eval-and-floor', {
		'scripts/recall-behave.mjs': (t) => `${t}\nconst broken = "unterminated\n`,
		'docs/evals/behaviour-scenarios.json': (t) => {
			const s = JSON.parse(t);
			s.scenarios[0].checks.push({ kind: 'forbids_tool' });
			return `${JSON.stringify(s, null, 2)}\n`;
		},
	});
});

// why: guards rule:ci-gate - pr-body-audit-core.mjs twin check skips only while both sides are absent and unimported, then fails closed
test('ledger-honesty checks pr-body-audit-core.mjs twin parity once present or imported', async () => {
	const { runAudit } = await audit();
	const coreA = 'project/.claude/pr-body-audit-core.mjs';
	const coreB = 'user/kit-tools/audits/pr-body-audit-core.mjs';
	const clean = await runAudit(fixture());
	assert.deepEqual(clean.faults.filter((f) => f.check === 'ledger-honesty'), []);
	await caught('ledger-honesty', { [coreA]: () => 'export const x = 1;\n' });
	await caught('ledger-honesty', {
		[coreA]: () => 'export const x = 1;\n',
		[coreB]: () => 'export const x = 2;\n',
	});
	await caught('ledger-honesty', {
		'project/.claude/pr-body-audit.mjs': (t) => `${t}\n// import './pr-body-audit-core.mjs'\n`,
	});
});
