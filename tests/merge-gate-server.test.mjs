// U2: the repo's verify and reliability scripts, the shared contract checks they rest on, and the merge gate's
// server-side checks. The specs leave these shapes open, so they are fixed here:
//   scripts/verify.mjs judges the repo of its cwd, and prints one JSON object under --json.
//     --quick                  {ok, commonDir, twins: [{source, copy, same}]}, exit 0 only when ok; it runs
//                              scripts/coherence-audit.mjs once when that file exists.
//     --seat-tuple --provider P --model M --effort E      {seatTuple}
//     --motion <base> [--provider P --model M --effort E] {motion}; a motion diff on a rank-1 seat exits 1
//     --base-parity <base>     runs the base copy of user/kit-tools/model-table.mjs as `check <root>` on this tree
//   scripts/reliability-check.mjs --phase pr|post-merge --base <ref> --json   {fired: [{id}]}, read from
//     docs/evals/reliability-triggers.json {triggers: [{id, phase, paths: [regex source]}]}
//   contracts.mjs: validateRedLogRow(row) {ok, errors}; buildSeatTuple({provider, model, reasoningOption,
//     commitSha, timestamp}); checkCommonDir(dir) {ok, errors, commonDir}
//   merge-gate.mjs: check() also returns owed; recordOwedState({isDraft, missing}) {owed, faults};
//     linearHistoryFaults({cwd, base, head}) and worktreeDirtyFaults({cwd}) return fault strings.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as gate from '../user/kit-tools/merge-gate.mjs';
import * as contracts from '../user/kit-tools/contracts.mjs';

kitTemp.sessionRoot();
const { makeTemp } = kitTemp;
const KIT = path.resolve('.');
const VERIFY = path.join(KIT, 'scripts/verify.mjs');
const RELIABILITY = path.join(KIT, 'scripts/reliability-check.mjs');
const TRIGGERS = path.join(KIT, 'docs/evals/reliability-triggers.json');
const APPROVE = path.join(KIT, 'user/skills/pre-pr-sweep/approve.mjs');

const sh = (cwd, ...a) => {
	const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};
const put = (dir, files) => {
	for (const [f, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
		fs.writeFileSync(path.join(dir, f), text);
	}
};
const commit = (dir, files, message) => {
	put(dir, files);
	// Only the files named: the untracked sweep report in a gate fixture must stay untracked.
	sh(dir, 'add', '--', ...Object.keys(files)); sh(dir, 'commit', '-qm', message);
	return sh(dir, 'rev-parse', 'HEAD');
};
const repo = (files = { 'a.txt': 'a\n' }) => {
	const dir = makeTemp('u2-repo-');
	sh(dir, 'init', '-q', '-b', 'main');
	sh(dir, 'config', 'user.name', 't'); sh(dir, 'config', 'user.email', 't@t');
	commit(dir, files, 'base');
	return dir;
};
const node = (cwd, args, env) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: env ?? process.env, timeout: 100000 });
const json = (r) => {
	let out = null;
	try { out = JSON.parse(r.stdout); } catch { /* the assert below says what was printed */ }
	assert.ok(out, `no JSON printed (exit ${r.status}): ${r.stdout.slice(0, 300)}${r.stderr.slice(0, 300)}`);
	return out;
};
const same = (a, b) => {
	const norm = (p) => (process.platform === 'win32' ? fs.realpathSync.native(p).toLowerCase() : fs.realpathSync.native(p));
	assert.equal(norm(a), norm(b));
};

const TITLE = 'feat: add a subtract function';
const BODY = '## Math: add a subtract function\n<!-- pr-body:lean-v4 -->\n\nThe math module can now subtract.\n\n### 1. Subtract\nWhat: New sub(a, b) export.\nWhy: Callers need a subtract.\nBefore: only add existed.\nAfter: sub(a, b) returns the difference.\n\n### Safety checks and rollback\nNo user-facing change. Rollback is one revert of the merge commit.\n\n**End Human Review**\n---\n**Start Agent Review**\n\n<details>\n<summary>Catch-up record</summary>\n\n- Triage tier: privacy, supply chain, legal, code security, and secrets or account information are clean.\n\n</details>\n';
const report = (sha, extra = '') => `# Sweep: subtract\n\n- **Tier:** feature\n- **Date:** 2026-11-05\n- **Branch:** feat/subtract at ${sha.slice(0, 7)}\n- **Covers:** ${sha}\n- **Layers:** plan 0, CI 0, sweep 0, escaped 0\n\n## Result\nPrivacy: clean. Supply chain: clean. Legal: clean. Security: clean. Gaps and scaling: clean.\nVersion goal alignment: YES\n${extra}`;
const findingRow = (where, state) => `\n## Findings\n\n| ID | Severity | Where | Claim | Disposition |\n|---|---|---|---|---|\n| S1 | medium | ${where} | sub drops its second argument | ${state} |\n`;
const writeReport = (s, text) => put(s.work, { 'reports/sweeps/sub.md': text });
const logSha = (line) => crypto.createHash('sha256').update(line).digest('hex').slice(0, 16);
function cleared(work, sha) {
	const f = path.join(work, '.git', 'kit-sweep-approvals.jsonl');
	const contract = path.join(work, 'reports/sweeps/c.json');
	for (const entry of [{ kind: 'decision', contract, hash: 'c', tier: 'feature', agents: 1, decision: 'approved', head: sha }, { kind: 'outcome', contract, tokens: 10 }]) {
		const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
		fs.appendFileSync(f, `${JSON.stringify({ time: '2026-11-05T00:00:00.000Z', ...entry, prev: lines.length ? logSha(lines[lines.length - 1]) : '' })}\n`);
	}
}

