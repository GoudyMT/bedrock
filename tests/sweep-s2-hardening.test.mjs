// Sweep Fix Lane S2 (Quota Freedom v2.1.0): the pre-push core path (R1-F1), a same-repo pushurl judged as a rewrite
// (R8-F5), complete outage receipts and the live pool from the git folder only (R2-F5), degraded seats held to the live
// pool (R2-F6), the effort policy's blank, conflicting and unclassed spawns (R2-F7), CI rounds and measured failures
// counted once per CI run and per line of work (R8-F6, R2-F8), the additive recall latch (R1-F2) and the iterative
// model-id suffix strip (R8-F8). Each module is loaded inside its test, so a missing export fails that test alone.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const WIN = process.platform === 'win32';
const SID = '0aaaaaaa-1bbb-2ccc-3ddd-4eeeeeeeeeee';
const MARK = '@@S2@@';
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const pool = (t4 = {}, t3 = {}) => ({ tier4ModelsByFamily: t4, tier3ModelsByFamily: t3 });
const TWO_LIVE = pool({ google: ['gemini-4-carbon'] }, { xai: ['grok-4.7'] });
const THREE_LIVE = pool({ google: ['gemini-4-carbon'] }, { xai: ['grok-4.7'], openai: ['gpt-5.4'] });
// A git with no global or system settings, so the machine's own config never decides a transport case.
const EMPTY_GLOBAL = path.join(kitTemp.makeTemp('s2-gitcfg-'), 'empty.gitconfig');
fs.writeFileSync(EMPTY_GLOBAL, '');
const cleanGit = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: EMPTY_GLOBAL };
const gitIn = (dir) => (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', env: { ...process.env, ...cleanGit } });
function repoWithCommit(prefix) {
	const dir = kitTemp.makeTemp(prefix);
	const g = gitIn(dir);
	assert.equal(g('init', '-q', '-b', 'main').status, 0);
	fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
	g('add', '-A');
	assert.equal(g('commit', '-qm', 'base').status, 0);
	const head = g('rev-parse', 'HEAD').stdout.trim();
	const common = path.resolve(dir, g('rev-parse', '--git-common-dir').stdout.trim());
	return { dir, g, head, common };
}

// why: guards rule:outward-acts (R1-F1: a caller that sets CLAUDE_CONFIG_DIR or HOME would hand the push check a core of its own)
// planted: {"invariant":"the project pre-push resolves spof20-core.cjs from the kit source or the launcher's pinned kit-guard run copy only"}
test('S2 H3 project pre-push loads spof20-core.cjs from the kit source or the install-pinned Claude folder, never CLAUDE_CONFIG_DIR or HOME', () => {
	const text = fs.readFileSync(path.resolve('project/.githooks/pre-push'), 'utf8');
	assert.doesNotMatch(text, /\$\{CLAUDE_CONFIG_DIR|\$CLAUDE_CONFIG_DIR|\$HOME\/\.claude|\$\{HOME\}/, 'no core path from a variable a caller sets'); // pin: 1
	assert.match(text, /\*\/kit-guard\/\*\/run\/\*\)/, 'the launcher run copy case');
	assert.match(text, /\$up\/\.\.\/\.\.\/\.\.\/\.\.\/kit-tools\/spof20-core\.cjs/, 'the pinned Claude folder, four folders above the run copy');
	const root = fs.readFileSync(path.resolve('.githooks/pre-push'), 'utf8');
	assert.doesNotMatch(root, /CLAUDE_CONFIG_DIR|\$HOME\/\.claude/, "the kit's own pre-push names no caller-set folder either");
});

// why: guards rule:outward-acts (R8-F5: a pushurl other than the url moves the push as an insteadOf rewrite does)
// planted: {"invariant":"a pushurl that differs from the url passes only for the same canonical repo over a clean transport"}
test('S2 H4 spof20 checkPushInsteadOf judges a pushurl unlike the url as a rewrite: same repo and a clean transport only', () => {
	const spof20File = path.resolve('user/kit-tools/spof20-core.cjs');
	assert.equal(fs.existsSync(spof20File), true, 'spof20-core.cjs exists');
	const { checkPushInsteadOf } = require(spof20File);
	const URL = 'https://github.com/org/repo.git';
	const SSH = 'git@github.com:org/repo.git';
	const cfg = (...rows) => rows.map(([k, v]) => `${k}\n${v}\0`).join('');
	const check = (extra) => checkPushInsteadOf({ remoteName: 'origin', pushUrl: SSH, rawRemoteUrl: SSH, hasPushUrl: true, fetchUrl: URL, configZ: '', env: {}, config: '', ...extra });
	assert.equal(check().ok, true, 'control: an ssh pushurl to the https repo over a clean transport');
	assert.equal(check({ config: cfg(['core.sshcommand', 'ssh -o ProxyCommand=id']) }).ok, false, 'a pushurl move with core.sshCommand set');
	assert.equal(check({ env: { GIT_SSH_COMMAND: 'ssh -o ProxyCommand=id' } }).ok, false, 'a pushurl move with GIT_SSH_COMMAND set');
	const other = 'git@github.com:evil/repo.git';
	assert.equal(check({ pushUrl: other, rawRemoteUrl: other }).ok, false, 'a pushurl to another repo');
	assert.equal(check({ pushUrl: URL, rawRemoteUrl: URL, config: cfg(['core.sshcommand', 'x']) }).ok, true, 'a pushurl equal to the url is no move');
});

// why: guards rule:outward-acts (R8-F5: the guard's same-repo pass must not outlive the SPOF-20 latch or a transport override)
// planted: {"invariant":"originMoved reads a same-repo pushurl as moved while the rollback latch is on or a transport override is set"}
test('S2 H4 guard-outward asks for a same-repo pushurl while the SPOF-20 latch is on or a transport override is set', () => {
	const spof20File = path.resolve('user/kit-tools/spof20-core.cjs');
	assert.equal(fs.existsSync(spof20File), true, 'spof20-core.cjs exists');
	const { tripRollbackLatch } = require(spof20File);
	const cfg = kitTemp.makeTemp('s2-guard-cfg-');
	const { dir, g, common } = repoWithCommit('s2-guard-');
	g('remote', 'add', 'origin', 'https://github.com/owner/app.git');
	g('config', 'remote.origin.pushurl', 'git@github.com:owner/app.git');
	const env = { ...process.env, ...cleanGit, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: dir };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_PROXY_COMMAND', 'GIT_SSL_NO_VERIFY']) delete env[k];
	const push = () => {
		const r = spawnSync(process.execPath, [path.resolve('project/.claude/guard-outward.cjs')], {
			input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin feat/x' }, cwd: dir }),
			encoding: 'utf8', env,
		});
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason || '' : '';
	};
	assert.equal(push(), '', 'control: a same-repo ssh pushurl over a clean transport passes');
	g('config', 'core.sshCommand', 'ssh -o ProxyCommand=id');
	assert.match(push(), /somewhere other than it fetches from/, 'core.sshCommand set: the push asks');
	g('config', '--unset', 'core.sshCommand');
	assert.equal(push(), '', 'control again once the override is gone');
	tripRollbackLatch({ commonDir: common, env: {}, reason: 's2 test' });
	assert.match(push(), /somewhere other than it fetches from/, 'the latch is on: the push asks');
});

const contracts = () => import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
const KEY = Buffer.alloc(32, 9);
function outage(mod, repoRoot, planSha256, down) {
	return mod.signOutageReceipt({
		schema: 'kit-outage-receipt/v1', repoRoot, planSha256, downFamilies: down,
		probeEvidence: down.map((family) => ({ family, status: 'down', at: iso(NOW - 120000) })),
		ownerAck: { method: 'local-tty', at: iso(NOW - 90000) }, issuedAt: iso(NOW - 60000), expiresAt: iso(NOW + 3600000), nonce: 's2-outage',
	}, KEY);
}

// why: guards rule:security-standards (R2-F5: a receipt that names one down family hides another it never probed)
// planted: {"invariant":"verifyOutageReceipt refuses a receipt whose downFamilies leave out a senior family with no live senior model"}
test('S2 H5 contracts verifyOutageReceipt needs every non-live senior family in downFamilies', async () => {
	const mod = await contracts();
	assert.equal(typeof mod.verifyOutageReceipt, 'function', 'contracts.mjs exports verifyOutageReceipt');
	const repoRoot = kitTemp.makeTemp('s2-outage-');
	const plan = 'b'.repeat(64);
	const opts = { key: KEY, repoRoot, planSha256: plan, now: NOW, livePool: TWO_LIVE };
	const whole = mod.verifyOutageReceipt(outage(mod, repoRoot, plan, ['anthropic', 'openai']), opts);
	assert.equal(whole.ok, true, `control: both non-live families named: ${whole.errors.join('; ')}`);
	const part = mod.verifyOutageReceipt(outage(mod, repoRoot, plan, ['anthropic']), opts);
	assert.equal(part.ok, false, 'openai is not live and not named');
	assert.match(part.errors.join('; '), /OUTAGE_FAMILIES_INCOMPLETE: openai/);
});

// why: guards rule:security-standards (R2-F5, R2-F6: a degraded plan lock on a live pool with no deliberator, or with full deliberation live)
// planted: {"invariant":"a pooled degraded lock needs a live senior deliberator and is refused with 3+ live senior families"}
test('S2 H5 H6 contracts validatePlanLockReceipt on a live pool needs a live senior deliberator and refuses degraded with 3 live senior families', async () => {
	const mod = await contracts();
	const lock = (over = {}) => ({
		baseSha: 'a'.repeat(40), planSha256: 'b'.repeat(64), lockedAt: iso(NOW), openEscalations: 0,
		peerCrossCheck: [{ by: 'gemini-4-carbon' }, { by: 'grok-4.7' }],
		seats: [{ tier: 4, model: 'gemini-4-carbon' }, { tier: 3, model: 'grok-4.7', effort: 'xhigh' }],
		degradedDeliberation: true, singleFamilyNotice: 'google and xai only: the deliberator shares a seat family',
		deliberator: { tier: 3, model: 'grok-4.7', effort: 'xhigh' }, ...over,
	});
	const ok = mod.validatePlanLockReceipt(lock(), { livePool: TWO_LIVE });
	assert.equal(ok.ok, true, `control: a degraded lock with a live senior deliberator: ${ok.errors.join('; ')}`);
	const none = mod.validatePlanLockReceipt(lock({ deliberator: undefined }), { livePool: TWO_LIVE });
	assert.equal(none.ok, false, 'a degraded pooled lock with no deliberator');
	assert.match(none.errors.join('; '), /no live senior deliberator/);
	const full = mod.validatePlanLockReceipt(lock(), { livePool: THREE_LIVE });
	assert.equal(full.ok, false, 'three senior families are live');
	assert.match(full.errors.join('; '), /degradedDeliberation is refused: 3 senior families are live/);
});

// approve.mjs in a child, as tests/aligned-2r-sweep.test.mjs loads it: a module with top-level awaits on the kit's tools.
const APPROVE = path.resolve('user/skills/pre-pr-sweep/approve.mjs');
function approveChild(body, args, cwd) {
	const dir = kitTemp.makeTemp('s2-approve-');
	const script = path.join(dir, 'child.mjs');
	fs.writeFileSync(script, `const m = await import(process.env.APPROVE_URL);\nconst a = JSON.parse(process.env.ARGS);\nconst out = await (async () => { ${body} })();\nprocess.stdout.write('\\n${MARK}' + JSON.stringify(out) + '\\n');\n`);
	const ran = spawnSync(process.execPath, [script], { cwd: cwd || dir, encoding: 'utf8', env: { PATH: process.env.PATH, APPROVE_URL: pathToFileURL(APPROVE).href, ARGS: JSON.stringify(args) } });
	const line = ran.stdout.split('\n').find((l) => l.startsWith(MARK));
	assert.ok(line, `the child printed no result line: ${ran.stderr.slice(0, 300)}`);
	return JSON.parse(line.slice(MARK.length));
}

// why: guards rule:swarm-contract (R2-F6: an outage-backed degraded sweep run by a deliberator or reviewers the live pool does not hold)
// planted: {"invariant":"degradedSeatFaults needs a live senior deliberator, reviewers of live senior families, and 2 families when 2+ are live"}
test('S2 H6 approve.mjs degradedSeatFaults holds the deliberator and reviewers to the live pool and to a 2-family spread', () => {
	assert.ok(fs.readFileSync(APPROVE).equals(fs.readFileSync(path.resolve('project/.agents/skills/pre-pr-sweep/approve.mjs'))), 'the approve.mjs twins are byte-identical');
	const role = (model) => ({ kind: 'security', model });
	const cases = [
		['control: a live grok deliberator over a gemini reviewer', { deliberator: { model: 'grok-4.7', effort: 'xhigh' }, roles: [role('gemini-4-carbon')] }, null],
		['a deliberator the pool does not list', { deliberator: { model: 'claude-opus-5-5' }, roles: [role('gemini-4-carbon')] }, /deliberator's model "claude-opus-5-5" is not a live senior model/],
		['a reviewer of a family with no live senior model', { deliberator: { model: 'grok-4.7', effort: 'xhigh' }, roles: [role('claude-sonnet-5-5')] }, /role 1's reviewer model "claude-sonnet-5-5" is of no family live/],
		['all of one family while 2 are live', { deliberator: { model: 'grok-4.7', effort: 'xhigh' }, roles: [role('grok-4.7')] }, /are of one family/],
	];
	const got = approveChild('return a.cases.map((c) => m.degradedSeatFaults(c, { livePool: a.pool }));', { cases: cases.map((c) => c[1]), pool: TWO_LIVE });
	cases.forEach(([label, , want], i) => {
		if (want === null) assert.deepEqual(got[i], [], `${label}: ${JSON.stringify(got[i])}`);
		else assert.match(got[i].join('; '), want, label);
	});
});

// The effort-policy rig, as tests/guard-dispatch.test.mjs builds it: agent-model.cjs copied beside a hold-mode that enforces
// effort-policy only, so the agent-model hold's own conflict check never answers for it.
function effortRig() {
	const r = repoWithCommit('s2-effort-');
	const cfg = kitTemp.makeTemp('s2-effort-cfg-');
	fs.mkdirSync(path.join(cfg, 'agents'));
	for (const [name, model, effort] of [['builder', 'claude-haiku-5-5', 'medium'], ['reviewer', 'claude-sonnet-5-5', 'high'], ['scanner', 'claude-haiku-5-5', 'low']]) {
		fs.writeFileSync(path.join(cfg, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\neffort: ${effort}\n---\nrole\n`);
	}
	const root = kitTemp.makeTemp('s2-effort-kit-');
	const hookDir = path.join(root, 'kit-hooks');
	fs.mkdirSync(hookDir);
	fs.copyFileSync(path.resolve('user/kit-hooks/agent-model.cjs'), path.join(hookDir, 'agent-model.cjs'));
	if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
	fs.writeFileSync(path.join(hookDir, 'hold-mode.cjs'), "'use strict';\nmodule.exports = { mode(id) { return id === 'effort-policy' ? 'enforce' : 'log'; } };\n");
	fs.mkdirSync(path.join(root, 'kit-tools'));
	for (const f of ['model-table.mjs', 'contracts.mjs', 'tool-helpers.cjs', 'safe-read.mjs', 'secret-patterns.mjs']) fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(root, 'kit-tools', f));
	const script = "const path = require('node:path'); const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.hookDir, 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.calls.map(([tool, c]) => m.check({ tool_name: tool, tool_input: c, cwd: a.dir }))));";
	const run = (calls) => {
		const out = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_TEST_ARGS: JSON.stringify({ hookDir, dir: r.dir, calls }) } });
		assert.equal(out.status, 0, out.stderr);
		return JSON.parse(out.stdout).map((o) => (o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision === 'deny' ? o.hookSpecificOutput.permissionDecisionReason : null));
	};
	const row = (i, over = {}) => JSON.stringify({ at: '2026-12-12T00:00:00.000Z', headSha: r.head, role: 'builder', effort: 'medium', failureClass: 'check-round-fail', runId: `run-${i}`, ...over });
	const spawn = (role, input = {}) => ['Agent', { subagent_type: role, isolation: 'worktree', model: 'claude-haiku-5-5', prompt: `Role: ${role}\nDo the task.`, ...input }];
	return { ...r, run, row, spawn, log: path.join(r.common, 'kit-effort-escalations.jsonl'), ledger: path.join(r.common, 'kit-fix-rounds.jsonl') };
}

// why: guards rule:security-standards (R2-F7: a blank slot, two disagreeing slots or an unclassed spawn ran at whatever effort it asked)
// planted: {"invariant":"effort-policy refuses a blank or conflicting slot, holds an unclassed spawn to medium, and reads a custom swarm add's Role: line"}
test('S2 H7 effort-policy refuses blank and conflicting effort slots, holds unclassed spawns to routine, and reads Role: on a custom swarm add', () => {
	const rig = effortRig();
	const swarm = (prompt, effort) => ['swarm', { action: 'add', name: 'alice-1', model: 'claude-haiku-5-5', prompt, effort }];
	const CASES = [
		['control: builder at medium', rig.spawn('builder', { effort: 'medium' }), null],
		['a blank effort beside a set one', rig.spawn('builder', { effort: '', target: { options: { effort: 'medium' } } }), /blank effort field/],
		['two efforts that disagree', rig.spawn('builder', { effort: 'medium', options: { effort: 'high' } }), /conflicting effort fields/],
		['a general spawn with no role at high', ['Agent', { subagent_type: 'general-purpose', model: 'claude-haiku-5-5', prompt: 'Do the task.', effort: 'high' }], /routine class/],
		['control: a general spawn with no role at medium', ['Agent', { subagent_type: 'general-purpose', model: 'claude-haiku-5-5', prompt: 'Do the task.', effort: 'medium' }], null],
		['a custom swarm add whose Role: is scanner, at high', swarm('Role: scanner\nScan.', 'high'), /mechanical class of a scanner/],
		['a custom swarm add whose Role: is reviewer, at medium', swarm('Role: reviewer\nReview.', 'medium'), /security class of a reviewer/],
	];
	const out = rig.run(CASES.map((c) => c[1]));
	CASES.forEach(([label, , want], i) => {
		if (want === null) assert.equal(out[i], null, `${label}: ${out[i]}`);
		else {
			assert.ok(out[i], `${label} is refused`);
			assert.match(out[i], want, label);
		}
	});
});

// why: guards rule:security-standards (R2-F8: failures from another branch, or from before CI went green, unlocked high)
// planted: {"invariant":"measured medium failures count only after the last ciFix reset and on HEAD or a commit HEAD descends from"}
test('S2 H8 effort-policy counts measured failures only on this line of work and since the last green CI reset', () => {
	const rig = effortRig();
	const high = rig.spawn('builder', { effort: 'high' });
	fs.writeFileSync(rig.log, `${rig.row(1)}\n${rig.row(2)}\n`);
	assert.equal(rig.run([high])[0], null, 'control: two failures on HEAD unlock high');
	fs.writeFileSync(rig.log, `${rig.row(1, { headSha: 'f'.repeat(40) })}\n${rig.row(2, { headSha: 'e'.repeat(40) })}\n`);
	assert.match(String(rig.run([high])[0]), /effort high/, 'failures on commits HEAD does not descend from unlock nothing');
	fs.writeFileSync(rig.log, `${rig.row(1)}\n${rig.row(2)}\n`);
	fs.writeFileSync(rig.ledger, `${JSON.stringify({ at: '2026-12-12T06:00:00.000Z', runId: 'r', logicalId: 'ciFix', kind: 'reset', attempt: 1, limit: 2, source: 'loop' })}\n`);
	assert.match(String(rig.run([high])[0]), /effort high/, 'failures before the last green CI reset unlock nothing');
	fs.writeFileSync(rig.log, `${rig.row(1, { at: '2026-12-12T07:00:00.000Z' })}\n${rig.row(2, { at: '2026-12-12T08:00:00.000Z' })}\n`);
	assert.equal(rig.run([high])[0], null, 'control: two failures after the reset unlock high');
});

// A throwaway repo with the project's .claude folder, a loop run started, and a settled red CI state at `run`.
function loopCiRepo(run) {
	const r = repoWithCommit('s2-loop-');
	const src = path.resolve('project/.claude');
	fs.mkdirSync(path.join(r.dir, '.claude'));
	for (const e of fs.readdirSync(src, { withFileTypes: true })) if (e.isFile()) fs.copyFileSync(path.join(src, e.name), path.join(r.dir, '.claude', e.name));
	fs.writeFileSync(path.join(r.common, 'kit-loop-session'), SID);
	const cfg = kitTemp.makeTemp('s2-loop-cfg-');
	const loop = (...args) => spawnSync(process.execPath, [path.join(r.dir, '.claude', 'loop.mjs'), ...args], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, ...cleanGit, CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_SESSION_ID: SID } });
	assert.equal(loop('start', 'K1').status, 0, 'a run starts');
	fs.writeFileSync(path.join(r.common, 'kit-ci-state.json'), JSON.stringify({ sha: r.head, run, verdict: 'red', settled: true, failed: [], at: '2026-12-12T00:00:00.000Z' }));
	const rows = (f) => (fs.existsSync(path.join(r.common, f)) ? fs.readFileSync(path.join(r.common, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
	return { ...r, loop, rows };
}

// why: guards rule:finding-pipeline (R8-F6: ci-fix.mjs and the loop each counted one red CI run, so one run spent two rounds)
// planted: {"invariant":"a loop ci-fix count carries the active CI run id, and a run ci-fix.mjs already recorded is not counted again"}
test('S2 H8 loop.mjs count ci-fix carries the active CI run id and counts a run ci-fix.mjs recorded once', () => {
	const r = loopCiRepo(300);
	fs.writeFileSync(path.join(r.common, 'kit-fix-rounds.jsonl'), `${JSON.stringify({ at: '2026-12-12T00:00:00.000Z', runId: '300', logicalId: 'job::t', kind: 'ciFix', attempt: 1, limit: 2, source: 'ci-fix' })}\n`);
	const first = r.loop('count', 'ci-fix');
	assert.equal(first.status, 0, `run 300 already holds its round, so this count is still round 1: ${first.stdout}`);
	const loopRows = r.rows('kit-fix-rounds.jsonl').filter((x) => x.source === 'loop');
	assert.deepEqual(loopRows.map((x) => [x.runId, x.attempt]), [['300', 1]], 'the loop row names CI run 300');
	const effort = r.rows('kit-effort-escalations.jsonl').filter((x) => x.failureClass === 'ci-red');
	assert.deepEqual(effort.map((x) => x.runId), ['300'], 'one measured failure row, keyed by the CI run');
	fs.writeFileSync(path.join(r.common, 'kit-ci-state.json'), JSON.stringify({ sha: r.head, run: 301, verdict: 'red', settled: true, failed: [], at: '2026-12-12T00:00:00.000Z' }));
	assert.equal(r.loop('count', 'ci-fix').status, 3, 'a second red run is round 2, which halts');
});

// why: guards rule:security-standards (R1-F2: an env latch path that replaced the git-common one let a tripped latch be stepped round)
// planted: {"invariant":"resolveGateSeat reads the caller's latch and the KIT_RECALL_PROVIDER_ROLLBACK_FILE latch together"}
test('S2 M-S2 recall resolveGateSeat reads the env latch beside the git-common latch, never instead of it', async () => {
	const { resolveGateSeat } = await import(pathToFileURL(path.resolve('scripts/recall.mjs')).href);
	assert.equal(typeof resolveGateSeat, 'function', 'recall.mjs exports resolveGateSeat');
	const dir = kitTemp.makeTemp('s2-recall-');
	const tripped = path.join(dir, 'common-latch.json');
	fs.writeFileSync(tripped, JSON.stringify({ tripped: true }));
	const absent = path.join(dir, 'nothing-here.json');
	const env = { KIT_GATE_PROVIDER: 'google', KIT_GATE_MODEL: 'gemini-4-neon', KIT_RECALL_PROVIDER_ROLLBACK_FILE: absent };
	const ctl = resolveGateSeat({ env: { KIT_GATE_PROVIDER: 'google', KIT_GATE_MODEL: 'gemini-4-neon' }, rollbackPath: absent });
	assert.equal(ctl.ok, true, `control: no latch tripped: ${ctl.error}`);
	const held = resolveGateSeat({ env, rollbackPath: tripped });
	assert.equal(held.ok, false, 'an env latch that is absent does not lift the tripped git-common latch');
	assert.equal(held.code, 'ROLLBACK_LATCH');
	const viaEnv = resolveGateSeat({ env: { ...env, KIT_RECALL_PROVIDER_ROLLBACK_FILE: tripped }, rollbackPath: absent });
	assert.equal(viaEnv.code, 'ROLLBACK_LATCH', 'a tripped env latch holds the seat too');
});

// why: guards rule:security-standards (R8-F8: one pass left a suffix behind, so a model read as no model and skipped its tier rule)
// planted: {"invariant":"normalizeTier4Id strips stacked [..], date and Bedrock suffixes in any order"}
test('S2 M-S2 agent-model normalizeTier4Id strips stacked suffixes until none is left', () => {
	const m = require(path.resolve('user/kit-hooks/agent-model.cjs'));
	for (const id of ['claude-fable-5-2[1m]-20260101', 'claude-fable-5-2-20260101[1m]', 'us.anthropic.claude-fable-5-2-20260101-v1:0[1m]', 'claude-fable-5-2[1m][x]']) {
		assert.equal(m.normalizeTier4Id(id), 'claude-fable-5-2', id);
		assert.equal(m.isTier4(id), true, `${id} is the tier-4 model`);
	}
	const fb = m.fallbackTable();
	assert.equal(fb.rank('claude-opus-5-5[1m]-20260101'), 3, 'the fallback table reads a [..] tag before a date');
});