// The same ground as merge-gate.test.mjs: a real repo with a bare origin, the kit's audits, and a fake gh.
function setup() {
	const root = makeTemp('merge-server-');
	const origin = path.join(root, 'github.com', 'o', 'r.git');
	const work = path.join(root, 'work');
	const config = path.join(root, 'config');
	sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
	sh(root, 'clone', '-q', origin, work);
	sh(work, 'config', 'user.name', 't'); sh(work, 'config', 'user.email', 't@t');
	const hooks = path.join(root, 'kit-hooks');
	fs.mkdirSync(hooks);
	fs.copyFileSync(path.join(KIT, 'project/.githooks/pre-push'), path.join(hooks, 'pre-push'));
	sh(work, 'config', 'core.hooksPath', hooks);
	sh(work, 'checkout', '-q', '-b', 'main');
	fs.mkdirSync(path.join(work, '.claude'));
	for (const f of fs.readdirSync(path.join(KIT, 'project/.claude'))) {
		if (/\.(mjs|cjs|json)$/.test(f)) fs.copyFileSync(path.join(KIT, 'project/.claude', f), path.join(work, '.claude', f));
	}
	sh(work, 'add', '-A');
	commit(work, { 'math.txt': 'add\n', 'standards/project-adapter.md':'| Row | Field | Rule | Value |\n|---|---|---|---|\n| A27 | Standing grants | Standing Grants | `merge through the merge gate; auto-fix push` |\n' }, 'base');
	sh(work, 'push', '-q', 'origin', 'main');
	sh(work, 'checkout', '-q', '-b', 'feat/subtract');
	const sha = commit(work, { 'math.txt': 'add\nsub\n' }, 'sub');
	sh(work, 'push', '-q', 'origin', 'feat/subtract');
	put(work, { 'reports/sweeps/sub.md': report(sha) });
	cleared(work, sha);
	for (const s of ['pre-pr-sweep', 'release-notes']) {
		fs.mkdirSync(path.join(config, 'skills', s), { recursive: true });
		fs.copyFileSync(path.join(KIT, 'user/skills', s, 'audit.mjs'), path.join(config, 'skills', s, 'audit.mjs'));
	}
	if (fs.existsSync(path.join(KIT, 'user/skills/skill-path-core.mjs'))) fs.copyFileSync(path.join(KIT, 'user/skills/skill-path-core.mjs'), path.join(config, 'skills', 'skill-path-core.mjs'));
	fs.mkdirSync(path.join(config, 'kit-tools', 'audits'), { recursive: true });
	fs.copyFileSync(path.join(KIT, 'user/kit-tools/audits/safe-spawn.cjs'), path.join(config, 'kit-tools', 'audits', 'safe-spawn.cjs'));
	const state = {
		pr: { number: 7, state: 'OPEN', isDraft: false, isCrossRepository: false, headRefName: 'feat/subtract', headRefOid: sha, baseRefName: 'main', title: TITLE, body: BODY, url: 'https://github.com/o/r/pull/7' },
		repo: { full_name: 'o/r', html_url: 'https://github.com/o/r', allow_auto_merge: true, delete_branch_on_merge: true },
		armed: false,
		calls: [],
	};
	const run = (cmd, args, cwd, env) => {
		if (cmd !== 'gh') {
			const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env });
			return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
		}
		state.calls.push(args.join(' '));
		const ok = (o) => ({ status: 0, stdout: JSON.stringify(o), stderr: '' });
		const only = (full) => ok(Object.fromEntries(args[args.indexOf('--json') + 1].split(',').filter((k) => k in full).map((k) => [k, full[k]])));
		if (args[0] === 'pr' && args[1] === 'view') return only({ ...state.pr, autoMergeRequest: state.armed ? { mergeMethod: 'SQUASH' } : null });
		if (args[0] === 'api' && args[1] === 'repos/{owner}/{repo}') return ok(state.repo);
		if (args[0] === 'api' && args[1] === 'repos/o/r/branches/main/protection/required_status_checks') return ok({ contexts: ['kit-tests'], checks: [], strict: true });
		if (args[0] === 'api' && args[1] === 'repos/o/r/rules/branches/main?per_page=100') return ok([]);
		if (args[0] === 'api' && args[1] === 'repos/o/r/branches/main') return ok({ commit: { sha: sh(cwd, 'rev-parse', 'refs/remotes/origin/main') } });
		if (args[0] === 'api' && args[1].startsWith('repos/o/r/actions/runs?branch=main')) return ok({ total_count: 1, workflow_runs: [{ conclusion: 'success' }] });
		if (args[0] === 'pr' && args[1] === 'merge') { state.armed = !args.includes('--disable-auto'); return { status: 0, stdout: '', stderr: '' }; }
		if (args[0] === 'release') return only({ tagName: 'v1.2.0', body: 'Plans now sync between devices.\n' });
		return { status: 1, stdout: '', stderr: 'HTTP 404' };
	};
	return { root, work, config, state, run, sha, opts: { pr: 7, cwd: work, config, run, localOrigin: true } };
}
const merges = (s) => s.state.calls.filter((c) => c.startsWith('pr merge'));
const moveHead = (s) => {
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	cleared(s.work, s.state.pr.headRefOid);
	writeReport(s, report(s.state.pr.headRefOid));
};
const commitOnBranch = (s, file, text, clear = true) => {
	put(s.work, { [file]: text });
	sh(s.work, 'add', '-A', '--', file);
	sh(s.work, 'commit', '-qm', `change ${file}`);
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	if (clear) cleared(s.work, s.state.pr.headRefOid);
};

// Runs one expression against approve.mjs's exports in a child, which prints one marked JSON line.
function viaApprove(body, args) {
	const dir = makeTemp('u2-approve-');
	const script = path.join(dir, 'child.mjs');
	fs.writeFileSync(script, `const m = await import(process.env.APPROVE_URL);\nconst a = JSON.parse(process.env.ARGS);\nconst out = await (async () => { ${body} })();\nprocess.stdout.write('\\n@@R@@' + JSON.stringify(out) + '\\n');\n`);
	const r = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, APPROVE_URL: pathToFileURL(APPROVE).href, ARGS: JSON.stringify(args) } });
	const line = r.stdout.split('\n').find((l) => l.startsWith('@@R@@'));
	assert.ok(line, `the child printed no result line: ${r.stderr.slice(0, 300)}`);
	return JSON.parse(line.slice(5));
}

// why: guards rule:ci-gate catches a verify script that misses a drifted twin, needs git to find a worktree's common folder, skips the coherence audit, lets a rank-1 seat take a motion change, or judges parity by the head's own copy
// planted: {"file":"scripts/verify.mjs","was":"const MOTION_FLOOR_RANK = 2;","to":"const MOTION_FLOOR_RANK = 1;"}
test('U2 scripts/verify.mjs runs quick mode --seat-tuple --json 15 TWINS and --base-parity', () => {
	assert.ok(fs.existsSync(VERIFY), 'scripts/verify.mjs exists');
	// Quick mode on the kit itself: gate cleanly on W5 completion (pr-body-audit-core.mjs).
	const live = node(KIT, [VERIFY, '--quick', '--json']);
	const q = json(live);
	const w5Done = fs.existsSync(path.join(KIT, 'project/.claude/pr-body-audit-core.mjs'));
	if (w5Done) {
		assert.equal(live.status, 0, live.stdout + live.stderr);
		assert.equal(q.ok, true);
		assert.equal(q.twins.length, 26);
		assert.ok(q.twins.every((t) => t.same === true), JSON.stringify(q.twins));
	} else {
		const w5PendingLag = new Set([
			'user/skills/skill-path-core.mjs',
			'user/skills/pre-pr-sweep/approve.mjs',
			'user/skills/release-notes/audit.mjs',
			'user/skills/pre-pr-sweep/audit.mjs',
		]);
		assert.equal(q.twins.length, 25);
		const drifted = q.twins.filter((t) => !t.same);
		assert.ok(drifted.every((t) => w5PendingLag.has(t.source)), JSON.stringify(drifted));
	}
	const named = new Set(q.twins.flatMap((t) => [t.source, t.copy]));
	for (const f of ['user/skills/pre-pr-sweep/approve.mjs', 'project/.agents/skills/pre-pr-sweep/approve.mjs', 'user/kit-tools/audits/safe-spawn.cjs', 'user/kit-tools/audits/visuals.mjs', 'project/.claude/name-check.mjs']) {
		assert.ok(named.has(f), `the twins name ${f}`);
	}
	// A copy of the kit with one twin drifted fails, and a stub coherence audit is run exactly once, on disk and in CI.
	const dir = makeTemp('u2-kit-');
	for (const d of ['scripts', 'user', 'project', 'rules']) fs.cpSync(path.join(KIT, d), path.join(dir, d), { recursive: true });
	fs.copyFileSync(path.join(KIT, 'kit.config.json'), path.join(dir, 'kit.config.json'));
	if (!w5Done) {
		for (const t of q.twins.filter((t) => !t.same)) {
			fs.copyFileSync(path.join(dir, t.source), path.join(dir, t.copy));
		}
	}
	const seen = path.join(makeTemp('u2-coherence-'), 'runs.log');
	put(dir, { 'scripts/coherence-audit.mjs': "import fs from 'node:fs';\nfs.appendFileSync(process.env.COHERENCE_LOG, 'run\\n');\nprocess.exit(Number(process.env.COHERENCE_EXIT || 0));\n" });
	sh(dir, 'init', '-q', '-b', 'main'); sh(dir, 'config', 'user.name', 't'); sh(dir, 'config', 'user.email', 't@t');
	sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'copy');
	const quick = (cwd, extra) => node(cwd, [path.join(cwd, 'scripts/verify.mjs'), '--quick', '--json'], { ...process.env, COHERENCE_LOG: seen, ...extra });
	for (const extra of [{ CI: '' }, { CI: 'true' }]) {
		fs.rmSync(seen, { force: true });
		const r = quick(dir, extra);
		assert.equal(r.status, 0, r.stdout + r.stderr);
		assert.equal(fs.readFileSync(seen, 'utf8'), 'run\n', 'the coherence audit ran once');
	}
	const incoherent = quick(dir, { COHERENCE_EXIT: '1' });
	assert.equal(incoherent.status, 1, 'a failing coherence audit fails quick mode');
	assert.equal(json(incoherent).ok, false);
	fs.appendFileSync(path.join(dir, 'user/kit-tools/ci-digest.mjs'), '// drift\n');
	const drift = quick(dir, {});
	assert.equal(drift.status, 1, drift.stdout);
	const d = json(drift);
	assert.equal(d.ok, false);
	assert.deepEqual(d.twins.filter((t) => !t.same).map((t) => [t.source, t.copy].includes('user/kit-tools/ci-digest.mjs')), [true]);
	// A linked worktree names the main .git as its common folder with no git program to ask.
	const linked = path.join(makeTemp('u2-wt-'), 'wt');
	sh(dir, 'worktree', 'add', '-q', '-b', 'wt', linked);
	const bare = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
	const noGit = node(linked, [path.join(linked, 'scripts/verify.mjs'), '--quick', '--json'], { ...bare, PATH: '', COHERENCE_LOG: seen });
	same(json(noGit).commonDir, path.join(dir, '.git'));
	// The seat tuple of the seat named, at this tree's commit.
	assert.equal(typeof contracts.buildSeatTuple, 'function', 'contracts.mjs exports buildSeatTuple');
	const head = sh(KIT, 'rev-parse', 'HEAD');
	const seat = json(node(KIT, [VERIFY, '--seat-tuple', '--provider', 'anthropic', '--model', 'claude-opus-5-5', '--effort', 'high', '--json'])).seatTuple;
	assert.deepEqual([seat.provider, seat.model, seat.reasoningOption, seat.commitSha], ['anthropic', 'claude-opus-5-5', 'high', head]);
	assert.equal(seat.seatHash, contracts.buildSeatTuple({ provider: 'anthropic', model: 'claude-opus-5-5', reasoningOption: 'high', commitSha: head, timestamp: seat.timestamp }).seatHash);
	// Motion is read from the diff; a motion change needs a seat above rank 1.
	const ui = repo({ 'ui.css': '.a { color: red; }\n' });
	const uiBase = sh(ui, 'rev-parse', 'HEAD');
	commit(ui, { 'ui.css': '.a { color: blue; }\n' }, 'colour');
	assert.equal(json(node(ui, [VERIFY, '--motion', uiBase, '--json'])).motion, false);
	commit(ui, { 'ui.css': '.a { color: blue; transition: color 200ms; }\n@keyframes fade { from { opacity: 0; } }\n' }, 'motion');
	assert.equal(json(node(ui, [VERIFY, '--motion', uiBase, '--json'])).motion, true);
	const onSeat = (provider, model) => node(ui, [VERIFY, '--motion', uiBase, '--provider', provider, '--model', model, '--effort', 'high', '--json']);
	assert.equal(onSeat('anthropic', 'claude-haiku-5-5').status, 1, 'a rank-1 seat does not take a motion change');
	assert.equal(onSeat('google', 'gemini-4-hydrogen').status, 0, 'a rank-2 seat does');
	// Base parity: the base's copy of the check judges the head tree, so a head that softens its own copy gains nothing.
	const strict = "import fs from 'node:fs';\nimport path from 'node:path';\nconst marker = fs.readFileSync(path.join(process.argv[3] || '.', 'marker.txt'), 'utf8').trim();\nif (process.argv[2] !== 'check' || marker !== 'ok') { console.log(`model-table check failed: ${marker}`); process.exit(1); }\n";
	const par = repo({ 'user/kit-tools/model-table.mjs': strict, 'marker.txt': 'ok\n' });
	const parBase = sh(par, 'rev-parse', 'HEAD');
	commit(par, { 'note.txt': 'x\n' }, 'harmless');
	const fine = node(par, [VERIFY, '--base-parity', parBase]);
	assert.equal(fine.status, 0, fine.stdout + fine.stderr);
	commit(par, { 'user/kit-tools/model-table.mjs': 'process.exit(0);\n', 'marker.txt': 'bad\n' }, 'soften');
	const bad = node(par, [VERIFY, '--base-parity', parBase]);
	assert.equal(bad.status, 1, bad.stdout);
	assert.match(bad.stdout + bad.stderr, /model-table/);
});

// why: catches a reliability check that fires a trigger of the other phase, passes an unknown phase or a broken table, or ships without triggers for both phases
// planted: {"file":"scripts/reliability-check.mjs","was":"const PHASES = ['pr', 'post-merge'];","to":"const PHASES = ['pr', 'post-merge', 'deploy'];"}
test('U2 NEW-14 scripts/reliability-check.mjs checks PR and post-merge reliability triggers from reliability-triggers.json', () => {
	assert.ok(fs.existsSync(RELIABILITY), 'scripts/reliability-check.mjs exists');
	assert.ok(fs.existsSync(TRIGGERS), 'docs/evals/reliability-triggers.json exists');
	const { triggers } = JSON.parse(fs.readFileSync(TRIGGERS, 'utf8'));
	assert.deepEqual([...new Set(triggers.map((t) => t.phase))].sort(), ['post-merge', 'pr']);
	assert.equal(new Set(triggers.map((t) => t.id)).size, triggers.length, 'every id is its own');
	for (const t of triggers) {
		assert.ok(t.id && Array.isArray(t.paths) && t.paths.length, JSON.stringify(t));
		for (const p of t.paths) assert.doesNotThrow(() => new RegExp(p), t.id);
	}
	const table = JSON.stringify({ triggers: [{ id: 'hooks-pr', phase: 'pr', paths: ['^hooks/'] }, { id: 'release-post', phase: 'post-merge', paths: ['^VERSION$'] }] });
	const dir = repo({ 'docs/evals/reliability-triggers.json': table, 'VERSION': '1\n', 'README.md': 'x\n' });
	const base = sh(dir, 'rev-parse', 'HEAD');
	const check = (phase) => node(dir, [RELIABILITY, '--phase', phase, '--base', base, '--json']);
	commit(dir, { 'README.md': 'y\n' }, 'docs');
	const quiet = check('pr');
	assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
	assert.deepEqual(json(quiet).fired, []);
	commit(dir, { 'hooks/a.cjs': 'x\n', 'VERSION': '2\n' }, 'hooks and version');
	assert.deepEqual(json(check('pr')).fired.map((f) => f.id), ['hooks-pr']);
	assert.deepEqual(json(check('post-merge')).fired.map((f) => f.id), ['release-post']);
	assert.notEqual(check('deploy').status, 0, 'an unknown phase is refused');
	put(dir, { 'docs/evals/reliability-triggers.json': '{ not json' });
	assert.notEqual(check('pr').status, 0, 'a broken table never reads as nothing fired');
});

// why: guards rule:kit-standards (catches contracts.mjs dropping an export the hooks load, a red-log row of the wrong shape passing, a seat tuple that changes with the clock or shows its model in the hash, or a broken .git read as a repo)
// planted: {"file":"user/kit-tools/contracts.mjs","was":"export const LEASE_HARD_CAP = 3;","to":"export const LEASE_HARD_CAP = 4;"}
test('U2 contracts.mjs adds validateRedLogRow buildSeatTuple checkCommonDir preserving 17 exports and 6 consts', () => {
	for (const name of ['validateRedLogRow', 'buildSeatTuple', 'checkCommonDir']) assert.equal(typeof contracts[name], 'function', `contracts.mjs exports ${name}`);
	for (const name of ['modelFamilyOf', 'validateEvent', 'leaseEnd', 'activeLeases', 'leaseCap', 'validateLeases', 'validateFixRoundRow', 'validateCatalog', 'validateSeatTuple', 'validatePlanLockReceipt', 'shaIsAncestor', 'validatePreflightReceipt', 'classifyClaudeAuth', 'signProofRow', 'verifyProofRow', 'recordNameOf', 'readRedRunKey']) {
		assert.equal(typeof contracts[name], 'function', `contracts.mjs keeps ${name}`);
	}
	assert.deepEqual([contracts.EVENT_MAX_BYTES, contracts.MSG_MAX, contracts.EVENT_KINDS.length, contracts.PROOF_ALG, contracts.LEASE_HARD_CAP], [512, 160, 21, 'hmac-sha256', 3]);
	assert.equal(contracts.AUTH_SOURCES.length, 8);
	const key = crypto.randomBytes(32);
	const sha = 'a'.repeat(40);
	const row = contracts.signProofRow({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 8), source: 'flow-check red', tests: [{ name: 'a test', redState: 'assertion-fail' }] }, key);
	assert.deepEqual(contracts.validateRedLogRow(row), { ok: true, errors: [] });
	const without = (k) => Object.fromEntries(Object.entries(row).filter(([n]) => n !== k));
	for (const [what, bad] of [['no commit', without('commit')], ['a short commit', { ...row, commit: sha.slice(0, 8) }], ['no tests', { ...row, tests: [] }], ['a test that did not fail on an assertion', { ...row, tests: [{ name: 'a test', redState: 'crash' }] }], ['no hmac', without('hmac')], ['another alg', { ...row, alg: 'none' }], ['no object', null]]) {
		const got = contracts.validateRedLogRow(bad);
		assert.equal(got.ok, false, what);
		assert.ok(got.errors.length, what);
	}
	const seat = (extra = {}) => contracts.buildSeatTuple({ provider: 'anthropic', model: 'claude-opus-5-5', reasoningOption: 'high', commitSha: sha, timestamp: '2026-12-01T00:00:00.000Z', ...extra });
	const one = seat();
	assert.deepEqual(Object.keys(one).sort(), ['commitSha', 'model', 'modelFamily', 'provider', 'rank', 'reasoningOption', 'seatHash', 'timestamp']);
	assert.deepEqual([one.provider, one.model, one.modelFamily, one.reasoningOption, one.commitSha, one.timestamp], ['anthropic', 'claude-opus-5-5', 'anthropic', 'high', sha, '2026-12-01T00:00:00.000Z']);
	assert.match(one.seatHash, /^[0-9a-f]{12,64}$/);
	assert.equal(seat({ timestamp: '2026-12-02T00:00:00.000Z', commitSha: 'b'.repeat(40) }).seatHash, one.seatHash, 'the same seat keeps its hash');
	assert.notEqual(seat({ model: 'claude-sonnet-5-5' }).seatHash, one.seatHash);
	assert.equal(seat({ provider: 'antigravity', model: 'antigravity/claude-opus-5-5' }).modelFamily, 'anthropic', 'a hosted copy is the family it serves');
	assert.equal(seat({ model: 'mystery-model-9' }).modelFamily, '');
	const dir = repo();
	const linked = path.join(makeTemp('u2-wt-'), 'wt');
	sh(dir, 'worktree', 'add', '-q', '-b', 'wt', linked);
	for (const d of [dir, linked]) {
		const got = contracts.checkCommonDir(d);
		assert.deepEqual([got.ok, got.errors], [true, []], d);
		same(got.commonDir, path.join(dir, '.git'));
	}
	const none = makeTemp('u2-none-');
	assert.equal(contracts.checkCommonDir(none).ok, false, 'a folder with no .git');
	put(none, { '.git': `gitdir: ${path.join(none, 'gone')}\n` });
	const dangling = contracts.checkCommonDir(none);
	assert.equal(dangling.ok, false, 'a .git file that points nowhere');
	assert.ok(dangling.errors.length);
});

// why: guards rule:standing-grants - a merge armed over an open finding in a changed file, an unsigned red run or a side-branch merge, and a draft told its owed records are failures
test('U2 NEW-10 K400 merge-gate verifies server PRs signed red-runs linear history and draft owed', () => {
	for (const name of ['recordOwedState', 'linearHistoryFaults', 'worktreeDirtyFaults']) assert.equal(typeof gate[name], 'function', `merge-gate.mjs exports ${name}`);
	// K400: a record a draft still lacks is owed; the same gap on a ready PR is a fault.
	assert.deepEqual(gate.recordOwedState({ isDraft: true, missing: ['sweep report'] }), { owed: ['sweep report'], faults: [] });
	for (const isDraft of [false, undefined]) assert.deepEqual(gate.recordOwedState({ isDraft, missing: ['sweep report'] }), { owed: [], faults: ['sweep report'] });
	const clean = gate.check(setup().opts);
	assert.equal(clean.go, true, clean.faults.join('\n'));
	assert.deepEqual(clean.owed, []);
	for (const [isDraft, owes] of [[true, true], [false, false], [undefined, false]]) {
		const s = setup();
		s.state.pr.isDraft = isDraft;
		fs.rmSync(path.join(s.work, 'reports/sweeps/sub.md'));
		const r = gate.check(s.opts);
		assert.equal(r.go, false);
		assert.equal(/sweep report/.test(r.owed.join('\n')), owes, `isDraft ${isDraft}: owed ${JSON.stringify(r.owed)}`);
		assert.equal(/sweep report/.test(r.faults.join('\n')), !owes, `isDraft ${isDraft}: faults ${r.faults.join('; ')}`);
		if (owes) {
			assert.equal(gate.arm(s.opts).armed, false);
			assert.match(fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate-triage.md'), 'utf8'), /owed/i);
			assert.deepEqual(merges(s), []);
		}
	}
	// NEW-10: the server holds 0 OPEN on what the PR changes, mediums included.
	const judged = (extra) => {
		const s = setup();
		writeReport(s, report(s.sha, extra(s)));
		return gate.check(s.opts);
	};
	const open = judged(() => findingRow('math.txt:2', 'OPEN'));
	assert.equal(open.go, false);
	assert.match(open.faults.join('\n'), /medium finding/i);
	for (const [what, extra] of [['outside the diff', () => findingRow('lib/other.js:3', 'OPEN')], ['fixed', (s) => findingRow('math.txt:2', `FIXED ${s.sha.slice(0, 12)}`)], ['deferred', () => findingRow('math.txt:2', 'DEFERRED next run')]]) {
		const r = judged(extra);
		assert.equal(r.go, true, `a medium ${what}: ${r.faults.join('; ')}`);
	}
	// A linear branch, or one that merged its base, passes; a side branch merged in does not.
	const s = setup();
	const faultsAt = () => gate.linearHistoryFaults({ cwd: s.work, base: sh(s.work, 'rev-parse', 'main'), head: sh(s.work, 'rev-parse', 'HEAD') });
	assert.deepEqual(faultsAt(), []);
	sh(s.work, 'checkout', '-q', 'main');
	commit(s.work, { 'other-pr.txt': 'another PR\n' }, 'another PR lands');
	sh(s.work, 'push', '-q', 'origin', 'main');
	sh(s.work, 'checkout', '-q', 'feat/subtract');
	sh(s.work, 'merge', '-q', 'main', '-m', 'take main');
	assert.deepEqual(faultsAt(), [], 'a merge of the base is how a branch comes up to date');
	sh(s.work, 'checkout', '-q', '-b', 'side');
	commit(s.work, { 'side.txt': 'side\n' }, 'side work');
	sh(s.work, 'checkout', '-q', 'feat/subtract');
	commit(s.work, { 'math.txt': 'add\nsub\nmul\n' }, 'mul');
	sh(s.work, 'merge', '-q', '--no-ff', 'side', '-m', 'bring side in');
	assert.equal(faultsAt().length > 0, true, 'a side branch merged in');
	moveHead(s);
	const crooked = gate.check(s.opts);
	assert.equal(crooked.go, false);
	assert.match(crooked.faults.join('\n'), /linear history/i);
	// Uncommitted change to a tracked file is named; an untracked file (the sweep report) is not.
	const w = setup();
	assert.deepEqual(gate.worktreeDirtyFaults({ cwd: w.work }), []);
	fs.appendFileSync(path.join(w.work, 'math.txt'), 'dirty\n');
	assert.match(gate.worktreeDirtyFaults({ cwd: w.work }).join('\n'), /math\.txt/);
	// Signed red runs: every row of <common>/kit-red-runs.jsonl verifies under the project's proof key, or nothing merges.
	const key = crypto.randomBytes(32);
	const signed = (sha, under = key) => contracts.signProofRow({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 8), source: 'flow-check red', tests: [{ name: 'a test', redState: 'assertion-fail' }] }, under);
	const cases = [
		['a signed row', (sha) => JSON.stringify(signed(sha)), true],
		['an unsigned row', (sha) => { const { hmac, alg, ...rest } = signed(sha); return JSON.stringify(rest); }, false],
		['a row changed after signing', (sha) => JSON.stringify({ ...signed(sha), commit: 'c'.repeat(40) }), false],
		['a row signed with another key', (sha) => JSON.stringify(signed(sha, crypto.randomBytes(32))), false],
		['a line that is not JSON', () => '{ broken', false],
	];
	const kept = process.env.KIT_CLAUDE_HOME;
	try {
		for (const [what, line, goes] of cases) {
			const t = setup();
			for (const d of [t.work, fs.realpathSync.native(t.work)]) {
				const at = path.join(t.config, 'kit-guard', contracts.recordNameOf(d), 'red-run.key');
				fs.mkdirSync(path.dirname(at), { recursive: true });
				fs.writeFileSync(at, key);
			}
			process.env.KIT_CLAUDE_HOME = t.config;
			fs.writeFileSync(path.join(t.work, '.git', 'kit-red-runs.jsonl'), `${line(t.sha)}\n`);
			const r = gate.arm(t.opts);
			assert.equal(r.armed, goes, `${what}: ${r.faults.join('; ')}`);
			assert.equal(/kit-red-runs/.test(r.faults.join('\n')), !goes, what);
			assert.equal(merges(t).length > 0, goes, what);
		}
	} finally {
		if (kept === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = kept;
	}
});

// why: catches a quick verify or a trusted-script lookup whose verdict changes between two runs on the same input
test('U2 repeat: verify.mjs --quick and approve.mjs resolveTrustedVerify run twice return identical verdicts', () => {
	assert.ok(fs.existsSync(VERIFY), 'scripts/verify.mjs exists');
	const first = node(KIT, [VERIFY, '--quick', '--json']);
	const second = node(KIT, [VERIFY, '--quick', '--json']);
	assert.equal(second.status, first.status);
	assert.deepStrictEqual(json(second), json(first));
	const home = makeTemp('u2-home-');
	const empty = makeTemp('u2-home-');
	put(home, { 'kit-install.json': JSON.stringify({ kitRoot: KIT.split(path.sep).join('/'), kitScripts: { 'scripts/verify.mjs': crypto.createHash('sha256').update(fs.readFileSync(VERIFY)).digest('hex') } }) });
	const got = viaApprove(`
		if (typeof m.resolveTrustedVerify !== 'function') return { type: typeof m.resolveTrustedVerify };
		const one = (h) => m.resolveTrustedVerify({ repoRoot: a.repoRoot, home: h });
		return { type: 'function', found: [one(a.home), one(a.home)], none: [one(a.empty), one(a.empty)] };
	`, { repoRoot: repo(), home, empty });
	assert.equal(got.type, 'function', 'approve.mjs exports resolveTrustedVerify');
	assert.equal(got.found[0], got.found[1]);
	same(got.found[0], VERIFY);
	assert.deepEqual(got.none, [null, null]);
});

// why: guards rule:standing-grants - a .claude folder below the root changing what agents may do, or an assertion weakened under a head copy of the check that says it is fine
test('U2 merge-gate checks test-integrity strength-delta receipts and nested .claude/ paths keeping docs/AGENTS.md free', () => {
	const held = (p) => gate.PROTECTED.some((re) => re.test(p));
	for (const p of ['services/x/.claude/approvals.yml', 'services/x/.claude/settings.json', '.claude/settings.json']) assert.equal(held(p), true, `${p} is the owner's merge`);
	for (const p of ['docs/AGENTS.md', 'src/claude.js', 'docs/.claude.md']) assert.equal(held(p), false, `${p} is free`);
	// The base's own copy of the check judges the head: it fails a head whose math.txt says weak and stops on broken.
	const strength = "import fs from 'node:fs';\nconst at = process.argv.indexOf('--retests');\nif (at >= 0) fs.writeFileSync(process.argv[at + 1], '[]\\n');\nconst math = fs.readFileSync('math.txt', 'utf8');\nif (math.includes('broken')) process.exit(2);\nif (math.includes('weak')) { console.log('FAIL  WEAKENED_ASSERTION tests/a.test.mjs'); process.exit(1); }\n";
	const judged = (files) => {
		const s = setup();
		// The base gains the script by name, so the untracked sweep report stays untracked.
		sh(s.work, 'checkout', '-q', 'main');
		fs.mkdirSync(path.join(s.work, 'scripts'), { recursive: true });
		fs.writeFileSync(path.join(s.work, 'scripts/test-integrity.mjs'), strength);
		sh(s.work, 'add', 'scripts/test-integrity.mjs'); sh(s.work, 'commit', '-qm', 'base check'); sh(s.work, 'push', '-q', 'origin', 'main');
		sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
		s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
		cleared(s.work, s.state.pr.headRefOid);
		for (const [file, text] of files) commitOnBranch(s, file, text);
		writeReport(s, report(s.state.pr.headRefOid));
		return gate.check(s.opts);
	};
	const clean = judged([]);
	assert.equal(clean.go, true, clean.faults.join('\n'));
	for (const [what, files] of [
		['a weakened assertion', [['scripts/test-integrity.mjs', 'process.exit(0);\n'], ['math.txt', 'add\nsub\nweak\n']]],
		['a check that could not run', [['math.txt', 'add\nsub\nbroken\n']]],
	]) {
		const r = judged(files);
		assert.equal(r.go, false, what);
		assert.match(r.faults.join('\n'), /test-integrity/i, what);
	}
});

// why: guards rule:standing-grants - a session adding its own approvals file in a nested .claude folder, or typing a red run it never made, and having the gate merge it
// planted: {"file":"user/kit-tools/merge-gate.mjs","was":"/(^|\\/)\\.claude(\\/|$)/i","to":"/^\\.claude(\\/|$)/i"}
test('U2 bypass: merge-gate rejects unsigned red-runs and nested services/x/.claude/approvals.yml without owner approval', async () => {
	const { recordNameOf } = await import('../user/kit-tools/contracts.mjs');
	const nested = setup();
	commitOnBranch(nested, 'services/x/.claude/approvals.yml', 'allow: everything\n');
	writeReport(nested, report(nested.state.pr.headRefOid));
	const held = gate.arm(nested.opts);
	assert.equal(held.armed, false, 'a nested approvals file is the owner\'s merge');
	assert.match(held.faults.join('\n'), /services\/x\/\.claude\/approvals\.yml/);
	assert.deepEqual(merges(nested), []);
	const typed = setup();
	for (const d of [typed.work, fs.realpathSync.native(typed.work)]) {
		const at = path.join(typed.config, 'kit-guard', recordNameOf(d), 'red-run.key');
		fs.mkdirSync(path.dirname(at), { recursive: true });
		fs.writeFileSync(at, crypto.randomBytes(32));
	}
	fs.writeFileSync(path.join(typed.work, '.git', 'kit-red-runs.jsonl'), `${JSON.stringify({ at: '2026-12-01T00:00:00.000Z', commit: typed.sha, short: typed.sha.slice(0, 8), source: 'flow-check red', tests: [{ name: 'a test', redState: 'assertion-fail' }] })}\n`);
	const kept = process.env.KIT_CLAUDE_HOME;
	try {
		process.env.KIT_CLAUDE_HOME = typed.config;
		const r = gate.arm(typed.opts);
		assert.equal(r.armed, false, 'an unsigned red run merges nothing');
		assert.match(r.faults.join('\n'), /kit-red-runs/);
		assert.deepEqual(merges(typed), []);
	} finally {
		if (kept === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = kept;
	}
});

// The kit's gh callers are read from the source: each `gh <noun> <verb> ... --json <fields>` array, its field list a
// literal or a string constant of the same file. scripts/record-gh-contracts.mjs only records fixtures, so it is out.
// why: catches a kit script asking gh for a field the real gh does not have, which fails the call at run time while a fake gh in a test answers it
// planted: {"file":"project/.claude/ci-wait.mjs","was":"'databaseId,name,status,conclusion,url'","to":"'databaseId,name,status,conclusion,link'"}
test('all kit gh --json callers ask only for fields that exist in the real gh', (t) => {
	const callers = ['user/kit-tools/merge-gate.mjs', 'project/.claude/release-check.mjs', 'project/.claude/ci-wait.mjs', 'scripts/release-verify.mjs', 'user/kit-hooks/ci-fix.cjs', 'user/kit-tools/ci-fix.mjs', 'user/kit-tools/watch.mjs'];
	const scanned = ['user', 'project', 'scripts'].flatMap((top) => fs.readdirSync(path.join(KIT, top), { recursive: true }).map((f) => `${top}/${String(f).split(path.sep).join('/')}`))
		.filter((f) => /\.(mjs|cjs|js)$/.test(f) && !f.includes('node_modules') && f !== 'scripts/record-gh-contracts.mjs');
	// The two U2 scripts must be there to be held to the same rule.
	for (const f of ['scripts/verify.mjs', 'scripts/reliability-check.mjs']) assert.ok(scanned.includes(f), `${f} is scanned`);
	const calls = [];
	for (const file of scanned) {
		const text = fs.readFileSync(path.join(KIT, file), 'utf8');
		for (const m of text.matchAll(/['"`](pr|run|release|repo|issue)['"`],\s*['"`](view|list|checks|status)['"`],[^\n]*?['"`]--json['"`](?:,\s*(?:'([^'\n]*)'|"([^"\n]*)"|([A-Za-z_$][\w$]*)))?/g)) {
			const [, noun, verb, single, double, name] = m;
			const fields = single ?? double ?? (name && (text.match(new RegExp(`\\bconst ${name.replace(/[\\$]/g, '\\$&')} = '([^'\\n]*)';`)) || [])[1]);
			assert.ok(fields, `${file}: gh ${noun} ${verb} --json takes a field list this test cannot read`);
			calls.push({ file, noun, verb, fields: fields.split(',') });
		}
	}
	for (const f of callers) assert.ok(calls.some((c) => c.file === f), `${f}: its gh calls are read`);
	assert.ok(calls.length >= 18, `every known call is read: ${calls.length}`);
	const known = new Map();
	for (const { noun, verb } of calls) {
		const key = `${noun} ${verb}`;
		if (known.has(key)) continue;
		// gh given --json with no list prints the fields it has, one to a line, and calls nothing.
		const r = spawnSync('gh', [noun, verb, '--json'], { encoding: 'utf8' });
		const fields = `${r.stdout || ''}\n${r.stderr || ''}`.split(/\r?\n/).filter((l) => /^\s+[A-Za-z]+$/.test(l)).map((l) => l.trim());
		if (!fields.length) {
			assert.ok(!process.env.CI, `CI must read the field list of gh ${key}: ${r.stderr || r.error}`);
			t.skip(`no gh here to list the fields of gh ${key}`);
			return;
		}
		known.set(key, new Set(fields));
	}
	const unknown = calls.flatMap((c) => c.fields.filter((f) => !known.get(`${c.noun} ${c.verb}`).has(f)).map((f) => `${c.file}: gh ${c.noun} ${c.verb} --json ${f}`));
	assert.deepEqual(unknown, []);
});

// why: guards rule:standing-grants - historical red-run rows from removed worktrees never block valid PRs while bad branch rows fail closed, and T3 receipts never satisfy standing-grant auto-merge
test('U2 regression: merge-gate allows removed-worktree historical red-run rows and holds t3 sweeps for owner', () => {
	const key = crypto.randomBytes(32);
	const oldKey = crypto.randomBytes(32);
	const signed = (sha, under = key) => contracts.signProofRow({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 8), source: 'flow-check red', tests: [{ name: 'a test', redState: 'assertion-fail' }] }, under);
	const withRed = (lines) => {
		const t = setup();
		for (const d of [t.work, fs.realpathSync.native(t.work)]) {
			const at = path.join(t.config, 'kit-guard', contracts.recordNameOf(d), 'red-run.key');
			fs.mkdirSync(path.dirname(at), { recursive: true });
			fs.writeFileSync(at, key);
		}
		fs.writeFileSync(path.join(t.work, '.git', 'kit-red-runs.jsonl'), lines(t).map((r) => JSON.stringify(r)).join('\n') + '\n');
		return t;
	};
	const kept = process.env.KIT_CLAUDE_HOME;
	try {
		const offBranchSha = 'd'.repeat(40);
		const ok = withRed((t) => [signed(offBranchSha, oldKey), signed(t.sha, key)]);
		process.env.KIT_CLAUDE_HOME = ok.config;
		const passRes = gate.check(ok.opts);
		assert.equal(passRes.go, true, passRes.faults.join('; '));

		const badBranch = withRed((t) => [signed(offBranchSha, oldKey), signed(t.sha, oldKey)]);
		process.env.KIT_CLAUDE_HOME = badBranch.config;
		const badBranchRes = gate.check(badBranch.opts);
		assert.equal(badBranchRes.go, false);
		assert.match(badBranchRes.faults.join('\n'), /kit-red-runs/);

		const unsignedOld = withRed((t) => {
			const { hmac, alg, ...rest } = signed(offBranchSha, oldKey);
			return [rest, signed(t.sha, key)];
		});
		process.env.KIT_CLAUDE_HOME = unsignedOld.config;
		const unsignedOldRes = gate.check(unsignedOld.opts);
		assert.equal(unsignedOldRes.go, false);
		assert.match(unsignedOldRes.faults.join('\n'), /kit-red-runs/);
	} finally {
		if (kept === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = kept;
	}
	// T3 receipts remain the lead's word, so merge-gate holds the PR for the owner even when draft.
	for (const isDraft of [false, true]) {
		const t3 = setup();
		t3.state.pr.isDraft = isDraft;
		const logFile = path.join(t3.work, '.git', 'kit-sweep-approvals.jsonl');
		const contract = path.join(t3.work, 'reports/sweeps/c.json');
		fs.rmSync(logFile);
		for (const entry of [
			{ kind: 'decision', contract, hash: 'c', tier: 'feature', agents: 1, decision: 'approved', head: t3.sha },
			{ kind: 'outcome', contract, tokens: 10, t3: true },
		]) {
			const prevLines = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : [];
			fs.appendFileSync(logFile, `${JSON.stringify({ time: '2026-11-05T00:00:00.000Z', ...entry, prev: prevLines.length ? logSha(prevLines[prevLines.length - 1]) : '' })}\n`);
		}
		const res = gate.arm(t3.opts);
		assert.equal(res.armed, false);
		assert.match(res.faults.join('\n'), /closed with T3 receipts/);
		assert.deepEqual(res.owed, []);
		assert.deepEqual(merges(t3), []);
	}
});

// why: guards rule:standing-grants - checkCommonDir rejects link/spoofed .git, verify --quick runs coherence-audit on linked kit trees and checks all skill twins/base-parity/motion flags, reliability-check validates base and unions tables case-insensitively and runs in CI, and merge-gate holds missing or non-empty retest receipts
// planted: {"file":"user/kit-tools/merge-gate.mjs","was":"if (retests.length > 0)","to":"if (false && retests.length > 0)"}
test('U2 sweep hardening: checkCommonDir, verify, reliability-check, and merge-gate retest receipt fail closed', () => {
	// R7-F1: checkCommonDir rejects junctions/symlinks, missing commondir, and non-.git commonDir.
	assert.equal(typeof contracts.checkCommonDir, 'function', 'contracts.checkCommonDir missing');
	const realRepo = repo();
	const linkedGit = makeTemp('u2-link-git-');
	fs.symlinkSync(path.join(realRepo, '.git'), path.join(linkedGit, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.equal(contracts.checkCommonDir(linkedGit).ok, false, 'junction/symlink .git must be refused');
	const spoof = makeTemp('u2-spoof-git-');
	put(spoof, {
		'fake-common/HEAD': 'ref: refs/heads/main\n',
		'fake-common/worktrees/w/HEAD': 'ref: refs/heads/wt\n',
		'fake-common/worktrees/w/commondir': '../..\n',
		'fake-common/worktrees/w/gitdir': `${path.join(spoof, '.git')}\n`,
		'.git': `gitdir: ${path.join(spoof, 'fake-common', 'worktrees', 'w')}\n`,
	});
	assert.equal(contracts.checkCommonDir(spoof).ok, false, 'commonDir not named .git must be refused');
	const noCommon = makeTemp('u2-nocommon-');
	put(noCommon, { 'wt/HEAD': 'ref: refs/heads/main\n', '.git': `gitdir: ${path.join(noCommon, 'wt')}\n` });
	assert.equal(contracts.checkCommonDir(noCommon).ok, false, 'missing commondir must be refused');

	// R5-F1 & R2-F3: merge-gate strengthFaults refuses exit-0 with no receipt and non-empty retests.json.
	const judgedWith = (scriptBody) => {
		const s = setup();
		sh(s.work, 'checkout', '-q', 'main');
		put(s.work, { 'scripts/test-integrity.mjs': scriptBody });
		sh(s.work, 'add', 'scripts/test-integrity.mjs'); sh(s.work, 'commit', '-qm', 'base integrity'); sh(s.work, 'push', '-q', 'origin', 'main');
		sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
		s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
		cleared(s.work, s.state.pr.headRefOid);
		writeReport(s, report(s.state.pr.headRefOid));
		return gate.check(s.opts);
	};
	const noReceipt = judgedWith('process.exit(0);\n');
	assert.equal(noReceipt.go, false, 'exit 0 with no retest receipt must fail closed');
	assert.match(noReceipt.faults.join('\n'), /retest receipt/i);
	const hasRetest = judgedWith("import fs from 'node:fs';\nconst at = process.argv.indexOf('--retests');\nif (at >= 0) fs.writeFileSync(process.argv[at + 1], JSON.stringify([{ kind: 'retest', file: 'tests/a.test.mjs' }]));\n");
	assert.equal(hasRetest.go, false, 'non-empty retests.json must hold for owner');
	assert.match(hasRetest.faults.join('\n'), /retest/i);

	// R7-F2 & R7-F6: verify --quick runs coherence-audit on another kit tree, checks all 10 skill twins, --motion honors mnemonicPrefix and rejects bare --model.
	const foreignKit = repo();
	put(foreignKit, {
		'kit.config.json': '{}',
		'scripts/kit.mjs': '// stub\n',
		'rules/bad.md': '# broken\n',
		'user/skills/adr/audit.mjs': '// a\n',
		'project/.agents/skills/adr/audit.mjs': '// b\n',
	});
	const q = spawnSync(process.execPath, [VERIFY, '--quick', '--json'], { cwd: foreignKit, encoding: 'utf8' });
	assert.equal(q.status, 1, 'verify --quick on broken foreign kit tree must fail');
	const qJson = JSON.parse(q.stdout);
	assert.equal(qJson.ok, false);
	assert.ok(qJson.twins.some((t) => t.source === 'user/skills/adr/audit.mjs' && t.same === false), 'adr/audit.mjs twin drift must be checked');

	const motRepo = repo();
	sh(motRepo, 'config', 'diff.mnemonicPrefix', 'true');
	const motBase = sh(motRepo, 'rev-parse', 'HEAD');
	commit(motRepo, { 'a.css': '.x { transition: opacity 150ms; }\n' }, 'add motion');
	const mot = spawnSync(process.execPath, [VERIFY, '--motion', motBase, '--json'], { cwd: motRepo, encoding: 'utf8' });
	assert.equal(mot.status, 0, mot.stderr);
	assert.equal(JSON.parse(mot.stdout).motion, true, 'motion detected even with diff.mnemonicPrefix=true');
	const bareModel = spawnSync(process.execPath, [VERIFY, '--motion', motBase, '--model'], { cwd: motRepo, encoding: 'utf8' });
	assert.equal(bareModel.status, 2, 'bare trailing --model must exit 2');

	// R7-F3: reliability-check verifies --base commit, unions base+HEAD trigger tables case-insensitively, expands paths, and is wired in ci.yml.
	const relRepo = repo();
	const tableText = fs.readFileSync(TRIGGERS, 'utf8');
	commit(relRepo, { 'docs/evals/reliability-triggers.json': tableText }, 'add triggers');
	const relBase = sh(relRepo, 'rev-parse', 'HEAD');
	// PR narrows HEAD table to dummy only while touching project/.claude/cli.mjs, project/.agents/skills/pre-pr-sweep/approve.mjs, and scripts/round-zero.mjs.
	commit(relRepo, {
		'docs/evals/reliability-triggers.json': JSON.stringify({ triggers: [{ id: 'dummy', phase: 'pr', paths: ['^never$'] }] }),
		'project/.claude/cli.mjs': '// edit\n',
		'project/.agents/skills/pre-pr-sweep/approve.mjs': '// edit\n',
		'scripts/round-zero.mjs': '// edit\n',
	}, 'disarm and touch');
	const badRange = spawnSync(process.execPath, [RELIABILITY, '--phase', 'pr', '--base', `${relBase}..HEAD`, '--json'], { cwd: relRepo, encoding: 'utf8' });
	assert.equal(badRange.status, 2, 'range in --base must exit 2');
	const relRun = spawnSync(process.execPath, [RELIABILITY, '--phase', 'pr', '--base', relBase, '--json'], { cwd: relRepo, encoding: 'utf8' });
	assert.equal(relRun.status, 0, relRun.stderr);
	const firedIds = JSON.parse(relRun.stdout).fired.map((x) => x.id);
	assert.ok(firedIds.includes('hooks-pr'), `base hooks-pr must still fire: ${firedIds}`);
	assert.ok(firedIds.includes('gate-tools-pr'), `base gate-tools-pr must still fire: ${firedIds}`);
	assert.ok(firedIds.includes('trigger-table-pr'), `base trigger-table-pr must still fire: ${firedIds}`);
	const ciText = fs.readFileSync(path.join(KIT, '.github/workflows/ci.yml'), 'utf8');
	assert.match(ciText, /reliability-check\.mjs\s+--phase\s+pr\s+--base/, 'ci.yml must run reliability-check.mjs --phase pr');
});
