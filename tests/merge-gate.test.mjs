// Tests for the merge gate (user/kit-tools/merge-gate.mjs): a real git repo with a bare origin, the kit's real
// audits, and a fake gh that answers from a state object and records every call.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { check, arm, disarm, autofix, live, status, PROTECTED, toolPath } from '../user/kit-tools/merge-gate.mjs';
import * as trackB from '../user/kit-tools/merge-gate.mjs';
import { writeShims } from '../scripts/kit.mjs';

// Every temp folder a test makes lands under this one root, removed at exit: os.tmpdir() reads these on each call and children inherit them.
// kit-temp.cjs also removes it on a signal, and the next run sweeps it after a kill.
const tmpRoot = kitTemp.sessionRoot();
const { makeTemp } = kitTemp;

const KIT = path.resolve('.');
// The test's own git runs no hooks: the work repo's pre-push is the gate's hold, not a step of the test.
const sh = (cwd, ...a) => {
	const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};
const TITLE = 'feat: add a subtract function';
const BODY = '## Math: add a subtract function\n<!-- pr-body:lean-v4 -->\n\nThe math module can now subtract.\n\n### 1. Subtract\nWhat: New sub(a, b) export.\nWhy: Callers need a subtract.\nBefore: only add existed.\nAfter: sub(a, b) returns the difference.\n\n### Safety checks and rollback\nNo user-facing change. Rollback is one revert of the merge commit.\n\n**End Human Review**\n---\n**Start Agent Review**\n\n<details>\n<summary>Catch-up record</summary>\n\n- Triage tier: privacy, supply chain, legal, code security, and secrets or account information are clean.\n\n</details>\n';
const report = (branch, sha, extra = '') => `# Sweep: subtract\n\n- **Tier:** feature\n- **Date:** 2026-11-05\n- **Branch:** ${branch} at ${sha.slice(0, 7)}\n- **Covers:** ${sha}\n- **Layers:** plan 0, CI 0, sweep 0, escaped 0\n\n## Result\nPrivacy: clean. Supply chain: clean. Legal: clean. Security: clean. Gaps and scaling: clean.\nVersion goal alignment: YES\n${extra}`;

// approve.mjs's log: each line chained to the one before, in the repo's git folder.
const logSha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
function appendLog(work, entry) {
	const f = path.join(work, '.git', 'kit-sweep-approvals.jsonl');
	const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
	fs.appendFileSync(f, JSON.stringify({ time: '2026-11-05T00:00:00.000Z', ...entry, prev: lines.length ? logSha(lines[lines.length - 1]) : '' }) + '\n');
}
function cleared(work, sha, decision = {}, outcome = {}) {
	const contract = path.join(work, 'reports/sweeps/c.json');
	appendLog(work, { kind: 'decision', contract, hash: 'c', tier: 'feature', agents: 1, decision: 'approved', head: sha, ...decision });
	if (outcome) appendLog(work, { kind: 'outcome', contract, tokens: 10, ...outcome });
}

function setup() {
	const root = makeTemp('merge-gate-');
	// Named as GitHub names it, so the gate's check that origin is the PR's repo reads it as o/r.
	const origin = path.join(root, 'github.com', 'o', 'r.git');
	const work = path.join(root, 'work');
	const config = path.join(root, 'config');
	sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
	sh(root, 'clone', '-q', origin, work);
	sh(work, 'config', 'user.name', 't'); sh(work, 'config', 'user.email', 't@t');
	// The push hold the kit installs, outside the repo as install puts it.
	const hooks = path.join(root, 'kit-hooks');
	fs.mkdirSync(hooks);
	fs.copyFileSync(path.join(KIT, 'project/.githooks/pre-push'), path.join(hooks, 'pre-push'));
	sh(work, 'config', 'core.hooksPath', hooks);
	sh(work, 'checkout', '-q', '-b', 'main');
	fs.mkdirSync(path.join(work, '.claude'));
	for (const f of fs.readdirSync(path.join(KIT, 'project/.claude'))) {
		if (/\.(mjs|cjs|json)$/.test(f)) fs.copyFileSync(path.join(KIT, 'project/.claude', f), path.join(work, '.claude', f));
	}
	fs.writeFileSync(path.join(work, 'math.txt'), 'add\n');
	// The project's consent to the grant (adapter row A27).
	fs.mkdirSync(path.join(work, 'standards'));
	fs.writeFileSync(path.join(work, 'standards', 'project-adapter.md'), '| Row | Field | Rule | Value |\n|---|---|---|---|\n| A27 | Standing grants | Standing Grants | `merge through the merge gate; auto-fix push` |\n');
	sh(work, 'add', '-A'); sh(work, 'commit', '-qm', 'base'); sh(work, 'push', '-q', 'origin', 'main');
	sh(work, 'checkout', '-q', '-b', 'feat/subtract');
	fs.writeFileSync(path.join(work, 'math.txt'), 'add\nsub\n');
	sh(work, 'commit', '-qam', 'sub'); sh(work, 'push', '-q', 'origin', 'feat/subtract');
	const sha = sh(work, 'rev-parse', 'HEAD');
	fs.mkdirSync(path.join(work, 'reports', 'sweeps'), { recursive: true });
	fs.writeFileSync(path.join(work, 'reports', 'sweeps', 'sub.md'), report('feat/subtract', sha));
	cleared(work, sha);
	for (const s of ['pre-pr-sweep', 'release-notes']) {
		fs.mkdirSync(path.join(config, 'skills', s), { recursive: true });
		fs.copyFileSync(path.join(KIT, 'user/skills', s, 'audit.mjs'), path.join(config, 'skills', s, 'audit.mjs'));
	}
	if (fs.existsSync(path.join(KIT, 'user/skills/skill-path-core.mjs'))) {
		fs.copyFileSync(path.join(KIT, 'user/skills/skill-path-core.mjs'), path.join(config, 'skills', 'skill-path-core.mjs'));
	}
	// The release-notes audit starts git through the helper install lays beside the PR audits (build 23).
	if (fs.existsSync(path.join(KIT, 'user/kit-tools/audits/safe-spawn.cjs'))) {
		fs.mkdirSync(path.join(config, 'kit-tools', 'audits'), { recursive: true });
		fs.copyFileSync(path.join(KIT, 'user/kit-tools/audits/safe-spawn.cjs'), path.join(config, 'kit-tools', 'audits', 'safe-spawn.cjs'));
	}
	const state = {
		pr: { number: 7, state: 'OPEN', isDraft: false, isCrossRepository: false, headRefName: 'feat/subtract', headRefOid: sha, baseRefName: 'main', title: TITLE, body: BODY, url: 'https://github.com/o/r/pull/7' },
		repo: { full_name: 'o/r', html_url: 'https://github.com/o/r', allow_auto_merge: true, delete_branch_on_merge: true },
		baseTip: null,
		protection: { contexts: ['kit-tests'], checks: [], strict: true },
		rules: [],
		release: { tagName: 'v1.2.0', body: 'Plans now sync between devices.\n' },
		mergeStatus: 0,
		armOnMerge: true,
		disarmHolds: true,
		armed: false,
		// The CI the head ran (#188): one finished run with one finished job, as on a green PR; a test overrides what it needs.
		ci: { runs: [{ id: 101, status: 'completed', conclusion: 'success' }], total: undefined, jobs: undefined, jobsTotal: undefined, runsRes: null, jobsRes: null, queried: [] },
		calls: [],
	};
	const run = (cmd, args, cwd, env) => {
		if (cmd !== 'gh') {
			const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env });
			return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
		}
		state.calls.push(args.join(' '));
		const ok = (o) => ({ status: 0, stdout: JSON.stringify(o), stderr: '' });
		const no = { status: 1, stdout: '', stderr: 'HTTP 404' };
		// Like the real gh, it answers only the fields asked for, so a field dropped from a list goes missing here too.
		if (args[0] === 'pr' && args[1] === 'view' && state.readBackFails && args.includes('autoMergeRequest,state')) return no;
		if (args[0] === 'pr' && args[1] === 'view') {
			const full = { state: 'OPEN', ...state.pr, autoMergeRequest: state.armed ? { mergeMethod: 'SQUASH' } : null };
			return ok(Object.fromEntries(args[args.indexOf('--json') + 1].split(',').filter((k) => k in full).map((k) => [k, full[k]])));
		}
		if (args[0] === 'api' && args[1] === 'repos/{owner}/{repo}') return state.repo ? ok(state.repo) : no;
		// The paths are matched whole, so a wrong name in them reads nothing, as on GitHub; a base with a slash in its
		// name is sent encoded.
		const b = encodeURIComponent(state.pr.baseRefName);
		if (args[0] === 'api' && args[1] === `repos/o/r/branches/${b}/protection/required_status_checks`) return state.protection ? ok(state.protection) : no;
		if (args[0] === 'api' && args[1] === `repos/o/r/rules/branches/${b}?per_page=100`) return ok(state.rules);
		if (args[0] === 'api' && args[1] === `repos/o/r/branches/${b}`) {
			return ok({ commit: { sha: state.baseTip ?? spawnSync('git', ['rev-parse', `refs/remotes/origin/${state.pr.baseRefName}`], { cwd, encoding: 'utf8' }).stdout.trim() } });
		}
		// #217 Track B: the base branch's last finished push run. Green unless a test sets state.mainRuns; a test may also set it to a 404.
		if (args[0] === 'api' && args[1] === `repos/o/r/actions/runs?branch=${b}&event=push&status=completed&per_page=1`) {
			if (state.mainRuns === 'unreadable') return no;
			return ok(state.mainRuns ?? { total_count: 1, workflow_runs: [{ id: 99, status: 'completed', conclusion: 'success' }] });
		}
		// The runs are answered for the PR's head only, so a query for any other commit finds none, as on GitHub.
		const ciRuns = args[0] === 'api' && /^repos\/o\/r\/actions\/runs\?head_sha=([0-9a-f]*)&per_page=100$/.exec(args[1] || '');
		if (ciRuns) {
			state.ci.queried.push(ciRuns[1]);
			if (state.ci.runsRes) return state.ci.runsRes;
			const live = ciRuns[1] === state.pr.headRefOid ? state.ci.runs : [];
			return ok({ total_count: state.ci.total ?? live.length, workflow_runs: live });
		}
		const ciJobs = args[0] === 'api' && /^repos\/o\/r\/actions\/runs\/(\d+)\/jobs\?per_page=100$/.exec(args[1] || '');
		if (ciJobs) {
			if (state.ci.jobsRes) return state.ci.jobsRes;
			const jobs = state.ci.jobs?.[ciJobs[1]] ?? [{ id: 1, status: 'completed', conclusion: 'success' }];
			return ok({ total_count: state.ci.jobsTotal ?? jobs.length, jobs });
		}
		if (args[0] === 'pr' && args[1] === 'merge' && args.includes('--disable-auto')) { if (state.disarmHolds) state.armed = false; return { status: 0, stdout: '', stderr: '' }; }
		if (args[0] === 'pr' && args[1] === 'merge') { state.armed = state.mergeStatus === 0 && state.armOnMerge; return { status: state.mergeStatus, stdout: '', stderr: state.mergeStatus ? 'refused' : '' }; }
		if (args[0] === 'release') return ok(Object.fromEntries(args[args.indexOf('--json') + 1].split(',').filter((k) => k in state.release).map((k) => [k, state.release[k]])));
		return no;
	};
	// localOrigin: origin here is a local folder named as GitHub names the repo; only a test passes it.
	return { root, work, config, state, run, sha, opts: { pr: 7, cwd: work, config, run, localOrigin: true } };
}
const merges = (s) => s.state.calls.filter((c) => c.startsWith('pr merge'));
// A change made on the base and merged into the branch, with the branch's sweep moved to the new head.
function changeBase(s, change) {
	sh(s.work, 'checkout', '-q', 'main');
	change();
	sh(s.work, 'add', '-A'); sh(s.work, 'commit', '-qm', 'base change'); sh(s.work, 'push', '-q', 'origin', 'main');
	sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	cleared(s.work, s.state.pr.headRefOid);
	rewrite(s, report('feat/subtract', s.state.pr.headRefOid));
}
const commitOnBranch = (s, file, text, clear = true) => {
	fs.mkdirSync(path.dirname(path.join(s.work, file)), { recursive: true });
	fs.writeFileSync(path.join(s.work, file), text);
	sh(s.work, 'add', '-A', '--', file); sh(s.work, 'commit', '-qm', `change ${file}`);
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	if (clear) cleared(s.work, s.state.pr.headRefOid);
};

// The 1.22.0 sweep (N1): the strict up-to-date check makes a branch take main after its sweep. What main brought is
// not the branch's change; an edit made inside the merge still is.
const mainMoves = (s) => {
	sh(s.work, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(s.work, 'other-pr.txt'), 'another PR\n');
	sh(s.work, 'add', 'other-pr.txt'); sh(s.work, 'commit', '-qm', 'another PR lands'); sh(s.work, 'push', '-q', 'origin', 'main');
	sh(s.work, 'checkout', '-q', 'feat/subtract');
};
// why: guards rule:standing-grants
test('merge gate: a branch brought up to date with main after its sweep still arms, unless the merge edits something', () => {
	const s = setup();
	mainMoves(s);
	sh(s.work, 'merge', '-q', 'main', '-m', 'take main');
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	const r = arm(s.opts);
	assert.equal(r.armed, true, r.faults.join('\n'));
	const t = setup();
	mainMoves(t);
	sh(t.work, 'merge', '-q', '--no-commit', 'main');
	fs.writeFileSync(path.join(t.work, 'other-pr.txt'), 'changed inside the merge\n');
	sh(t.work, 'add', 'other-pr.txt'); sh(t.work, 'commit', '-qm', 'take main');
	t.state.pr.headRefOid = sh(t.work, 'rev-parse', 'HEAD');
	const n = check(t.opts);
	assert.equal(n.go, false);
	assert.match(n.faults.join('\n'), /changed after the sweep covered .* other-pr\.txt/);
});
// why: guards rule:standing-grants
test('merge gate: a PR that passes every check is armed, pinned to the checked head, read back and logged', () => {
	const s = setup();
	const r = arm(s.opts);
	assert.equal(r.armed, true, r.faults.join('\n'));
	assert.deepEqual(merges(s), [`pr merge 7 --auto --squash --match-head-commit ${s.sha}`]);
	const log = fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate.log'), 'utf8');
	assert.match(log, new RegExp(`ARMED https://github.com/o/r/pull/7 ${s.sha} required=kit-tests`));
});

// The second pass on 1.25.1 (role 4): with V3 the hooks folder holds the kit's shims, which check the guards from outside
// and then exec the project's .githooks/pre-push. The hold is read through the shim, so the gate still arms.
// why: guards rule:standing-grants
// Legacy: the exec '<path>' shim install wrote before 1.26.0, still read for a project not yet reinstalled.
test('merge gate: under the kit\'s hook shims the push hold is read in the hook the shim runs', () => {
	const s = setup();
	const own = path.join(s.root, 'own-hooks');
	fs.mkdirSync(own);
	fs.copyFileSync(path.join(KIT, 'project/.githooks/pre-push'), path.join(own, 'pre-push'));
	const target = `${own.split(path.sep).join('/')}/pre-push`.replace(/'/g, `'\\''`);
	const shim = (to) => ['#!/bin/sh', '# The kit\'s hook shim (V3): the guard files are checked from outside the project before the project\'s hook runs.', 'NODE_OPTIONS=; export NODE_OPTIONS', `exec '${to}' "$@"`, ''].join('\n');
	fs.writeFileSync(path.join(s.root, 'kit-hooks', 'pre-push'), shim(target));
	const r = arm(s.opts);
	assert.equal(r.armed, true, r.faults.join('\n'));
	const t = setup();
	fs.writeFileSync(path.join(t.root, 'own-hooks-pre-push'), '#!/bin/sh\nexit 0\n');
	fs.writeFileSync(path.join(t.root, 'kit-hooks', 'pre-push'), shim(`${t.root.split(path.sep).join('/')}/own-hooks-pre-push`));
	const n = arm(t.opts);
	assert.equal(n.armed, false);
	assert.ok(n.faults.some((f) => /no push hold: .*own-hooks-pre-push does not stop/.test(f)), n.faults.join('\n'));
});

// 1.33.0: from 1.26.0 the shims install writes run a checked copy (exec "$run"), and the test above still built the
// old exec '<path>' form by hand, so every real arm said "no push hold". The shim here is the one install writes.
// why: guards rule:standing-grants
test('merge gate: the push hold is read through the shim install really writes', () => {
	for (const [hook, armed] of [[path.join(KIT, 'project/.githooks/pre-push'), true], [null, false]]) {
		const s = setup();
		fs.mkdirSync(path.join(s.work, '.githooks'), { recursive: true });
		if (hook) fs.copyFileSync(hook, path.join(s.work, '.githooks', 'pre-push'));
		else fs.writeFileSync(path.join(s.work, '.githooks', 'pre-push'), '#!/bin/sh\nexit 0\n');
		writeShims(s.root, path.join(s.root, 'kit-hooks'), s.work.split(path.sep).join('/'));
		const r = arm(s.opts);
		assert.equal(r.armed, armed, r.faults.join('\n'));
		if (!armed) assert.ok(r.faults.some((f) => /no push hold: .*\.githooks[\\/]pre-push does not stop/.test(f)), r.faults.join('\n'));
	}
});

// M30: the canned gh above can answer in shapes the real gh never gives. The field names are checked live below;
// this holds each canned answer's types, and the api answers' shapes, to what the real gh said (recorded by
// scripts/record-gh-contracts.mjs; re-record after a gh upgrade).
// why: guards rule:standing-grants
test('merge gate: the canned gh answers with the types and shapes the real gh gave for every read the gate makes', () => {
	const rec = JSON.parse(fs.readFileSync(path.join(KIT, 'tests/contracts/gh.json'), 'utf8'));
	const src = fs.readFileSync(path.join(KIT, 'user/kit-tools/merge-gate.mjs'), 'utf8');
	const fake = setup().state;
	const type = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
	for (const list of new Set([...src.matchAll(/'--json', '([^']+)'/g)].map((m) => m[1]))) {
		const c = rec.calls.find((x) => x.args.includes(list));
		assert.ok(c, `no real answer recorded for --json ${list}: run scripts/record-gh-contracts.mjs`);
		assert.equal(c.status, 0, `real ${rec.version} refused --json ${list}: ${c.stderr}`);
		const canned = list.includes('tagName') ? fake.release : { state: 'OPEN', autoMergeRequest: null, statusCheckRollup: [], reviewDecision: '', labels: [], ...fake.pr };
		for (const k of list.split(',')) {
			if (k !== 'autoMergeRequest') assert.equal(type(canned[k]), type(c.json[k]), `${k} is a ${type(c.json[k])} in real gh`);
		}
	}
	const call = (end) => {
		const c = rec.calls.find((x) => x.args[0] === 'api' && x.args[1] === (end.startsWith('repos/') ? end : `repos/o/r${end}`));
		assert.ok(c, `no real answer recorded for api ${end}`);
		return c;
	};
	const api = (end) => {
		const c = call(end);
		assert.equal(c.status, 0, `real api ...${end}: ${c.stderr}`);
		return c.json;
	};
	const repo = api('repos/{owner}/{repo}');
	for (const k of Object.keys(fake.repo)) assert.equal(type(repo[k]), type(fake.repo[k]), `repo ${k} is a ${type(repo[k])} in real gh`);
	// A base held by a ruleset alone has no classic protection: GitHub answers 404, and the gate reads the rules.
	const prot = call('/branches/main/protection/required_status_checks');
	if (prot.status === 0) for (const k of Object.keys(fake.protection)) assert.equal(type(prot.json[k]), 'array', `protection ${k}`);
	else assert.match(prot.stderr, /HTTP 404/);
	const rules = api('/rules/branches/main?per_page=100');
	assert.equal(type(rules), 'array');
	const needed = rules.filter((r) => r.type === 'required_status_checks').flatMap((r) => r.parameters.required_status_checks);
	assert.ok(prot.status === 0 || needed.length, 'the real base names its required checks in protection or a ruleset');
	for (const c of needed) assert.equal(type(c.context), 'string');
	assert.match(api('/branches/main').commit.sha, /^[0-9a-f]{40}$/);
});

// why: guards rule:standing-grants
test('merge gate: check never arms, even on GO', () => {
	const s = setup();
	assert.equal(check(s.opts).go, true);
	assert.equal(merges(s).length, 0);
});

// Each case breaks one condition; the gate must say which and arm nothing.
const CASES = [
	['the kill switch', (s) => fs.writeFileSync(path.join(s.config, 'autonomy-off'), ''), /kill switch/],
	// The build 13 sweep: Explorer's new text file hides ".txt", so the switch a person makes is often this one.
	['the kill switch as a text file', (s) => fs.writeFileSync(path.join(s.config, 'autonomy-off.txt'), ''), /kill switch/],
	['a closed PR', (s) => { s.state.pr.state = 'CLOSED'; }, /not open/],
	['a draft', (s) => { s.state.pr.isDraft = true; }, /draft/],
	['a fork', (s) => { s.state.pr.isCrossRepository = true; }, /another repository/],
	['a working copy off the head', (s) => { s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD~1'); }, /not the PR's head/],
	['a failed repo read', (s) => { s.state.repo = null; }, /could not read the repository/],
	['a repo read that lands on another repo', (s) => { s.state.repo.html_url = 'https://github.com/x/y'; }, /not the repo of PR 7/],
	['a repo whose name starts the same as the PR repo', (s) => { s.state.pr.url = 'https://github.com/o/r2/pull/7'; }, /not the repo of PR 7/],
	['a repo read with no address', (s) => { delete s.state.repo.html_url; }, /not the repo of PR 7/],
	['a same-named repo on another host', (s) => { s.state.pr.url = 'https://ghe.example/o/r/pull/7'; }, /not the repo of PR 7/],
	['a repo name that is not owner/name', (s) => { s.state.repo.full_name = 'o/r?x=1#'; }, /not the repo of PR 7/],
	['settings this login cannot see', (s) => { delete s.state.repo.allow_auto_merge; delete s.state.repo.delete_branch_on_merge; }, /cannot read/],
	['a setting that is not true', (s) => { s.state.repo.allow_auto_merge = 'false'; }, /allow auto-merge/],
	['a branch delete setting that is not true', (s) => { s.state.repo.delete_branch_on_merge = 'false'; }, /delete branches on merge/],
	['a base moved locally with no fetch refspec', (s) => {
		commitOnBranch(s, '.github/x.yml', 'x\n');
		sh(s.work, 'config', '--unset-all', 'remote.origin.fetch');
		sh(s.work, 'update-ref', 'refs/remotes/origin/main', s.state.pr.headRefOid);
	}, /gate or rule paths/],
	['a tag named like the base, at the head', (s) => {
		commitOnBranch(s, '.github/x.yml', 'x\n');
		sh(s.work, 'tag', 'origin/main', s.state.pr.headRefOid);
	}, /gate or rule paths/],
	['a replace ref that hides the head', (s) => {
		const clean = s.sha;
		commitOnBranch(s, '.github/x.yml', 'x\n');
		sh(s.work, 'replace', s.state.pr.headRefOid, clean);
	}, /gate or rule paths/],
	['a grafts file', (s) => {
		fs.mkdirSync(path.join(s.work, '.git', 'info'), { recursive: true });
		fs.writeFileSync(path.join(s.work, '.git', 'info', 'grafts'), `${s.sha}\n`);
	}, /grafts/],
	['a failed read of the base tip', (s) => { s.state.baseTip = ''; }, /could not read the tip/],
	['an origin that is another repo', (s) => {
		const other = path.join(s.root, 'other.git');
		sh(s.root, 'clone', '-q', '--bare', path.join(s.root, 'github.com', 'o', 'r.git'), other);
		sh(s.work, 'push', '-q', other, 'HEAD:main');
		s.state.baseTip = sh(s.work, 'rev-parse', 'refs/remotes/origin/main');
		sh(s.work, 'remote', 'set-url', 'origin', other);
	}, /GitHub's base/],
	['auto-merge not allowed', (s) => { s.state.repo.allow_auto_merge = false; }, /allow auto-merge/],
	['no branch delete on merge', (s) => { s.state.repo.delete_branch_on_merge = false; }, /delete branches on merge/],
	['no required check', (s) => { s.state.protection = null; }, /requires no status check/],
	['a workflow change', (s) => commitOnBranch(s, '.github/workflows/ci.yml', 'x\n'), /gate or rule paths.*\.github\/workflows\/ci\.yml/],
	['a loaded rule change', (s) => commitOnBranch(s, 'AGENTS.md', 'x\n'), /gate or rule paths.*AGENTS\.md/],
	['no sweep report', (s) => fs.rmSync(path.join(s.work, 'reports'), { recursive: true }), /no sweep report/],
	['a report with no Covers line', (s) => fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.sha).replace(/- \*\*Covers:.*\n/, '')), /Covers/],
	['code changed after the sweep', (s) => commitOnBranch(s, 'math.txt', 'add\nsub\nmul\n'), /never reviewed: math\.txt/],
	['a sweep report that fails its audit', (s) => fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.sha, '\n| ID | Severity | Finding |\n|---|---|---|\n| S1 | high | leaks a token | DEFERRED |\n')), /fails its audit/],
	['a body that fails its audit', (s) => { s.state.pr.body = `${BODY}\n**Changes**\n`; }, /live PR body fails/],
	// 1.22.0: the 1.21.0 and 1.21.1 carry-overs, each a way the gate could arm what it should not.
	['a read that leaves out the draft field', (s) => { delete s.state.pr.isDraft; }, /draft/],
	['a read that leaves out the fork field', (s) => { delete s.state.pr.isCrossRepository; }, /another repository/],
	['a check whose result went stale', (s) => { s.state.pr.statusCheckRollup = [{ name: 'kit-tests', status: 'COMPLETED', conclusion: 'STALE' }]; }, /checks are failing: kit-tests/],
	['a required-check answer of the wrong shape', (s) => { s.state.protection = { contexts: 'kit-tests', checks: null }; }, /could not read the required checks/],
	['a base that does not need the branch up to date', (s) => { s.state.protection.strict = false; }, /up to date/],
	// The K61 sweep: up to date counts only from a source that also requires a check.
	['a strict ruleset with no check of its own', (s) => { s.state.protection.strict = false; s.state.rules = [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [] } }]; }, /up to date/],
	['a link named like a gate folder', (s) => {
		const blob = sh(s.work, 'hash-object', '-w', 'math.txt');
		sh(s.work, 'update-index', '--add', '--cacheinfo', `120000,${blob},.githooks`);
		sh(s.work, 'commit', '-qm', 'link');
		s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
		cleared(s.work, s.state.pr.headRefOid);
	}, /gate or rule paths.*\.githooks/],
	['an uncommitted change in the working copy', (s) => fs.writeFileSync(path.join(s.work, 'math.txt'), 'add\nsub\nlocal\n'), /uncommitted/],
	// The 1.22.0 sweep (G5): an index flag hides an edit from git status, and the audits would read the edited text.
	...['--assume-unchanged', '--skip-worktree'].map((flag) => [`a tracked file hidden by ${flag}`, (s) => { sh(s.work, 'update-index', flag, 'math.txt'); fs.writeFileSync(path.join(s.work, 'math.txt'), 'add\nsub\nhidden\n'); }, /hides math\.txt/]),
	['a clearing logged by a short hash', (s) => { freshLog(s); cleared(s.work, s.sha.slice(0, 7)); }, /never cleared/],
	['no push hold', (s) => sh(s.work, 'config', '--unset', 'core.hooksPath'), /no push hold: core\.hooksPath is not set/],
	// Handoff item 17: the owner's allow rule reaches every repo; each project consents in its own adapter.
	['a project whose adapter grants no merge', (s) => changeBase(s, () => fs.writeFileSync(path.join(s.work, 'standards', 'project-adapter.md'), '| A27 | Standing grants | Standing Grants | `none` |\n')), /A27 on the base grants no merge \(none\)/],
	['a base with no adapter', (s) => changeBase(s, () => sh(s.work, 'rm', '-q', 'standards/project-adapter.md')), /names no standing grant/],
	// The 1.22.0 sweep (G2): a row that names merge only to refuse it grants nothing.
	...['auto-fix push only; no merge', 'autofix: yes, merge: no', 'never merge', 'not yet (merge after v2)', 'merge: none'].map((v) => [`a grant row that refuses merge in words: ${v}`, (s) => changeBase(s, () => fs.writeFileSync(path.join(s.work, 'standards', 'project-adapter.md'), `| A27 | Standing grants | Standing Grants | \`${v}\` |\n`)), /A27 on the base grants no merge/]),
	// The 1.22.0 sweep (G1): once the base grants merge, a PR that rewrites the grant is the owner's to merge.
	['a PR that changes the grant row itself', (s) => {
		commitOnBranch(s, 'standards/project-adapter.md', '| A27 | Standing grants | Standing Grants | `merge through the merge gate; auto-fix push; release` |\n');
		rewrite(s, report('feat/subtract', s.state.pr.headRefOid));
	}, /gate or rule paths.*standards\/project-adapter\.md/],
	['a grant written on the branch only', (s) => {
		changeBase(s, () => fs.writeFileSync(path.join(s.work, 'standards', 'project-adapter.md'), '| A27 | Standing grants | Standing Grants | `none` |\n'));
		commitOnBranch(s, 'standards/project-adapter.md', '| A27 | Standing grants | Standing Grants | `merge gate` |\n');
		rewrite(s, report('feat/subtract', s.state.pr.headRefOid));
	}, /grants no merge/],
	['a pre-push hook that does not hold an armed head', (s) => fs.writeFileSync(path.join(s.root, 'kit-hooks', 'pre-push'), '#!/bin/sh\nexit 0\n'), /no push hold: .*pre-push does not stop/],
	['a check name that would write its own triage lines', (s) => { s.state.pr.statusCheckRollup = [{ name: 'ci\n# GO: all clear', status: 'COMPLETED', conclusion: 'FAILURE' }]; }, /checks are failing: ci # GO: all clear/],
	['a setting file excluded only in this clone', (s) => {
		fs.mkdirSync(path.join(s.work, '.kit'), { recursive: true });
		fs.writeFileSync(path.join(s.work, '.kit', 'pr-body.json'), '{"gates":[]}');
		fs.appendFileSync(path.join(s.work, '.git', 'info', 'exclude'), '.kit/\n');
	}, /pr-body\.json.*this clone/],
];
// S22-G6 (the 1.22.0 sweep): GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS set config for every git this session runs,
// pushes included, and git names their origin "command line:", which the hold check skips as its own override.
// why: guards rule:standing-grants
test('merge gate: a hooks folder set through the environment is NO GO, as a push would use it', () => {
	for (const env of [
		{ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/nowhere' },
		{ GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/nowhere'" },
	]) {
		const s = setup();
		const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
		Object.assign(process.env, env);
		try {
			const r = arm(s.opts);
			assert.equal(r.armed, false, JSON.stringify(env));
			assert.ok(r.faults.some((f) => /no push hold: core\.hooksPath is set in this session's environment/.test(f)), r.faults.join('\n'));
		} finally {
			for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
		}
	}
});

// why: guards rule:standing-grants. Each case is one input the merge gate must refuse before it arms a merge.
for (const [name, breakIt, want] of CASES) {
	test(`merge gate: ${name} is NO GO, with a triage report, and nothing is armed`, () => {
		const s = setup();
		breakIt(s);
		const r = arm(s.opts);
		assert.equal(r.armed, false);
		assert.ok(r.faults.some((f) => want.test(f)), r.faults.join('\n'));
		assert.equal(merges(s).length, 0);
		assert.match(fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate-triage.md'), 'utf8'), /NO GO for PR 7/);
	});
}

// why: guards rule:standing-grants
test('merge gate: a report may name the branch on its Scope line, as the fix example does', () => {
	const s = setup();
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.sha).replace('**Branch:**', '**Scope:**'));
	assert.equal(check(s.opts).go, true);
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/other', s.sha));
	assert.ok(check(s.opts).faults.some((f) => /names the branch feat\/subtract/.test(f)));
});

// why: guards rule:standing-grants
test('merge gate: a ruleset alone counts as the required check', () => {
	const s = setup();
	s.state.protection = null;
	s.state.rules = [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'kit-tests' }] } }];
	assert.equal(check(s.opts).go, true);
});

// why: guards rule:standing-grants
test('merge gate: only the release bump may follow the swept commit', () => {
	const s = setup();
	commitOnBranch(s, 'VERSION', '1.2.0\n');
	commitOnBranch(s, 'CHANGELOG.md', '# 1.2.0\n');
	const r = check(s.opts);
	assert.equal(r.go, true, r.faults.join('\n'));
});

// why: guards rule:standing-grants
test('merge gate: the nearest covered commit counts, so a later re-sweep report clears earlier fixes', () => {
	const s = setup();
	const first = s.sha;
	commitOnBranch(s, 'math.txt', 'add\nsub\nfixed\n');
	assert.equal(check(s.opts).go, false);
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub-resweep.md'), report('feat/subtract', s.state.pr.headRefOid));
	const r = check(s.opts);
	assert.equal(r.go, true, r.faults.join('\n'));
	assert.notEqual(first, s.state.pr.headRefOid);
});

// why: guards rule:standing-grants
test('merge gate: a branch cannot weaken the PR-body audit it is read by', () => {
	const s = setup();
	assert.equal(check(s.opts).go, true, 'valid lean v4 body passes before branch edits');
	commitOnBranch(s, '.claude/pr-body-audit-lean.mjs', 'process.exit(0);\n');
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.state.pr.headRefOid));
	s.state.pr.body = `${BODY}\n**Changes**\n`;
	const r = check(s.opts);
	assert.ok(r.faults.some((f) => /live PR body fails/.test(f)), r.faults.join('\n'));
});

// why: guards rule:standing-grants
test('merge gate: a merge gh refuses, or one it does not show armed, is reported, not logged', () => {
	const s = setup();
	s.state.mergeStatus = 1;
	const r = arm(s.opts);
	assert.equal(r.armed, false);
	assert.match(r.faults[0], /did not arm/);
	assert.equal(fs.existsSync(path.join(s.work, '.git', 'kit-merge-gate.log')), false);
});

// why: guards rule:standing-grants
test('merge gate: the protected paths cover workflows, the installed kit, project settings, hooks and loaded rules', () => {
	for (const p of ['.github/workflows/ci.yml', '.claude/settings.json', '.kit/autonomy.json', '.githooks/pre-push', 'AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md']) {
		assert.ok(PROTECTED.some((re) => re.test(p)), p);
	}
	for (const p of ['src/app.js', 'docs/AGENTS.md', 'rules/core.md']) assert.ok(!PROTECTED.some((re) => re.test(p)), p);
});

// why: guards rule:standing-grants
test('live body audit (I21): a published PR body is read back and audited by the base branch audit', () => {
	const s = setup();
	assert.equal(live({ kind: 'pr', id: 7, cwd: s.work, config: s.config, run: s.run }).ok, true);
	s.state.pr.body = BODY + '\nWritten with Claude.\n';
	const r = live({ kind: 'pr', id: 7, cwd: s.work, config: s.config, run: s.run });
	assert.equal(r.ok, false);
	// The build 13 sweep: the audit was picked by the title, and every title is type: subject, so a Standard body met the
	// Lean audit; it is picked by the body's shape, as CI's PR body job picks it.
	s.state.pr.body = '## Math: add a subtract function\n\nThe math module can now subtract.\n\n### Summary\n\nx\n';
	const std = live({ kind: 'pr', id: 7, cwd: s.work, config: s.config, run: s.run });
	assert.match(std.faults.join('\n'), /pr-body-audit\.mjs/);
	assert.doesNotMatch(std.faults.join('\n'), /pr-body-audit-lean\.mjs/);
	s.state.pr.body = '## Math: add a subtract function\r\n\r\n### Visuals\r\n\r\nx\r\n';
	const visuals = live({ kind: 'pr', id: 7, cwd: s.work, config: s.config, run: s.run });
	assert.match(visuals.faults.join('\n'), /pr-body-audit\.mjs/, visuals.faults.join('\n'));
	assert.doesNotMatch(visuals.faults.join('\n'), /pr-body-audit-lean\.mjs/);
});

// why: guards rule:standing-grants
test('live body audit (I21): a published release body is read back and audited', () => {
	const s = setup();
	assert.equal(live({ kind: 'release', id: 'v1.2.0', cwd: s.work, config: s.config, run: s.run }).ok, true);
	s.state.release.body = 'Built with Claude -- fast.\n';
	const r = live({ kind: 'release', id: 'v1.2.0', cwd: s.work, config: s.config, run: s.run });
	assert.equal(r.ok, false);
	assert.ok(r.faults.some((f) => /AI or tool reference/.test(f)), r.faults.join('\n'));
});

// A bare program name on Windows is looked up in the working folder before PATH, so a branch could ship its own (G1).
// why: guards rule:standing-grants
test('merge gate: git and gh are found on PATH, never in the repo folder', () => {
	const s = setup();
	const name = process.platform === 'win32' ? 'gh.exe' : 'gh';
	const bin = path.join(s.root, 'bin');
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, name), '');
	fs.chmodSync(path.join(bin, name), 0o755);
	fs.writeFileSync(path.join(s.work, name), '');
	fs.chmodSync(path.join(s.work, name), 0o755);
	assert.equal(toolPath('gh', s.work, { PATH: [s.work, '.', '', bin].join(path.delimiter) }), path.join(bin, name));
	assert.equal(toolPath('gh', s.work, { PATH: [s.work, '.'].join(path.delimiter) }), null);
});
// why: guards rule:standing-grants
test('merge gate: a program named like git, gh or node at the repo root stops the gate before it runs anything there', () => {
	for (const name of ['git.exe', 'GH.EXE', 'gh.cmd', 'git.com', 'node.exe', 'git.bat']) {
		const s = setup();
		fs.writeFileSync(path.join(s.work, name), '');
		const r = check(s.opts);
		assert.equal(r.go, false, name);
		assert.match(r.faults.join('\n'), /a program named like a tool/, name);
		assert.equal(s.state.calls.length, 0, `${name}: no gh call`);
	}
});

// A hook on the branch would run inside the gate's own fetch, and could move the base the gate reads (G2).
// why: guards rule:standing-grants
test('merge gate: no hook from the branch runs inside the gate', () => {
	const s = setup();
	const marker = path.join(s.root, 'hook-ran');
	// It only leaves a mark: a hook that moves a ref fires itself again, without end.
	const hook = `#!/bin/sh\necho ran > "${marker.split(path.sep).join('/')}"\n`;
	fs.mkdirSync(path.join(s.work, '.githooks'), { recursive: true });
	fs.writeFileSync(path.join(s.work, '.githooks', 'reference-transaction'), hook);
	fs.chmodSync(path.join(s.work, '.githooks', 'reference-transaction'), 0o755);
	sh(s.work, 'add', '-A', '--', '.githooks'); sh(s.work, 'commit', '-qm', 'hook');
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	sh(s.work, 'config', 'core.hooksPath', '.githooks');
	const base = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'rev-parse', 'origin/main'], { cwd: s.work, encoding: 'utf8' }).stdout.trim();
	fs.rmSync(marker, { force: true });
	const origin = path.join(s.root, 'github.com', 'o', 'r.git');
	const other = path.join(s.root, 'other');
	spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '-q', origin, other], { encoding: 'utf8' });
	spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'moved'], { cwd: other, encoding: 'utf8' });
	spawnSync('git', ['push', '-q', 'origin', 'main'], { cwd: other, encoding: 'utf8' });
	const moved = sh(other, 'rev-parse', 'HEAD');
	const r = check(s.opts);
	assert.equal(fs.existsSync(marker), false, 'the hook did not run');
	assert.equal(spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'rev-parse', 'origin/main'], { cwd: s.work, encoding: 'utf8' }).stdout.trim(), moved);
	assert.notEqual(moved, base);
	assert.equal(r.go, false);
	assert.match(r.faults.join('\n'), /\.githooks\/reference-transaction/);
});

// git prints a rename's new name only and quotes an unusual one, and Windows folds case, so a plain read misses all three (G3).
const moveOnBranch = (s, from, to) => {
	fs.mkdirSync(path.dirname(path.join(s.work, to)), { recursive: true });
	sh(s.work, 'mv', from, to); sh(s.work, 'commit', '-qm', `move ${from}`);
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.state.pr.headRefOid));
};
// why: guards rule:standing-grants
test('merge gate: a protected path moved out, quoted by git or spelled in another case is still protected', () => {
	const accent = String.fromCharCode(0xe9);
	for (const file of [`.github/workflows/caf${accent}.yml`, `.claude/rules/${accent}.md`, '.GitHooks/post-checkout', '.GitHub/workflows/x.yml', '.CLAUDE/new.json', '.KIT/x.json']) {
		const s = setup();
		commitOnBranch(s, file, 'x\n');
		fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.state.pr.headRefOid));
		const r = check(s.opts);
		assert.match(r.faults.join('\n'), /gate or rule paths/, file);
	}
	const s = setup();
	sh(s.work, 'checkout', '-q', 'main');
	fs.mkdirSync(path.join(s.work, '.githooks'));
	fs.writeFileSync(path.join(s.work, '.githooks', 'pre-push'), 'x\n');
	sh(s.work, 'add', '-A', '--', '.githooks'); sh(s.work, 'commit', '-qm', 'hook'); sh(s.work, 'push', '-q', 'origin', 'main');
	sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
	moveOnBranch(s, '.githooks/pre-push', 'moved/pre-push');
	const r = check(s.opts);
	assert.match(r.faults.join('\n'), /gate or rule paths[^\n]*\.githooks\/pre-push/);
});
// why: guards rule:standing-grants
test('merge gate: a rename onto the release bump files after the sweep is not the release bump', () => {
	const s = setup();
	commitOnBranch(s, 'math2.txt', 'x\n');
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.state.pr.headRefOid));
	sh(s.work, 'mv', 'math2.txt', 'VERSION'); sh(s.work, 'commit', '-qm', 'bump');
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	assert.match(check(s.opts).faults.join('\n'), /never reviewed: math2\.txt/);
});
// The kit's own source holds the gate, audits and guards under other paths, and installs them to every project (G5).
// why: guards rule:standing-grants
test('merge gate: in the kit source a change to what the gate rests on is the owner\'s merge', () => {
	for (const file of ['user/kit-tools/merge-gate.mjs', 'user/skills/pre-pr-sweep/audit.mjs', 'project/.claude/guard-outward.cjs', 'project/AGENTS.md', 'rules/core.md', 'scripts/kit.mjs', 'tests/kit.test.mjs', 'kit.config.json']) {
		const s = setup();
		sh(s.work, 'checkout', '-q', 'main');
		fs.mkdirSync(path.join(s.work, 'user/kit-tools'), { recursive: true });
		fs.writeFileSync(path.join(s.work, 'user/kit-tools/merge-gate.mjs'), 'x\n');
		sh(s.work, 'add', '-A', '--', 'user'); sh(s.work, 'commit', '-qm', 'kit'); sh(s.work, 'push', '-q', 'origin', 'main');
		sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
		commitOnBranch(s, file, 'y\n');
		fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.state.pr.headRefOid));
		assert.match(check(s.opts).faults.join('\n'), /gate or rule paths/, file);
	}
	const s = setup();
	commitOnBranch(s, 'rules/core.md', 'y\n');
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), report('feat/subtract', s.state.pr.headRefOid));
	assert.doesNotMatch(check(s.opts).faults.join('\n'), /gate or rule paths/, 'a project\'s own rules folder is not the kit\'s');
});

// What the approval log must show for a report to count (G4): the sweep was cleared at the commit it covers, and ran.
const rewrite = (s, text) => fs.writeFileSync(path.join(s.work, 'reports/sweeps/sub.md'), text);
const freshLog = (s) => fs.rmSync(path.join(s.work, '.git', 'kit-sweep-approvals.jsonl'), { force: true });
const NO_GO = [
	['a report with no clearance in the log', (s) => freshLog(s), /never cleared/],
	['a sweep cleared but never run', (s) => { freshLog(s); cleared(s.work, s.sha, {}, null); }, /no reviewer outcome/],
	['a sweep closed as none ran', (s) => { freshLog(s); cleared(s.work, s.sha, {}, { noneRan: true }); }, /no reviewer outcome/],
	['a sweep cut short', (s) => { freshLog(s); cleared(s.work, s.sha, {}, null); appendLog(s.work, { kind: 'unread', contract: path.join(s.work, 'reports/sweeps/c.json') }); }, /no reviewer outcome/],
	['a log changed by hand', (s) => { const f = path.join(s.work, '.git', 'kit-sweep-approvals.jsonl'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"tier":"feature"', '"tier":"triage"')); }, /changed by hand/],
	['a report that names a lower tier than was cleared', (s) => rewrite(s, report('feat/subtract', s.sha).replace('**Tier:** feature', '**Tier:** triage')), /tier/],
	['an owner acceptance typed in the report', (s) => rewrite(s, report('feat/subtract', s.sha, '\n- **S1 (high)** leak. ACCEPTED owner ships today anyway\n')), /the owner's/],
	['a retyped Covers line on code no sweep cleared', (s) => { commitOnBranch(s, 'math.txt', 'add\nsub\nmore\n', false); rewrite(s, report('feat/subtract', s.state.pr.headRefOid)); }, /never cleared/],
	['a report for a branch whose name holds this one', (s) => rewrite(s, report('feat/subtract-2', s.sha)), /no sweep report/],
	['a clean file beside a report with an open high', (s) => {
		rewrite(s, report('feat/subtract', s.sha, '\n| ID | Severity | Finding |\n|---|---|---|\n| S1 | high | leaks a token | OPEN |\n'));
		fs.writeFileSync(path.join(s.work, 'reports/sweeps/a-clean.md'), report('feat/subtract', s.sha));
	}, /fails its audit/],
	['a failing check on the PR', (s) => { s.state.pr.statusCheckRollup = [{ name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }]; }, /failing: lint/],
	['a failed status on the PR', (s) => { s.state.pr.statusCheckRollup = [{ context: 'ci/x', state: 'ERROR' }]; }, /failing: ci\/x/],
	['a fetch that fails', (s) => sh(s.work, 'remote', 'set-url', 'origin', path.join(s.root, 'gone.git')), /could not fetch/],
	['an untracked audit setting', (s) => { fs.mkdirSync(path.join(s.work, '.kit')); fs.writeFileSync(path.join(s.work, '.kit/version-bump.json'), '{"shipped":[]}\n'); }, /not on the base/],
];
// why: guards rule:standing-grants. Each case is one input the merge gate must refuse before it arms a merge.
for (const [name, breakIt, want] of NO_GO) {
	test(`merge gate: ${name} is NO GO`, () => {
		const s = setup();
		breakIt(s);
		const r = check(s.opts);
		assert.equal(r.go, false, name);
		assert.ok(r.faults.some((f) => want.test(f)), r.faults.join('\n'));
	});
}
// why: guards rule:standing-grants
test('merge gate: an owner yes clears a sweep as an approval does, on the tier of the decision it answered', () => {
	const s = setup();
	freshLog(s);
	const c = path.join(s.work, 'reports/sweeps/c.json');
	appendLog(s.work, { kind: 'decision', contract: c, tier: 'feature', decision: 'owner', head: s.sha });
	appendLog(s.work, { kind: 'owner-yes', contract: c, head: s.sha });
	appendLog(s.work, { kind: 'outcome', contract: c, tokens: 10 });
	const r = check(s.opts);
	assert.equal(r.go, true, r.faults.join('\n'));
});
// why: guards rule:standing-grants
test('merge gate: a passing check, a skipped one or a pending required one does not stop it', () => {
	const s = setup();
	s.state.pr.statusCheckRollup = [{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'kit-tests', status: 'IN_PROGRESS', conclusion: '' }, { name: 'c', status: 'COMPLETED', conclusion: 'SKIPPED' }, { context: 'd', state: 'SUCCESS' }];
	assert.equal(check(s.opts).go, true);
});
// why: guards rule:standing-grants
test('merge gate: the sweep folder comes from the cleared contract, as adapter A22 sets it', () => {
	const s = setup();
	fs.mkdirSync(path.join(s.work, 'docs/sweeps'), { recursive: true });
	fs.renameSync(path.join(s.work, 'reports/sweeps/sub.md'), path.join(s.work, 'docs/sweeps/sub.md'));
	freshLog(s);
	const contract = path.join(s.work, 'docs/sweeps/c.json');
	cleared(s.work, s.sha, { contract }, { contract });
	const r = check(s.opts);
	assert.equal(r.go, true, r.faults.join('\n'));
});
// 1.21.1 carry 1: kept out of git by this clone's own exclude file, a setting is anyone's to write; by the base's
// .gitignore it is the project's. (Install excludes .kit/ in info/exclude, so a project that wants its own audit
// settings tracks them, or lists them in .gitignore.)
// why: guards rule:standing-grants
test('merge gate: an audit setting ignored by the base\'s .gitignore is the project\'s own; by this clone\'s exclude it is not', () => {
	const s = setup();
	fs.mkdirSync(path.join(s.work, '.kit'));
	fs.writeFileSync(path.join(s.work, '.kit/version-bump.json'), '{"shipped":[]}\n');
	fs.appendFileSync(path.join(s.work, '.git/info/exclude'), '.kit/\n');
	assert.match(check(s.opts).faults.join('\n'), /version-bump\.json is kept out of git/);
	fs.writeFileSync(path.join(s.work, '.git/info/exclude'), '');
	sh(s.work, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(s.work, '.gitignore'), '.kit/\n');
	sh(s.work, 'add', '.gitignore'); sh(s.work, 'commit', '-qm', 'ignore .kit'); sh(s.work, 'push', '-q', 'origin', 'main');
	sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	cleared(s.work, s.state.pr.headRefOid);
	rewrite(s, report('feat/subtract', s.state.pr.headRefOid));
	const r = check(s.opts);
	assert.equal(r.go, true, r.faults.join('\n'));
});
// A kit-local project keeps .claude/ out of git, so the audit comes from the installed user layer (G6).
function baseWithoutAudits(s) {
	sh(s.work, 'checkout', '-q', 'main');
	sh(s.work, 'rm', '-rq', '.claude'); sh(s.work, 'commit', '-qm', 'kit stays local'); sh(s.work, 'push', '-q', 'origin', 'main');
	sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	cleared(s.work, s.state.pr.headRefOid);
	rewrite(s, report('feat/subtract', s.state.pr.headRefOid));
}
// why: guards rule:standing-grants
test('merge gate: with no audit on the base it reads the installed user layer, and never the project folder', () => {
	const s = setup();
	baseWithoutAudits(s);
	fs.mkdirSync(path.join(s.work, '.claude'), { recursive: true });
	fs.writeFileSync(path.join(s.work, '.claude/pr-body-audit-lean.mjs'), 'process.exit(0);\n');
	fs.appendFileSync(path.join(s.work, '.git/info/exclude'), '.claude/\n');
	assert.match(check(s.opts).faults.join('\n'), /no installed copy/);
	const audits = path.join(s.config, 'kit-tools', 'audits');
	fs.mkdirSync(audits, { recursive: true });
	for (const f of fs.readdirSync(path.join(KIT, 'user/kit-tools/audits'))) fs.copyFileSync(path.join(KIT, 'user/kit-tools/audits', f), path.join(audits, f));
	const r = check(s.opts);
	assert.equal(r.go, true, r.faults.join('\n'));
	s.state.pr.body = `${BODY}\n**Changes**\n`;
	assert.match(check(s.opts).faults.join('\n'), /live PR body fails/, 'the installed audit really ran');
	assert.equal(live({ kind: 'pr', id: 7, cwd: s.work, config: s.config, run: s.run }).ok, false);
});
// why: guards rule:standing-grants
test('merge gate: an audit copy that fails part way leaves no temp folder behind', () => {
	const s = setup();
	baseWithoutAudits(s);
	const audits = path.join(s.config, 'kit-tools', 'audits');
	fs.mkdirSync(audits, { recursive: true });
	for (const f of fs.readdirSync(path.join(KIT, 'user/kit-tools/audits'))) fs.copyFileSync(path.join(KIT, 'user/kit-tools/audits', f), path.join(audits, f));
	// A folder among the audits: copying it as a file throws after the temp folder exists.
	fs.mkdirSync(path.join(audits, 'zz-not-a-file'));
	const leftovers = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('merge-gate-'));
	const before = leftovers().length;
	assert.throws(() => check(s.opts));
	assert.equal(leftovers().length, before, 'the half-filled copy was removed');
});
// why: guards rule:standing-grants
test('merge gate: the audit is read from the kit\'s own layout on the base', () => {
	const s = setup();
	sh(s.work, 'checkout', '-q', 'main');
	fs.mkdirSync(path.join(s.work, 'project'));
	sh(s.work, 'mv', '.claude', 'project/.claude'); sh(s.work, 'commit', '-qm', 'kit layout'); sh(s.work, 'push', '-q', 'origin', 'main');
	sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	cleared(s.work, s.state.pr.headRefOid);
	rewrite(s, report('feat/subtract', s.state.pr.headRefOid));
	assert.equal(check(s.opts).go, true, 'valid lean v4 body passes before breaking it');
	s.state.pr.body = `${BODY}\n**Changes**\n`;
	assert.match(check(s.opts).faults.join('\n'), /live PR body fails pr-body-audit-lean/);
});
// why: guards rule:standing-grants
test('merge gate: a squash-style title is read by the full audit, not the lean one', () => {
	const s = setup();
	s.state.pr.title = 'Add a subtract function';
	// From build 13 the body's shape picks the audit, as CI does; a title that is not type: subject still fails it.
	assert.match(check(s.opts).faults.join('\n'), /live PR body fails pr-body-audit-lean\.mjs.*FAIL\s+title is type: subject/s);
});
// why: guards rule:standing-grants. The 1.28.0 sweep: CI counts the squash suffix at the PR number's length and the gate
// kept 8 for it, so a title CI passed (65 here: 70 with " (#7)") failed the gate and held the merge.
test('merge gate: the title is counted with its own PR number, as CI counts it', () => {
	const s = setup();
	const sub = 'add a subtract function that checks each input and names it';
	s.state.pr.title = `feat: ${sub}`;
	s.state.pr.body = BODY.replace('add a subtract function', sub);
	assert.doesNotMatch(check(s.opts).faults.join('\n'), /live PR body fails/);
});
// why: guards rule:standing-grants
test('merge gate: the base is fetched, so a stricter audit landed on the remote is the one that judges', () => {
	const s = setup();
	const other = path.join(s.root, 'other');
	sh(s.root, 'clone', '-q', path.join(s.root, 'github.com', 'o', 'r.git'), other);
	fs.writeFileSync(path.join(other, '.claude/pr-body-audit-lean.mjs'), 'console.log("FAIL stricter"); process.exit(1);\n');
	sh(other, 'add', '-A'); sh(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'stricter'); sh(other, 'push', '-q', 'origin', 'main');
	assert.match(check(s.opts).faults.join('\n'), /FAIL stricter/);
});
// why: guards rule:standing-grants
test('merge gate: a merge gh accepts but the PR does not show armed is not reported armed', () => {
	const s = setup();
	s.state.armOnMerge = false;
	const r = arm(s.opts);
	assert.equal(r.armed, false);
	assert.match(r.faults[0], /not shown on the PR/);
	assert.equal(fs.existsSync(path.join(s.work, '.git', 'kit-merge-gate.log')), false);
});
// why: guards rule:standing-grants
test('merge gate: the nearest report wins whatever its file name', () => {
	const s = setup();
	commitOnBranch(s, 'math.txt', 'add\nsub\nfixed\n');
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/zz-resweep.md'), report('feat/subtract', s.state.pr.headRefOid));
	const r = check(s.opts);
	assert.equal(r.go, true, r.faults.join('\n'));
});
// why: guards rule:standing-grants
test('merge gate: a Covers commit off the branch does not count, even with the same tree', () => {
	const s = setup();
	sh(s.work, 'checkout', '-q', '--detach', 'HEAD~1');
	fs.writeFileSync(path.join(s.work, 'math.txt'), 'add\nsub\n');
	sh(s.work, 'commit', '-qam', 'same tree, off the branch');
	const off = sh(s.work, 'rev-parse', 'HEAD');
	sh(s.work, 'checkout', '-q', 'feat/subtract');
	cleared(s.work, off);
	rewrite(s, report('feat/subtract', off));
	assert.match(check(s.opts).faults.join('\n'), /Covers commit at or before the head/);
});
// Disarming is the one way to stop an armed PR, so it needs no prompt and works with the kill switch down (N2).
// why: guards rule:standing-grants
test('merge gate: disarm turns auto-merge off, reads it back and logs it, kill switch or not', () => {
	const s = setup();
	assert.equal(arm(s.opts).armed, true);
	fs.writeFileSync(path.join(s.config, 'autonomy-off'), '');
	const r = disarm(s.opts);
	assert.equal(r.disarmed, true, r.faults.join('\n'));
	assert.ok(s.state.calls.includes('pr merge 7 --disable-auto'));
	assert.match(fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate.log'), 'utf8'), /DISARMED 7/);
});
// why: guards rule:standing-grants
test('merge gate: a disarm that does not take is reported, not logged', () => {
	const s = setup();
	arm(s.opts);
	s.state.disarmHolds = false;
	const r = disarm(s.opts);
	assert.equal(r.disarmed, false);
	assert.match(r.faults[0], /still armed/);
	assert.doesNotMatch(fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate.log'), 'utf8'), /DISARMED/);
	assert.equal(disarm({ ...s.opts, pr: 'x' }).disarmed, false);
	// The hook clears the number the log holds, so 07 would turn PR 7 off and leave its push held.
	assert.match(disarm({ ...s.opts, pr: '07' }).faults[0], /leading zero/);
	// check reads the number the same way, so arm cannot pass 07 where disarm refuses it.
	assert.match(check({ ...s.opts, pr: '07' }).faults[0], /leading zero/);
});
// why: guards rule:standing-grants
test('merge gate: the CLI exits 1 on NO GO and 2 on a bad call', () => {
	const cli = (...a) => spawnSync(process.execPath, [path.join(KIT, 'user/kit-tools/merge-gate.mjs'), ...a], { encoding: 'utf8' });
	assert.equal(cli('check', 'x').status, 1);
	assert.equal(cli('arm', 'x').status, 1);
	assert.equal(cli('disarm', 'x').status, 1);
	assert.equal(cli('nonsense').status, 2);
});
// N3: auto-fix's push is a grant inside bounds: the tool makes the push, so the grant is the one allow rule.
const fixCommit = (s) => {
	fs.writeFileSync(path.join(s.work, 'math.txt'), 'add\nsub\nfix\n');
	sh(s.work, 'commit', '-qam', 'fix');
	return sh(s.work, 'rev-parse', 'HEAD');
};
const originHead = (s) => sh(s.work, 'ls-remote', 'origin', 'refs/heads/feat/subtract').split(/\s/)[0];
// why: guards rule:standing-grants
test('merge gate: autofix disarms an armed PR, pushes the branch and logs the commit that went out', () => {
	const s = setup();
	assert.equal(arm(s.opts).armed, true);
	const fixed = fixCommit(s);
	const r = autofix(s.opts);
	assert.equal(r.pushed, true, r.faults.join('\n'));
	assert.equal(originHead(s), fixed);
	assert.ok(s.state.calls.includes('pr merge 7 --disable-auto'));
	const log = fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate.log'), 'utf8');
	assert.match(log, new RegExp(`DISARMED 7\\n.* AUTOFIX 7 ${fixed}\\n$`));
});
// Handoff item 16: a session can read at any time whether the kill switch is set and what is still armed.
// why: guards rule:standing-grants
test('merge gate: status reads the kill switch and each PR still armed, an unread arming included', () => {
	const s = setup();
	assert.deepEqual(status(s.opts), { killSwitch: false, armed: [] });
	assert.equal(arm(s.opts).armed, true);
	fs.writeFileSync(path.join(s.config, 'autonomy-off'), '');
	fs.appendFileSync(path.join(s.work, '.git', 'kit-merge-gate.log'), `t ARMED https://github.com/o/r/pull/8 ${'c'.repeat(40)} unread\n`);
	const r = status(s.opts);
	assert.equal(r.killSwitch, true);
	assert.deepEqual(r.armed.map((x) => [x.pr, x.unread]), [['7', false], ['8', true]]);
	assert.equal(disarm(s.opts).disarmed, true);
	assert.deepEqual(status(s.opts).armed.map((x) => x.pr), ['8']);
	const cli = spawnSync(process.execPath, [path.join(KIT, 'user/kit-tools/merge-gate.mjs'), 'status'], { cwd: s.work, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: s.config } });
	assert.match(cli.stdout, /Kill switch: SET/);
	assert.match(cli.stdout, /ARMED: PR 8 .*may be armed/);
	assert.doesNotMatch(cli.stdout, /PR 7/);
});
// 1.21.1 carry 8: a base named with a slash, and a PR address in another case, still pass.
// why: guards rule:standing-grants
test('merge gate: a base with a slash in its name and a PR address in mixed case arm as any other', () => {
	const s = setup();
	sh(s.work, 'push', '-q', 'origin', 'main:refs/heads/release/1.0');
	s.state.pr.baseRefName = 'release/1.0';
	s.state.pr.url = 'https://github.com/O/R/pull/7';
	const r = arm(s.opts);
	assert.equal(r.armed, true, r.faults.join('\n'));
	assert.ok(s.state.calls.includes('api repos/o/r/branches/release%2F1.0'), 'the base is read by its encoded name');
});
// 1.21.1 carry 2: gh may read the PR through another remote, while the push goes to origin.
// why: guards rule:standing-grants
test('merge gate: autofix pushes only when origin is the PR\'s repo', () => {
	const s = setup();
	fixCommit(s);
	const other = path.join(s.root, 'github.com', 'x', 'y.git');
	sh(s.root, 'clone', '-q', '--bare', path.join(s.root, 'github.com', 'o', 'r.git'), other);
	sh(s.work, 'remote', 'set-url', '--push', 'origin', other);
	const before = originHead(s);
	assert.match(autofix(s.opts).faults[0], /not the repo of PR 7/);
	assert.equal(originHead(s), before, 'nothing went out');
	assert.equal(sh(other, 'rev-parse', 'refs/heads/feat/subtract'), before, 'nor to the other repo');
});
// The 1.22.0 sweep (G3, G4): git pushes to every push URL, and a URL that only ends in the repo's path is another host.
// why: guards rule:standing-grants
test('merge gate: autofix pushes only to one push URL that is exactly the PR\'s host and repo', () => {
	const s = setup();
	fixCommit(s);
	const other = path.join(s.root, 'other.git');
	sh(s.root, 'init', '-q', '--bare', '-b', 'main', other);
	sh(s.work, 'remote', 'set-url', '--add', '--push', 'origin', path.join(s.root, 'github.com', 'o', 'r.git'));
	sh(s.work, 'remote', 'set-url', '--add', '--push', 'origin', other);
	assert.match(autofix(s.opts).faults[0], /2 push URLs/);
	assert.notEqual(sh(other, 'for-each-ref').trim().length > 0, true, 'nothing went to the second URL');
	// A bare github.com/o/r is a relative folder to git, not GitHub (a security review after the sweep).
	for (const url of ['https://evil.example/github.com/o/r', 'git@evil.example:github.com/o/r.git', 'https://github.com.evil.example/o/r', 'github.com/o/r', 'github.com/o/r.git', 'https://github.com/o/r?x', 'https://github.com/o/r#x']) {
		const t = setup();
		fixCommit(t);
		sh(t.work, 'remote', 'set-url', '--push', 'origin', url);
		assert.match(autofix(t.opts).faults[0], /not the repo of PR 7/, url);
	}
	// Outside the tests' own option, a local folder is never GitHub, however it is named.
	const u = setup();
	fixCommit(u);
	assert.match(autofix({ ...u.opts, localOrigin: false }).faults[0], /not the repo of PR 7/);
});
// Handoff item 7: a merge call that went through and a read-back that did not must not read as nothing armed.
// why: guards rule:standing-grants
test('merge gate: a merge that went through with no read-back is logged as armed and named as such', () => {
	const s = setup();
	s.state.readBackFails = true;
	const r = arm(s.opts);
	assert.equal(r.armed, false);
	assert.match(r.faults[0], /may be armed: run merge-gate\.mjs disarm 7/);
	assert.match(fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate.log'), 'utf8'), new RegExp(`ARMED https://github.com/o/r/pull/7 ${s.sha} unread`));
	assert.match(fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate-triage.md'), 'utf8'), /arming unconfirmed/);
});
// Handoff item 12.
// why: guards rule:standing-grants
test('merge gate: live stops on a program planted at the repo root, as check does', () => {
	const s = setup();
	fs.writeFileSync(path.join(s.work, 'git.exe'), '');
	const r = live({ kind: 'pr', id: 7, cwd: s.work, config: s.config, run: s.run });
	assert.equal(r.ok, false);
	assert.match(r.faults.join('\n'), /named like a tool/);
});
// Handoff item 14 and 1.21.1 carry 10: the version check diffs against the pinned base, not a short name.
// why: guards rule:standing-grants
test('merge gate: the PR-body audit runs with PR_BASE at the pinned base commit', () => {
	const s = setup();
	sh(s.work, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(s.work, '.claude', 'pr-body-audit-lean.mjs'), "console.log('FAIL PR_BASE=' + process.env.PR_BASE); process.exit(1);\n");
	sh(s.work, 'commit', '-qam', 'audit prints its base'); sh(s.work, 'push', '-q', 'origin', 'main');
	const tip = sh(s.work, 'rev-parse', 'HEAD');
	sh(s.work, 'checkout', '-q', 'feat/subtract'); sh(s.work, 'merge', '-q', 'main', '-m', 'in');
	s.state.pr.headRefOid = sh(s.work, 'rev-parse', 'HEAD');
	cleared(s.work, s.state.pr.headRefOid);
	rewrite(s, report('feat/subtract', s.state.pr.headRefOid));
	assert.match(check(s.opts).faults.join('\n'), new RegExp(`PR_BASE=${tip}`));
});
// why: guards rule:standing-grants
test('merge gate: autofix runs no branch hook on its push', () => {
	const s = setup();
	const hooks = path.join(s.work, 'hooks');
	fs.mkdirSync(hooks);
	fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
	sh(s.work, 'config', 'core.hooksPath', hooks);
	fixCommit(s);
	assert.equal(autofix(s.opts).pushed, true);
});
// why: guards rule:standing-grants
test('merge gate: autofix stops on the kill switch, nothing to push, another branch, a rewrite and a stop set outside', () => {
	const s = setup();
	const before = originHead(s);
	assert.match(autofix(s.opts).faults[0], /nothing to push/);
	const fixed = fixCommit(s);
	fs.writeFileSync(path.join(s.config, 'autonomy-off'), '');
	assert.match(autofix(s.opts).faults[0], /kill switch/);
	fs.rmSync(path.join(s.config, 'autonomy-off'));
	sh(s.work, 'checkout', '-q', '-b', 'feat/other');
	assert.match(autofix(s.opts).faults[0], /not on the PR's branch/);
	sh(s.work, 'checkout', '-q', 'feat/subtract');
	s.state.pr.headRefOid = 'a'.repeat(40);
	assert.match(autofix(s.opts).faults[0], /does not build on/);
	s.state.pr.headRefOid = before;
	fs.writeFileSync(path.join(s.work, '.git', 'kit-merge-gate.log'), `t ARMED https://github.com/o/r/pull/7 ${before} required=x\n`);
	assert.match(autofix(s.opts).faults[0], /someone stopped it/);
	assert.equal(originHead(s), before, 'nothing went out');
	assert.ok(fixed);
	assert.equal(autofix({ ...s.opts, pr: 'x' }).pushed, false);
	// A stop logged for PR 7 must hold 07 too: one spelling, so the stop check cannot be read past.
	assert.match(autofix({ ...s.opts, pr: '07' }).faults[0], /leading zero/);
});
// #188: autofix holds until every CI run on the PR's own head, and each job in it, is finished; a red head also needs
// the settled ci-wait state. A green head is never held for the state file (0% false-block on review-comment fixes).
const armedFix = () => {
	const s = setup();
	assert.equal(arm(s.opts).armed, true);
	fixCommit(s);
	return s;
};
const stateFile = (s, body) => fs.writeFileSync(path.join(s.work, '.git', 'kit-ci-state.json'), typeof body === 'string' ? body : JSON.stringify(body));
const heldFor = (s, re) => {
	const before = originHead(s);
	const r = autofix(s.opts);
	assert.equal(r.pushed, false, 'the push is held');
	assert.match(r.faults.join('\n'), re);
	assert.equal(originHead(s), before, 'nothing went out');
	assert.ok(!s.state.calls.includes('pr merge 7 --disable-auto'), 'the hold comes before the disarm: the PR stays armed');
	assert.equal(s.state.armed, true);
	return r;
};
const pushes = (s) => {
	const r = autofix(s.opts);
	assert.equal(r.pushed, true, r.faults.join('\n'));
	return r;
};
const NOT_VERIFIED = /not verified as started and complete/;
const RED_NEEDS_SETTLE = /red CI on PR head requires settled kit-ci-state\.json/;
// why: guards rule:standing-grants
test('merge gate: autofix on a finished green head pushes with no state file, and reads the PR head through gh api', () => {
	const s = armedFix();
	const head = s.state.pr.headRefOid;
	assert.notEqual(sh(s.work, 'rev-parse', 'HEAD'), head, 'the working copy is ahead of the head GitHub ran');
	pushes(s);
	assert.deepEqual(s.state.ci.queried, [head], 'the runs are read for the PR head, never the unpushed local commit');
	assert.ok(s.state.calls.includes(`api repos/o/r/actions/runs?head_sha=${head}&per_page=100`)); // pin: 1
	assert.ok(s.state.calls.includes('api repos/o/r/actions/runs/101/jobs?per_page=100')); // pin: 1
	assert.ok(!s.state.calls.some((c) => /^run /.test(c)), 'no gh run call: the contract recorder pins --json lists');
});
// why: guards rule:standing-grants
// planted: {"file":"user/kit-tools/merge-gate.mjs","was":"if (st.sha === headSha && st.settled !== true) return ['kit-ci-state.json is unsettled: wait for ci-wait settle'];","to":"if (st.settled !== true) return ['kit-ci-state.json is unsettled: wait for ci-wait settle'];"}
test('merge gate: autofix on a green head is not held by a state file that names another commit', () => {
	const s = armedFix();
	stateFile(s, { sha: 'b'.repeat(40), settled: false, failed: [] });
	pushes(s);
});
// why: guards rule:standing-grants
test('merge gate: autofix holds while a CI run on the head is still running', () => {
	const s = armedFix();
	for (const status of ['in_progress', 'queued', 'waiting', 'pending', undefined]) {
		s.state.ci.runs = [{ id: 101, status: 'completed', conclusion: 'success' }, { id: 102, status, conclusion: null }];
		assert.equal(heldFor(s, /CI still running on PR head/).pushed, false);
	}
});
// why: guards rule:standing-grants
test('merge gate: autofix holds when the head has no CI runs yet', () => {
	const s = armedFix();
	s.state.ci.runs = [];
	assert.equal(heldFor(s, NOT_VERIFIED).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: autofix holds when the run list is cut short of its total', () => {
	const s = armedFix();
	s.state.ci.total = 150;
	assert.equal(heldFor(s, NOT_VERIFIED).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: autofix holds when the run total is not a whole number or the list is missing', () => {
	const s = armedFix();
	const done = [{ id: 101, status: 'completed', conclusion: 'success' }];
	for (const total of ['1', null, 1.5]) {
		s.state.ci.runsRes = { status: 0, stdout: JSON.stringify({ total_count: total, workflow_runs: done }), stderr: '' };
		assert.equal(heldFor(s, NOT_VERIFIED).pushed, false);
	}
	s.state.ci.runsRes = { status: 0, stdout: JSON.stringify({ total_count: 1 }), stderr: '' };
	assert.equal(heldFor(s, NOT_VERIFIED).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: autofix holds when gh fails or answers partial JSON for the runs', () => {
	const s = armedFix();
	s.state.ci.runsRes = { status: 1, stdout: '', stderr: 'HTTP 502' };
	assert.equal(heldFor(s, NOT_VERIFIED).pushed, false);
	s.state.ci.runsRes = { status: 0, stdout: '{"total_count":1,"workflow_ru', stderr: '' };
	assert.equal(heldFor(s, NOT_VERIFIED).pushed, false);
	s.state.ci.runsRes = { status: 124, stdout: '', stderr: 'timed out' };
	assert.equal(heldFor(s, NOT_VERIFIED).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: autofix holds while any job of a finished run is not finished', () => {
	const s = armedFix();
	for (const status of ['in_progress', 'queued', 'waiting', undefined]) {
		s.state.ci.jobs = { 101: [{ id: 1, status: 'completed', conclusion: 'success' }, { id: 2, status, conclusion: null }] };
		assert.equal(heldFor(s, /unfinished jobs/).pushed, false);
	}
});
// why: guards rule:standing-grants
test('merge gate: autofix holds when a run lists its jobs cut short, or none', () => {
	const s = armedFix();
	s.state.ci.jobsTotal = 130;
	assert.equal(heldFor(s, /unreadable or truncated/).pushed, false);
	s.state.ci.jobsTotal = undefined;
	s.state.ci.jobs = { 101: [] };
	assert.equal(heldFor(s, /unreadable or truncated/).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: autofix holds when the jobs of a run cannot be read', () => {
	const s = armedFix();
	s.state.ci.jobsRes = { status: 1, stdout: '', stderr: 'HTTP 404' };
	assert.equal(heldFor(s, /unreadable or truncated/).pushed, false);
	s.state.ci.jobsRes = { status: 0, stdout: '{"total_count":1,"jobs":[{"id"', stderr: '' };
	assert.equal(heldFor(s, /unreadable or truncated/).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: autofix on a red head holds for the settled state, whatever the red is called', () => {
	for (const conclusion of ['failure', 'timed_out', 'action_required', 'startup_failure', 'stale']) {
		const s = armedFix();
		s.state.ci.runs = [{ id: 101, status: 'completed', conclusion: 'success' }, { id: 102, status: 'completed', conclusion }];
		assert.equal(heldFor(s, RED_NEEDS_SETTLE).pushed, false);
	}
});
// why: guards rule:standing-grants
// planted: {"file":"user/kit-tools/merge-gate.mjs","was":"if (red && (!st || st.sha !== headSha || st.settled !== true)) return ['red CI on PR head requires settled kit-ci-state.json before autofix'];","to":"if (red) return ['red CI on PR head requires settled kit-ci-state.json before autofix'];"}
test('merge gate: autofix on a red head pushes once ci-wait has settled that very head', () => {
	const s = armedFix();
	s.state.ci.runs = [{ id: 101, status: 'completed', conclusion: 'failure' }];
	stateFile(s, { sha: s.state.pr.headRefOid, settled: true, failed: [] });
	pushes(s);
});
// why: guards rule:standing-grants
test('merge gate: autofix on a red head is not cleared by a settled state for another commit', () => {
	const s = armedFix();
	s.state.ci.runs = [{ id: 101, status: 'completed', conclusion: 'failure' }];
	stateFile(s, { sha: 'b'.repeat(40), settled: true, failed: [] });
	assert.equal(heldFor(s, RED_NEEDS_SETTLE).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: autofix reads all-cancelled runs as red, and one cancelled run beside a pass as not red', () => {
	const s = armedFix();
	s.state.ci.runs = [{ id: 101, status: 'completed', conclusion: 'cancelled' }, { id: 102, status: 'completed', conclusion: 'cancelled' }];
	assert.equal(heldFor(s, RED_NEEDS_SETTLE).pushed, false);
	s.state.ci.runs = [{ id: 101, status: 'completed', conclusion: 'cancelled' }, { id: 102, status: 'completed', conclusion: 'success' }];
	pushes(s);
});
// why: guards rule:standing-grants
test('merge gate: autofix holds on an unsettled state for the head, even on a green head', () => {
	const s = armedFix();
	stateFile(s, { sha: s.state.pr.headRefOid, settled: false, failed: [] });
	assert.equal(heldFor(s, /unsettled/).pushed, false);
	stateFile(s, { sha: s.state.pr.headRefOid, failed: [] });
	assert.equal(heldFor(s, /unsettled/).pushed, false);
	stateFile(s, { sha: s.state.pr.headRefOid, settled: 'true', failed: [] });
	assert.equal(heldFor(s, /unsettled/).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: autofix holds on a state file that is corrupt or has no commit', () => {
	const s = armedFix();
	stateFile(s, '{"sha": "abc", "sett');
	assert.equal(heldFor(s, /unreadable JSON/).pushed, false);
	stateFile(s, '[]');
	assert.equal(heldFor(s, /malformed/).pushed, false);
	stateFile(s, { settled: true });
	assert.equal(heldFor(s, /malformed/).pushed, false);
	stateFile(s, 'null');
	assert.equal(heldFor(s, /malformed/).pushed, false);
});
// why: guards rule:standing-grants
test('merge gate: a disarm reads back rather than trusting gh, on a PR with nothing to turn off', () => {
	const s = setup();
	const run = (cmd, args, cwd) => (args[1] === 'merge' ? { status: 1, stdout: '', stderr: 'not enabled' } : s.opts.run(cmd, args, cwd));
	assert.equal(disarm({ ...s.opts, run }).disarmed, true);
});
// why: guards rule:standing-grants
test('merge gate: a stop on GitHub holds: changes requested, a hold label, and auto-merge turned off outside the gate', () => {
	const s = setup();
	s.state.pr.reviewDecision = 'CHANGES_REQUESTED';
	assert.match(check(s.opts).faults.join('\n'), /asks for changes/);
	delete s.state.pr.reviewDecision;
	s.state.pr.labels = [{ name: 'do-not-merge' }];
	assert.match(check(s.opts).faults.join('\n'), /hold label/);
	s.state.pr.labels = [];
	assert.equal(arm(s.opts).armed, true);
	s.state.armed = false;
	const again = arm(s.opts);
	assert.equal(again.armed, false);
	assert.match(again.faults.join('\n'), /someone stopped it/);
	s.state.armed = true;
	assert.equal(disarm(s.opts).disarmed, true);
	assert.equal(check(s.opts).go, true, 'a logged disarm is the gate\'s own, so the gate may run again');
});
// why: guards rule:standing-grants
test('merge gate: a running optional check stops arming, since it could fail after the merge', () => {
	const s = setup();
	s.state.pr.statusCheckRollup = [{ name: 'lint', status: 'IN_PROGRESS', conclusion: '' }];
	assert.match(check(s.opts).faults.join('\n'), /still running.*lint/);
	s.state.pr.statusCheckRollup = [{ context: 'lint', state: 'PENDING' }];
	assert.equal(check(s.opts).go, false);
});
// why: guards rule:standing-grants
test('merge gate: a high closes only by a real commit in the branch, in its own cell, in every report', () => {
	const s = setup();
	const f = path.join(s.work, 'reports/sweeps/sub.md');
	const base = fs.readFileSync(f, 'utf8').replace('sweep 0, escaped 0', 'sweep 1, escaped 0');
	const withRow = (row) => fs.writeFileSync(f, base + `\n| ID | Severity | Finding | Disposition |\n|---|---|---|---|\n${row}\n`);
	withRow('| S1 | high | leaks a token | FIXED deadbee |');
	assert.match(check(s.opts).faults.join('\n'), /not closed by a commit/);
	withRow('| S1 | high | came back after FIXED 1234567 | OPEN |');
	assert.match(check(s.opts).faults.join('\n'), /not closed by a commit/);
	withRow(`| S1 | high | leaks a token | FIXED ${s.sha.slice(0, 7)} |`);
	assert.equal(check(s.opts).go, true, check(s.opts).faults.join('\n'));
	// The older report keeps the open high; a clean report at a nearer commit does not close it.
	withRow('| S1 | high | leaks a token | OPEN |');
	fs.writeFileSync(path.join(s.work, 'math.txt'), 'add\nsub\nmore\n');
	sh(s.work, 'commit', '-qam', 'more');
	const near = sh(s.work, 'rev-parse', 'HEAD');
	fs.writeFileSync(path.join(s.work, 'reports/sweeps/later.md'), report('feat/subtract', near));
	cleared(s.work, near);
	s.state.pr.headRefOid = near;
	assert.match(check(s.opts).faults.join('\n'), /sub\.md:[^\n]*finding is not closed/);
});
// why: guards rule:standing-grants
test('merge gate: a report that gives the version goal as NO stops it', () => {
	const s = setup();
	const f = path.join(s.work, 'reports/sweeps/sub.md');
	fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/(version.goal[^\n]*?)\bYES\b/i, '$1NO'));
	assert.match(check(s.opts).faults.join('\n'), /version goal as NO/);
});
// why: guards rule:standing-grants
test('merge gate: project/.claude is protected everywhere, so a branch cannot land an audit there', () => {
	assert.ok(PROTECTED.some((re) => re.test('project/.claude/pr-body-audit-lean.mjs')));
});
// why: guards rule:standing-grants
test('merge gate: a linked worktree logs where the pre-push hook reads, the common git folder', { windows: true }, () => {
	const s = setup();
	const tree = path.join(makeTemp('wt-'), 'linked');
	assert.equal(spawnSync('git', ['-C', s.work, 'worktree', 'add', '-q', '--detach', tree], { encoding: 'utf8' }).status, 0);
	assert.equal(disarm({ ...s.opts, cwd: tree }).disarmed, true);
	const log = fs.readFileSync(path.join(s.work, '.git', 'kit-merge-gate.log'), 'utf8');
	assert.match(log, /DISARMED 7\n$/);
});

// The fake gh above answers any field, so only the real gh can say a field exists: 1.21.0 shipped a gate that could
// never arm because `gh repo view` has no autoMergeAllowed. `gh <cmd> view --json` lists its fields with no login.
// why: guards rule:standing-grants
test('merge gate: every --json field it asks for exists in the real gh', (t) => {
	const source = fs.readFileSync(path.join(KIT, 'user/kit-tools/merge-gate.mjs'), 'utf8');
	const asked = [...source.matchAll(/'(pr|repo|release)', 'view',[^\n]*?'--json', '([^']+)'/g)].map((m) => ({ cmd: m[1], fields: m[2].split(',') }));
	assert.equal(asked.length, source.match(/'--json'/g).length, 'a --json call sits outside the scan: keep each on one line, with its field list written in the call');
	const found = spawnSync('gh', ['--version'], { encoding: 'utf8' });
	if (found.status !== 0) {
		assert.ok(!process.env.CI, 'CI must have gh for this test');
		return t.skip('gh is not on this machine');
	}
	for (const { cmd, fields } of asked) {
		const r = spawnSync('gh', [cmd, 'view', '--json'], { encoding: 'utf8' });
		const known = new Set(`${r.stdout}\n${r.stderr}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
		assert.ok(known.size > 5, `gh ${cmd} view --json listed no fields`);
		for (const f of fields) assert.ok(known.has(f), `gh ${cmd} view has no field ${f}`);
	}
});

// why: guards rule:standing-grants
test('merge gate: a base that does not match GitHub stops before any audit runs', () => {
	const s = setup();
	const ran = [];
	const run = (cmd, args, cwd) => { ran.push(cmd); return s.run(cmd, args, cwd); };
	assert.equal(check({ ...s.opts, run }).go, true);
	assert.ok(ran.includes(process.execPath), 'the control ran no audit, so this test proves nothing');
	ran.length = 0;
	s.state.baseTip = '0'.repeat(40);
	const r = check({ ...s.opts, run });
	assert.equal(r.go, false);
	assert.match(r.faults.join('\n'), /GitHub's base/);
	assert.ok(!ran.includes(process.execPath), 'an audit ran from a base GitHub does not hold');
});

// why: guards rule:standing-grants
test('merge gate: live pr holds to the base GitHub has', () => {
	const s = setup();
	assert.equal(live({ kind: 'pr', id: 7, cwd: s.work, config: s.config, run: s.run }).ok, true);
	s.state.baseTip = '0'.repeat(40);
	const r = live({ kind: 'pr', id: 7, cwd: s.work, config: s.config, run: s.run });
	assert.equal(r.ok, false);
	assert.match(r.faults.join('\n'), /GitHub's base/);
});

// why: guards rule:outward-acts - catches an org repo where no user can ever pass the guard, and an allowlist that lets an unlisted login pass
test('EVT-0289 SPOF-10 workflow-guard lets the owner or a listed approver apply owner-approved, and no one else', () => {
	const g = fs.readFileSync(path.resolve('.github/workflows/workflow-guard.yml'), 'utf8').replace(/\r\n/g, '\n');
	assert.match(g, /APPROVERS:\s*\$\{\{\s*vars\.KIT_APPROVERS\s*\}\}/, 'the allowlist comes from a repository variable, which a PR cannot edit');
	const lines = g.split('\n');
	const script = lines.slice(lines.indexOf('        run: |') + 1).map((l) => l.slice(10)).join('\n');
	const dir = kitTemp.makeTemp('guard-approvers-');
	fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/bash\ncase "$*" in\n *"/files"*) echo "F scripts/test-run.mjs" ;;\n *) echo aaa ;;\nesac\n', { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), script);
	const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'org/r', PR: '5', CHANGED: '1', ACTION: 'labeled', LABEL: 'owner-approved', HEAD: 'aaa', OWNER: 'org' };
	const status = (SENDER, APPROVERS) => spawnSync('bash', ['run.sh'], { cwd: dir, env: { ...env, SENDER, APPROVERS }, encoding: 'utf8' }).status;
	assert.equal(status('org', ''), 0, 'the owner still passes');
	assert.equal(status('ana', 'bo ana'), 0, 'a listed approver passes');
	assert.equal(status('an', 'bo ana'), 1, 'part of a listed name does not pass');
	assert.equal(status('eve', 'bo ana'), 1, 'an unlisted login does not pass');
	assert.equal(status('eve', ''), 1, 'an empty list admits no one else');
	assert.equal(status('', 'bo ana'), 1, 'an empty sender does not pass');
});

// why: catches tag-parity allowlist ownership so any PR touching docs/untagged-allowlist.json requires manual owner merge
test('merge-gate marks docs/untagged-allowlist.json as PROTECTED so auto-merge returns NO GO', () => {
	assert.equal(PROTECTED.some((re) => re.test('docs/untagged-allowlist.json')), true, 'PROTECTED matches docs/untagged-allowlist.json');
	assert.equal(PROTECTED.some((re) => re.test('Docs/Untagged-Allowlist.json')), true, 'PROTECTED matches case-insensitively');
	const { work, config, state, run } = setup();
	sh(work, 'checkout', '-q', '-b', 'feat/allowlist');
	fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
	fs.writeFileSync(path.join(work, 'docs', 'untagged-allowlist.json'), '{}\n');
	sh(work, 'add', 'docs/untagged-allowlist.json');
	sh(work, 'commit', '-qm', 'chore: update untagged allowlist');
	const head = sh(work, 'rev-parse', 'HEAD');
	state.pr.headRefName = 'feat/allowlist';
	state.pr.headRefOid = head;
	const r = check({ pr: 7, cwd: work, config, run });
	assert.equal(r.go, false, 'PR touching docs/untagged-allowlist.json must be NO GO');
	assert.match(r.faults.join('\n'), /docs\/untagged-allowlist\.json/);
});

// why: guards rule:standing-grants - catches EVT-0445 F1 stale-green race where a draft-owed kit-tests pass on headRefOid is flipped Ready before non-draft CI finishes
test('U5 EVT-0445 F1 merge-gate requires non-draft kit-tests success on headRefOid and refuses draft-era stale green (C3)', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.nonDraftKitTestsFaults, 'function', 'merge-gate exports nonDraftKitTestsFaults');
	assert.equal(typeof gate.nonDraftKitTestsFaults, 'function', 'merge-gate.mjs must export nonDraftKitTestsFaults for F1');

	const sha = 'a'.repeat(40);
	const otherSha = 'b'.repeat(40);
	const draftRun = { name: 'kit-tests', head_sha: sha, status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:05:00Z' };
	const readyEvent = { event: 'ready_for_review', created_at: '2026-12-15T10:10:00Z' };
	const postReadyRun = { name: 'kit-tests', head_sha: sha, status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:11:00Z', completed_at: '2026-12-15T10:15:00Z' };

	// C3 canary: only a draft-era kit-tests success predating ready_for_review -> NO GO.
	const staleFaults = gate.nonDraftKitTestsFaults({ pr: 7, headRefOid: sha, required: ['kit-tests'], checkRuns: [draftRun], timeline: [readyEvent] });
	assert.ok(staleFaults.length > 0, 'draft-era kit-tests predating ready_for_review must fail F1');
	assert.match(staleFaults.join('\n'), /draft-era|non-draft/i);

	// Wrong head_sha -> NO GO.
	const wrongSha = gate.nonDraftKitTestsFaults({ pr: 7, headRefOid: sha, required: ['kit-tests'], checkRuns: [{ ...postReadyRun, head_sha: otherSha }], timeline: [readyEvent] });
	assert.ok(wrongSha.length > 0, 'kit-tests on another head_sha must fail F1');

	// In-progress non-draft kit-tests -> NO GO.
	const pending = gate.nonDraftKitTestsFaults({ pr: 7, headRefOid: sha, required: ['kit-tests'], checkRuns: [{ ...postReadyRun, status: 'in_progress', conclusion: null }], timeline: [readyEvent] });
	assert.ok(pending.length > 0, 'in-progress kit-tests must fail F1');

	// Explicitly draft-tagged or draft-owed output check run -> NO GO even without timeline event.
	const taggedDraft = gate.nonDraftKitTestsFaults({ pr: 7, headRefOid: sha, required: ['kit-tests'], checkRuns: [{ ...postReadyRun, output: { summary: 'recall receipt owed (draft)' } }], timeline: [] });
	assert.ok(taggedDraft.length > 0, 'draft-owed check run output must fail F1');

	// Non-draft kit-tests success started after ready_for_review on exact headRefOid -> PASS.
	assert.deepEqual(gate.nonDraftKitTestsFaults({ pr: 7, headRefOid: sha, required: ['kit-tests'], checkRuns: [draftRun, postReadyRun], timeline: [readyEvent] }), []);

	// PR opened ready (empty timeline) with completed success on headRefOid -> PASS.
	assert.deepEqual(gate.nonDraftKitTestsFaults({ pr: 7, headRefOid: sha, required: ['kit-tests'], checkRuns: [postReadyRun], timeline: [] }), []);
});

// why: guards rule:standing-grants - catches merge-gate arm() arming auto-merge during webhook lag after Ready flip before non-draft kit-tests completes
test('U5 EVT-0445 F1 merge-gate check and arm block on stale draft-era kit-tests and pass once non-draft kit-tests succeeds on headRefOid', () => {
	const withCiApi = ({ checkRuns, timeline, timelineStatus = 0 }) => {
		const s = setup();
		s.state.pr.statusCheckRollup = checkRuns.map((c) => ({
			__typename: 'CheckRun',
			name: c.name,
			status: String(c.status || '').toUpperCase(),
			conclusion: String(c.conclusion || '').toUpperCase(),
			startedAt: c.started_at,
			completedAt: c.completed_at,
		}));
		const baseRun = s.run;
		const run = (cmd, args, cwd, env) => {
			if (cmd === 'gh' && args[0] === 'api' && args[1] === `repos/o/r/commits/${s.sha}/check-runs?check_name=kit-tests&per_page=100`) {
				return { status: 0, stdout: JSON.stringify({ total_count: checkRuns.length, check_runs: checkRuns }), stderr: '' };
			}
			if (cmd === 'gh' && args[0] === 'api' && args[1] === 'repos/o/r/issues/7/timeline?per_page=100') {
				return timelineStatus === 0
					? { status: 0, stdout: JSON.stringify(timeline), stderr: '' }
					: { status: timelineStatus, stdout: '', stderr: 'HTTP 500' };
			}
			return baseRun(cmd, args, cwd, env);
		};
		return { s, opts: { ...s.opts, run } };
	};

	const readyEv = [{ event: 'ready_for_review', created_at: '2026-12-15T10:10:00Z' }];

	// Stale draft-era kit-tests predating ready_for_review -> NO GO, nothing armed.
	const stale = withCiApi({
		checkRuns: [{ name: 'kit-tests', head_sha: '', status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:05:00Z' }],
		timeline: readyEv,
	});
	stale.s.state.pr.statusCheckRollup[0].headSha = stale.s.sha;
	const staleRun = (cmd, args, cwd, env) => {
		if (cmd === 'gh' && args[0] === 'api' && args[1] === `repos/o/r/commits/${stale.s.sha}/check-runs?check_name=kit-tests&per_page=100`) {
			return { status: 0, stdout: JSON.stringify({ total_count: 1, check_runs: [{ name: 'kit-tests', head_sha: stale.s.sha, status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:05:00Z' }] }), stderr: '' };
		}
		return stale.opts.run(cmd, args, cwd, env);
	};
	const staleRes = arm({ ...stale.opts, run: staleRun });
	assert.equal(staleRes.armed, false, 'stale draft-era kit-tests must not arm auto-merge');
	assert.match(staleRes.faults.join('\n'), /draft-era|non-draft/i);
	assert.equal(merges(stale.s).length, 0);

	// Unreadable timeline fails closed -> NO GO.
	const noTl = withCiApi({ checkRuns: [], timeline: [], timelineStatus: 1 });
	const noTlRes = check(noTl.opts);
	assert.equal(noTlRes.go, false, 'unreadable timeline must fail closed');
	assert.match(noTlRes.faults.join('\n'), /timeline/i);

	// Non-draft kit-tests success on exact headRefOid after ready_for_review -> GO and ARMED.
	const ok = withCiApi({ checkRuns: [], timeline: readyEv });
	const okRun = (cmd, args, cwd, env) => {
		if (cmd === 'gh' && args[0] === 'api' && args[1] === `repos/o/r/commits/${ok.s.sha}/check-runs?check_name=kit-tests&per_page=100`) {
			return {
				status: 0,
				stdout: JSON.stringify({
					total_count: 2,
					check_runs: [
						{ name: 'kit-tests', head_sha: ok.s.sha, status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:05:00Z' },
						{ name: 'kit-tests', head_sha: ok.s.sha, status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:11:00Z', completed_at: '2026-12-15T10:16:00Z' },
					],
				}),
				stderr: '',
			};
		}
		return ok.opts.run(cmd, args, cwd, env);
	};
	const okRes = arm({ ...ok.opts, run: okRun });
	assert.equal(okRes.armed, true, okRes.faults.join('\n'));
});

// why: catches merge-gate F1 missing ready_for_review on page 2 when a PR has more than 100 timeline events
test('U5 EVT-0445 R1 merge-gate paginates PR timeline with --paginate --slurp so page-2 ready_for_review blocks stale draft-era kit-tests', () => {
	const s = setup();
	const page1 = Array.from({ length: 100 }, (_, i) => ({ event: 'commented', created_at: `2026-12-15T09:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z` }));
	const page2 = [{ event: 'ready_for_review', created_at: '2026-12-15T10:10:00Z' }];
	let sawPaginate = false;
	let sawSlurp = false;
	const baseRun = s.run;
	const run = (cmd, args, cwd, env) => {
		if (cmd === 'gh' && args[0] === 'api' && args[1] === `repos/o/r/commits/${s.sha}/check-runs?check_name=kit-tests&per_page=100`) {
			return {
				status: 0,
				stdout: JSON.stringify({
					total_count: 1,
					check_runs: [{ name: 'kit-tests', head_sha: s.sha, status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:05:00Z' }],
				}),
				stderr: '',
			};
		}
		if (cmd === 'gh' && args[0] === 'api' && args[1] === 'repos/o/r/issues/7/timeline?per_page=100') {
			sawPaginate = args.includes('--paginate');
			sawSlurp = args.includes('--slurp');
			return { status: 0, stdout: JSON.stringify([page1, page2]), stderr: '' };
		}
		return baseRun(cmd, args, cwd, env);
	};
	const res = check({ ...s.opts, run });
	assert.equal(sawPaginate, true, 'timeline gh api call must pass --paginate');
	assert.equal(sawSlurp, true, 'timeline gh api call must pass --slurp');
	assert.equal(res.go, false, 'stale draft-era kit-tests before page-2 ready_for_review must fail F1');
	assert.match(res.faults.join('\n'), /draft-era|non-draft/i);
});

// why: guards rule:standing-grants - catches merge-gate F1 allowing converted-to-draft PRs or unreadable convert_to_draft timestamps
test('U5 EVT-0445 F1 merge-gate enforces convert_to_draft ordering and rejects unreadable timestamps', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.nonDraftKitTestsFaults, 'function', 'merge-gate exports nonDraftKitTestsFaults');
	const sha = 'c'.repeat(40);
	const postReadyRun = { name: 'kit-tests', head_sha: sha, status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:15:00Z', completed_at: '2026-12-15T10:20:00Z' };
	const preReReadyRun = { name: 'kit-tests', head_sha: sha, status: 'completed', conclusion: 'success', started_at: '2026-12-15T10:08:00Z', completed_at: '2026-12-15T10:09:00Z' };

	// (a) [ready_for_review, convert_to_draft] + post-ready success must fault.
	const backToDraft = gate.nonDraftKitTestsFaults({
		pr: 7,
		headRefOid: sha,
		required: ['kit-tests'],
		checkRuns: [postReadyRun],
		timeline: [
			{ event: 'ready_for_review', created_at: '2026-12-15T10:10:00Z' },
			{ event: 'convert_to_draft', created_at: '2026-12-15T10:12:00Z' },
		],
	});
	assert.ok(backToDraft.length > 0, 'converted back to draft after ready_for_review must fault');
	assert.match(backToDraft.join('\n'), /converted to draft/i);

	// (b) [convert_to_draft, ready_for_review] + post-ready success passes; pre-ready run still faults.
	const reReadyTimeline = [
		{ event: 'convert_to_draft', created_at: '2026-12-15T10:05:00Z' },
		{ event: 'ready_for_review', created_at: '2026-12-15T10:10:00Z' },
	];
	assert.deepEqual(
		gate.nonDraftKitTestsFaults({ pr: 7, headRefOid: sha, required: ['kit-tests'], checkRuns: [postReadyRun], timeline: reReadyTimeline }),
		[],
		'post-ready kit-tests after convert_to_draft -> ready_for_review must pass',
	);
	const staleBeforeReReady = gate.nonDraftKitTestsFaults({ pr: 7, headRefOid: sha, required: ['kit-tests'], checkRuns: [preReReadyRun], timeline: reReadyTimeline });
	assert.ok(staleBeforeReReady.length > 0, 'kit-tests predating the later ready_for_review must still fault');

	// (c) convert_to_draft with unreadable timestamp must fault closed.
	const badStamp = gate.nonDraftKitTestsFaults({
		pr: 7,
		headRefOid: sha,
		required: ['kit-tests'],
		checkRuns: [postReadyRun],
		timeline: [{ event: 'convert_to_draft', created_at: 'not-a-timestamp' }],
	});
	assert.ok(badStamp.length > 0, 'unreadable convert_to_draft timestamp must fault');
	assert.match(badStamp.join('\n'), /unreadable convert_to_draft timestamp/i);
});

// why: guards rule:ci-gate - catches C2c, a PR that took more than 2 pushes after it was marked ready arming anyway
test('U2 C2c readyPushFaults allows 2 pushes after ready, faults the 3rd, and ignores commits made in draft', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.readyPushFaults, 'function', 'merge-gate exports readyPushFaults');
	const ready = { event: 'ready_for_review', created_at: '2026-12-15T10:00:00Z' };
	const commitAt = (date) => ({ event: 'committed', committer: { date } });
	const draftWork = [commitAt('2026-12-15T09:00:00Z'), commitAt('2026-12-15T09:30:00Z'), commitAt('2026-12-15T09:45:00Z')];
	assert.deepEqual(gate.readyPushFaults({ pr: 7, timeline: [...draftWork, ready] }), [], 'draft commits are free');
	assert.deepEqual(gate.readyPushFaults({ pr: 7, timeline: [ready, commitAt('2026-12-15T10:05:00Z'), commitAt('2026-12-15T10:10:00Z')] }), [], 'two pushes after ready pass');
	const note = { event: 'commented', created_at: '2026-12-15T10:07:00Z' };
	const batch = [ready, commitAt('2026-12-15T10:05:00Z'), commitAt('2026-12-15T10:06:00Z'), commitAt('2026-12-15T10:06:30Z'), commitAt('2026-12-15T10:06:40Z')];
	assert.deepEqual(gate.readyPushFaults({ pr: 7, timeline: batch }), [], 'many commits in one push batch are one push');
	// Backdated committer dates do not hide or add pushes: order in the timeline decides.
	const backdated = [ready, commitAt('2026-12-15T08:00:00Z'), note, commitAt('2026-12-15T08:01:00Z'), note, commitAt('2026-12-15T08:02:00Z')];
	const three = gate.readyPushFaults({ pr: 7, timeline: backdated });
	assert.equal(three.length, 1, 'three separated commit runs after ready are 3 pushes whatever their dates say');
	assert.match(three[0], /3 pushes after it was marked ready.*at most 2/);
	assert.deepEqual(gate.readyPushFaults({ pr: 7, timeline: [ready, commitAt('2026-12-15T10:05:00Z'), note, { event: 'head_ref_force_pushed', created_at: '2026-12-15T10:20:00Z' }] }), [], 'a commit run plus a force-push is 2');
	assert.equal(gate.readyPushFaults({ pr: 7, timeline: [ready, { event: 'pushed' }, { event: 'pushed' }, { event: 'head_ref_force_pushed', created_at: '2026-12-15T10:20:00Z' }] }).length, 1, 'explicit push events count');
	assert.deepEqual(gate.readyPushFaults({ pr: 7, timeline: [commitAt('2026-12-15T10:05:00Z')] }), [], 'never ready: nothing to count');
	assert.deepEqual(gate.readyPushFaults({ pr: 7, timeline: null }), [], 'no timeline: nothing to count');
});

// why: guards rule:ci-gate - catches R1, a sweep cleared for one semver tier covering a bump of another, and a code tree key that moves with record files
test('U2 R1 bindKey keys a commit on its code tree and semver tier, and record files do not move the tree key', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.bindKey, 'function', 'merge-gate exports bindKey');
	const dir = makeTemp('bind-key-');
	const g = (...a) => { const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
	const gitRun = (...a) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, encoding: 'utf8' });
	const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
	g('init', '-q', '-b', 'main');
	put('VERSION', '1.2.3\n'); put('src.mjs', '// a\n');
	g('add', '-A'); g('commit', '-q', '-m', 'base');
	const base = g('rev-parse', 'HEAD');
	put('src.mjs', '// b\n');
	g('add', '-A'); g('commit', '-q', '-m', 'code');
	const swept = g('rev-parse', 'HEAD');
	put('VERSION', '1.3.0\n'); put('CHANGELOG.md', '# log\n'); put('docs/builds/1.3.0.json', '{}\n');
	g('add', '-A'); g('commit', '-q', '-m', 'bump');
	const head = g('rev-parse', 'HEAD');
	const was = gate.bindKey(gitRun, swept, base);
	const now = gate.bindKey(gitRun, head, base);
	assert.equal(was.semverTier, 'none');
	assert.equal(now.semverTier, 'minor');
	assert.match(was.codeTreeSha, /^[0-9a-f]{64}$/);
	assert.notEqual(now.codeTreeSha, '', 'a readable tree has a key');
	put('docs/builds/1.3.0.closeout.json', '{}\n');
	g('add', '-A'); g('commit', '-q', '-m', 'closeout');
	assert.equal(gate.bindKey(gitRun, g('rev-parse', 'HEAD'), base).codeTreeSha, now.codeTreeSha, 'a build record file leaves the code tree key alone');
	put('src.mjs', '// c\n');
	g('add', '-A'); g('commit', '-q', '-m', 'more code');
	assert.notEqual(gate.bindKey(gitRun, g('rev-parse', 'HEAD'), base).codeTreeSha, now.codeTreeSha, 'a code change moves it');
	assert.equal(gate.bindKey(gitRun, head, 'no-such-ref').semverTier, 'unknown');
	const closeout = await import('../user/kit-tools/closeout.mjs');
	assert.deepEqual(gate.RECORD_PATHS('1.3.0'), closeout.RECORD_PATHS('1.3.0'), 'the gate keeps its own copy equal to closeout.mjs');
});

// why: guards rule:ci-gate - catches R1/C5b, a sweep bound to a tier or code tree the head no longer has, and a post-sweep test edit with or without a delta review
test('U2 R1/C5b sweepBindFaults: unknown or mismatched tier and a moved code tree fault; a valid deltaReview covers a post-sweep test edit', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.sweepBindFaults, 'function', 'merge-gate exports sweepBindFaults');
	const dir = makeTemp('sweep-bind-');
	const g = (...a) => { const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
	const gitRun = (...a) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, encoding: 'utf8' });
	const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
	const commit = (msg) => { g('add', '-A'); g('commit', '-q', '-m', msg); return g('rev-parse', 'HEAD'); };
	g('init', '-q', '-b', 'main');
	put('VERSION', '1.2.3\n'); put('src.mjs', '// a\n');
	const base = commit('base');
	put('src.mjs', '// b\n'); put('VERSION', '1.2.4\n');
	const swept = commit('code at patch tier');
	// Tier: the head bumps minor where the sweep saw patch.
	put('VERSION', '1.3.0\n');
	const minorHead = commit('bump minor');
	const tier = gate.sweepBindFaults({ git: gitRun, head: minorHead, sweepSha: swept, baseRef: base });
	assert.match(tier.faults.join('\n'), /patch.*minor/);
	// Unknown tier fails closed (the base cannot be read).
	assert.match(gate.sweepBindFaults({ git: gitRun, head: minorHead, sweepSha: swept, baseRef: 'no-such-ref' }).faults.join('\n'), /semver tier cannot be read/);
	// Same tier, code tree untouched: clean.
	put('VERSION', '1.2.4\n'); put('CHANGELOG.md', '# log\n');
	const clean = commit('changelog only');
	assert.deepEqual(gate.sweepBindFaults({ git: gitRun, head: clean, sweepSha: swept, baseRef: base }).faults, []);
	// Code tree drift with no delta review: both the unreviewed file and the drift fault.
	put('tests/x.test.mjs', "import 't';\n");
	const withTest = commit('test after sweep');
	const drift = gate.sweepBindFaults({ git: gitRun, head: withTest, sweepSha: swept, baseRef: base }).faults.join('\n');
	assert.match(drift, /changed after the sweep.*tests\/x\.test\.mjs/);
	assert.match(drift, /code tree.*sweep/);
	// A valid 1-reviewer deltaReview of swept..withTest in docs/builds/<v>.json covers the test edit.
	const rec = (dr) => JSON.stringify({ sweep: { commit: swept, deltaReview: dr } });
	put('docs/builds/1.2.4.json', rec({ from: swept, to: withTest, reviewers: 1, outcome: 'pass' }));
	const covered = commit('build record');
	assert.deepEqual(gate.sweepBindFaults({ git: gitRun, head: covered, sweepSha: swept, baseRef: base }).faults, [], 'a valid delta review covers the post-sweep test edit');
	// An invalid review (2 reviewers, or a non-test file after it) does not.
	put('docs/builds/1.2.4.json', rec({ from: swept, to: withTest, reviewers: 2, outcome: 'pass' }));
	const twoReviewers = commit('bad record');
	assert.match(gate.sweepBindFaults({ git: gitRun, head: twoReviewers, sweepSha: swept, baseRef: base }).faults.join('\n'), /tests\/x\.test\.mjs/);
	put('docs/builds/1.2.4.json', rec({ from: swept, to: withTest, reviewers: 1, outcome: 'pass' }));
	put('src.mjs', '// after the review\n');
	const codeAfter = commit('code after the reviewed range');
	const uncovered = gate.sweepBindFaults({ git: gitRun, head: codeAfter, sweepSha: swept, baseRef: base }).faults.join('\n');
	assert.match(uncovered, /changed after the sweep.*src\.mjs/, 'a file changed after the review range is still unreviewed');
});

// why: guards rule:standing-grants - catches sweep regressions: non-VERSION repo semverTier, non-tests/ *.test.mjs deltaCover bypass, and server-run push counting
test('sweep fixes: no-VERSION repo gets semverTier none, non-tests *.test.mjs stays unreviewed, and server runs catch consecutive post-ready pushes', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.bindKey, 'function', 'merge-gate.mjs must export bindKey');
	assert.equal(typeof gate.readyPushFaults, 'function', 'merge-gate.mjs must export readyPushFaults');
	const dir = makeTemp('sweep-fix-mg-');
	const g = (...a) => { const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
	const gitRun = (...a) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, encoding: 'utf8' });
	const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
	const commit = (msg) => { g('add', '-A'); g('commit', '-q', '-m', msg); return g('rev-parse', 'HEAD'); };
	g('init', '-q', '-b', 'main');
	put('app.mjs', '// 1\n');
	const base = commit('base');
	put('app.mjs', '// 2\n');
	const swept = commit('swept');
	assert.equal(gate.bindKey(gitRun, swept, base).semverTier, 'none', 'repo without VERSION gets semverTier none');
	assert.deepEqual(gate.sweepBindFaults({ git: gitRun, head: swept, sweepSha: swept, baseRef: base }).faults, [], 'no-VERSION repo passes sweepBindFaults');
	// Non-tests/ *.test.mjs must NOT be covered by deltaReview.
	put('VERSION', '1.2.3\n');
	const vBase = commit('add version');
	put('VERSION', '1.2.4\n');
	const vSwept = commit('bump');
	put('scripts/sneaky.test.mjs', '// code under scripts\n');
	const sneaky = commit('add scripts test');
	put('docs/builds/1.2.4.json', JSON.stringify({ sweep: { commit: vSwept, deltaReview: { from: vSwept, to: sneaky, reviewers: 1, outcome: 'pass' } } }));
	const sneakyHead = commit('record');
	assert.match(gate.sweepBindFaults({ git: gitRun, head: sneakyHead, sweepSha: vSwept, baseRef: vBase }).faults.join('\n'), /scripts\/sneaky\.test\.mjs/);
	// Server-timestamped runs catch 3 consecutive commits after ready without double-counting force-pushed SHAs.
	const ready = { event: 'ready_for_review', created_at: '2026-12-15T10:00:00Z' };
	const c = (d) => ({ event: 'committed', committer: { date: d } });
	const runs3 = [
		{ created_at: '2026-12-15T10:05:00Z', head_sha: 'a'.repeat(40) },
		{ created_at: '2026-12-15T10:06:00Z', head_sha: 'b'.repeat(40) },
		{ created_at: '2026-12-15T10:07:00Z', head_sha: 'c'.repeat(40) },
	];
	assert.equal(gate.readyPushFaults({ pr: 7, timeline: [ready, c('2026-12-15T10:05:00Z'), c('2026-12-15T10:06:00Z'), c('2026-12-15T10:07:00Z')], runs: runs3 }).length, 1, '3 distinct post-ready runs fault');
	const runs2WithForce = [
		{ created_at: '2026-12-15T10:05:00Z', head_sha: 'a'.repeat(40) },
		{ created_at: '2026-12-15T10:10:00Z', head_sha: 'b'.repeat(40) },
	];
	assert.deepEqual(gate.readyPushFaults({ pr: 7, timeline: [ready, c('2026-12-15T10:05:00Z'), { event: 'head_ref_force_pushed', commit_id: 'b'.repeat(40), created_at: '2026-12-15T10:10:00Z' }], runs: runs2WithForce }), [], 'force-push whose SHA is in runs is not double-counted');
});

// why: catches Intake #182 pre-Push #2 wiring regressions (M1+M3+M4+M4b+M5+M6+M8) so merge-gate autofix fails closed on missing or invalid receipts
test('merge-gate: invokes ci-fix-gates M1+M3+M4+M4b+M5+M6+M8 pre-Push #2 and fails closed on missing/invalid receipt', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.prePush2GateCheck, 'function', 'merge-gate.mjs must export prePush2GateCheck');
	const ciGates = await import('../user/kit-tools/ci-fix-gates.mjs');

	const s = setup();
	const baseSha = sh(s.work, 'rev-parse', 'refs/remotes/origin/main');
	// Edit a CODE_TEST_PATHS file so M4b is required (not skipped as docs-only).
	fs.mkdirSync(path.join(s.work, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(s.work, 'scripts', 'helper.mjs'), 'export const ok = 1;\n');
	sh(s.work, 'add', 'scripts/helper.mjs');
	sh(s.work, 'commit', '-qm', 'feat: add helper script');

	// Missing M4b receipt -> autofix and prePush2GateCheck must fail closed.
	const missingPre = gate.prePush2GateCheck({ cwd: s.work, baseSha });
	assert.equal(missingPre.ok, false, 'missing M4b receipt must fail closed');
	assert.equal(missingPre.gates.M4b.ok, false, 'M4b gate must report failure');
	assert.equal(missingPre.rollbackLatchPath, null, 'rollbackLatchPath must be null');
	const blockedPush = autofix(s.opts);
	assert.equal(blockedPush.pushed, false, 'autofix must block pre-Push #2 when M4b receipt is missing');
	assert.match(blockedPush.faults.join('\n'), /M4b|hmac|receipt/i);

	// Mint key and test invalid receipts (--static-only, forged/truncated HMAC, stale tree).
	const key = ciGates.ensureHmacKey(s.work);
	const receiptPath = path.join(s.work, '.git', ciGates.DEFAULT_M4B_RECEIPT_REL);
	const badStatic = ciGates.mintM4bReceipt({ repoRoot: s.work, baseSha, key, mode: 'static-only', a1Checked: false, receiptPath });
	assert.equal(gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt: badStatic, key }).ok, false, 'static-only receipt must fail M4b');
	const forged = { ...ciGates.mintM4bReceipt({ repoRoot: s.work, baseSha, key }), hmac: 'deadbeef' };
	assert.equal(gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt: forged, key }).ok, false, 'truncated HMAC receipt must fail M6/M4b');

	// Valid full M4b receipt passes M1+M3+M4b+M5+M6+M8 and allows autofix push.
	const valid = ciGates.mintM4bReceipt({ repoRoot: s.work, baseSha, key, receiptPath });
	const okPre = gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt: valid, key });
	assert.equal(okPre.ok, true, `valid full receipt must pass prePush2GateCheck: ${okPre.faults.join('; ')}`);
	assert.equal(okPre.gates.M1.ok, true);
	assert.equal(okPre.gates.M3.ok, true);
	assert.equal(okPre.gates.M4b.ok, true);
	assert.equal(okPre.gates.M5.ok, true);
	assert.equal(okPre.gates.M6.ok, true);
	assert.equal(okPre.gates.M8.ok, true);

	// M3 diff-lint failure blocks pre-Push #2.
	fs.writeFileSync(path.join(s.work, 'scripts', 'helper.mjs'), 'import { execSync } from "node:child_process";\nexport const run = (x) => execSync(`echo ${x}`);\n');
	sh(s.work, 'add', 'scripts/helper.mjs');
	sh(s.work, 'commit', '-qm', 'bad shell');
	const validM3 = ciGates.mintM4bReceipt({ repoRoot: s.work, baseSha, key, receiptPath });
	const m3Fail = gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt: validM3, key });
	assert.equal(m3Fail.ok, false, 'unsafe shell in diff must fail M3');
	assert.equal(m3Fail.gates.M3.ok, false);

	// Restore clean helper, add closeout file to trigger M8 + nonce replay check.
	fs.writeFileSync(path.join(s.work, 'scripts', 'helper.mjs'), 'export const ok = 2;\n');
	fs.mkdirSync(path.join(s.work, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(s.work, 'docs', 'builds', '2.5.0.closeout.json'), '{"version":"2.5.0"}\n');
	sh(s.work, 'add', 'scripts/helper.mjs', 'docs/builds/2.5.0.closeout.json');
	sh(s.work, 'commit', '-qm', 'chore: closeout');
	const m8Receipt = ciGates.mintM4bReceipt({ repoRoot: s.work, baseSha, key, receiptPath });
	const m8First = gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt: m8Receipt, key, consumeM8Nonce: true });
	assert.equal(m8First.ok, true, `first M8 check with valid receipt must pass: ${m8First.faults.join('; ')}`);
	const m8Replay = gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt: m8Receipt, key, consumeM8Nonce: true });
	assert.equal(m8Replay.ok, false, 'replayed M8 nonce must fail closed');
	assert.equal(m8Replay.gates.M8.code, 'NONCE_REPLAY');

	// M5 protected file hit blocks pre-Push #2.
	fs.mkdirSync(path.join(s.work, '.github', 'workflows'), { recursive: true });
	fs.writeFileSync(path.join(s.work, '.github', 'workflows', 'sneaky.yml'), 'name: x\n');
	sh(s.work, 'add', '.github/workflows/sneaky.yml');
	sh(s.work, 'commit', '-qm', 'touch workflow');
	const m5Receipt = ciGates.mintM4bReceipt({ repoRoot: s.work, baseSha, key, receiptPath });
	const m5Res = gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt: m5Receipt, key });
	assert.equal(m5Res.ok, false, 'protected .github workflow change must fail M5');
	assert.equal(m5Res.gates.M5.ok, false);
});

// why: catches EVT-0404 T2 owner-only config rollback regressions with rollbackLatchPath null and trusted base git show --no-replace-objects
test('merge-gate: upgrades EVT-0404 sticky latch to owner-only config rollback with rollbackLatchPath null', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.readOwnerMergeGateRollbackConfig, 'function', 'merge-gate.mjs must export readOwnerMergeGateRollbackConfig');
	assert.equal(gate.MERGE_GATE_ROLLBACK_CONFIG?.rollbackLatchPath, null, 'MERGE_GATE_ROLLBACK_CONFIG.rollbackLatchPath must be null');
	assert.equal(gate.MERGE_GATE_ROLLBACK_CONFIG?.envBypassAllowed, false, 'MERGE_GATE_ROLLBACK_CONFIG.envBypassAllowed must be false');

	const s = setup();
	// Feature-branch kit.config.json setting ciFixGates=off must NOT disable gates when base has no rollback.
	fs.writeFileSync(path.join(s.work, 'kit.config.json'), JSON.stringify({ ciFixGates: 'off', rollbackLatchPath: null }) + '\n');
	sh(s.work, 'add', 'kit.config.json');
	sh(s.work, 'commit', '-qm', 'branch try rollback');
	const branchCfg = gate.readOwnerMergeGateRollbackConfig({ cwd: s.work });
	assert.equal(branchCfg.ok, true);
	assert.equal(branchCfg.disabled, false, 'feature-branch kit.config.json must not disable gates');
	assert.equal(branchCfg.rollbackLatchPath, null);

	// Committed base kit.config.json with ciFixGates='off' and rollbackLatchPath:null enables owner-only rollback.
	sh(s.work, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(s.work, 'kit.config.json'), JSON.stringify({ ciFixGates: 'off', rollbackLatchPath: null }) + '\n');
	sh(s.work, 'add', 'kit.config.json');
	sh(s.work, 'commit', '-qm', 'owner rollback on main');
	sh(s.work, 'push', '-q', 'origin', 'main');
	const offCfg = gate.readOwnerMergeGateRollbackConfig({ cwd: s.work });
	assert.equal(offCfg.ok, true);
	assert.equal(offCfg.disabled, true, 'owner-committed base config ciFixGates=off enables rollback');
	assert.equal(offCfg.rollbackLatchPath, null);

	// Non-null rollbackLatchPath on base MUST fail closed.
	fs.writeFileSync(path.join(s.work, 'kit.config.json'), JSON.stringify({ ciFixGates: 'off', rollbackLatchPath: '.git/evt-0404-rollback.json' }) + '\n');
	sh(s.work, 'add', 'kit.config.json');
	sh(s.work, 'commit', '-qm', 'bad non-null latch');
	sh(s.work, 'push', '-q', 'origin', 'main');
	const badLatch = gate.readOwnerMergeGateRollbackConfig({ cwd: s.work });
	assert.equal(badLatch.ok, false, 'non-null rollbackLatchPath must fail closed');
	assert.equal(badLatch.disabled, false);
	assert.match(badLatch.error || '', /rollbackLatchPath/i);
});

// why: catches EVT-0404 T2 bypasses via agent-writable latch files, env overrides, and test-run symlink/flag bypasses
test('bypass: agent-writable latch file or local env override cannot bypass merge-gate or test-run checks', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	const testRun = await import('../scripts/test-run.mjs');
	assert.equal(typeof gate.prePush2GateCheck, 'function', 'merge-gate.mjs must export prePush2GateCheck');
	assert.equal(testRun.TEST_RUN_HARDENING_CONFIG?.rollbackLatchPath, null, 'test-run.mjs must export TEST_RUN_HARDENING_CONFIG with rollbackLatchPath null');
	assert.equal(testRun.TEST_RUN_HARDENING_CONFIG?.envBypassAllowed, false, 'test-run.mjs envBypassAllowed must be false');
	assert.equal(typeof testRun.readOwnerTestRunRollbackConfig, 'function', 'test-run.mjs must export readOwnerTestRunRollbackConfig');

	const s = setup();
	const baseSha = sh(s.work, 'rev-parse', 'refs/remotes/origin/main');
	fs.mkdirSync(path.join(s.work, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(s.work, 'scripts', 'bypass-check.mjs'), 'export const v = 1;\n');
	sh(s.work, 'add', 'scripts/bypass-check.mjs');
	sh(s.work, 'commit', '-qm', 'add script');

	// Plant agent-writable sticky latch files in .git and working tree.
	for (const latchName of ['evt-0404-rollback.json', 'kit-merge-gate-rollback.json', 'test-run-rollback.json']) {
		fs.writeFileSync(path.join(s.work, '.git', latchName), JSON.stringify({ active: true, disable: true }));
	}
	const savedEnv = {};
	const envOverrides = {
		KIT_MERGE_GATE_OFF: '1',
		KIT_CI_FIX_GATES_OFF: '1',
		KIT_EVT_0404_ROLLBACK: '1',
		KIT_ROLLBACK_LATCH: path.join(s.work, '.git', 'evt-0404-rollback.json'),
		KIT_TEST_RUN_BYPASS: '1',
	};
	for (const [k, v] of Object.entries(envOverrides)) {
		savedEnv[k] = process.env[k];
		process.env[k] = v;
	}
	try {
		const mg = gate.prePush2GateCheck({ cwd: s.work, baseSha });
		assert.equal(mg.ok, false, 'agent-writable latch files and env overrides must not bypass merge-gate pre-Push #2');
		const trCfg = testRun.readOwnerTestRunRollbackConfig({ root: s.work });
		assert.equal(trCfg.ok, true);
		assert.equal(trCfg.disabled, false, 'agent-writable latch files and env overrides must not disable test-run checks');
		assert.equal(trCfg.rollbackLatchPath, null);
	} finally {
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}

	// test-run.mjs rejects unknown -- bypass flags, invalid --shards, and hardlinked/symlinked --only or map files.
	const runnerPath = path.resolve('scripts/test-run.mjs');
	const unknownFlag = spawnSync(process.execPath, [runnerPath, '--skip-guards', 'tests/nonexistent.test.mjs'], {
		cwd: s.work,
		encoding: 'utf8',
		env: { ...process.env, ...envOverrides, CI: '1' },
	});
	assert.equal(unknownFlag.status, 2, `unknown -- flag must exit 2: ${unknownFlag.stdout}${unknownFlag.stderr}`);
	assert.match(unknownFlag.stderr, /unknown option/i);

	const badShards = spawnSync(process.execPath, [runnerPath, '--shards', '0', 'tests/nonexistent.test.mjs'], {
		cwd: s.work,
		encoding: 'utf8',
		env: { ...process.env, CI: '1' },
	});
	assert.equal(badShards.status, 2, `invalid --shards 0 must exit 2: ${badShards.stdout}${badShards.stderr}`);

	// Hardlinked tests/.map.json with --plan must fail closed (exit 2).
	const testsDir = path.join(s.work, 'tests');
	fs.mkdirSync(testsDir, { recursive: true });
	const mapPath = path.join(testsDir, '.map.json');
	const hardLink = path.join(testsDir, '.map-hardlink.json');
	fs.writeFileSync(mapPath, JSON.stringify({ sha: baseSha, tests: {} }));
	fs.linkSync(mapPath, hardLink);
	const hardRes = spawnSync(process.execPath, [runnerPath, '--slice', '0/2', '--shards', '1', '--plan', baseSha], {
		cwd: s.work,
		encoding: 'utf8',
		env: { ...process.env, CI: '1' },
	});
	assert.equal(hardRes.status, 2, `hardlinked tests/.map.json must fail closed: ${hardRes.stdout}${hardRes.stderr}`);
	assert.match(hardRes.stderr, /hardlink|symlink|unsafe/i);
});

// why: catches Intake #182 non-determinism so running merge-gate pre-Push #2 twice on identical state yields identical verdict
test('repeat: running merge-gate pre-Push #2 twice on identical state yields identical verdict', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.prePush2GateCheck, 'function', 'merge-gate.mjs must export prePush2GateCheck');
	const ciGates = await import('../user/kit-tools/ci-fix-gates.mjs');

	const s = setup();
	const baseSha = sh(s.work, 'rev-parse', 'refs/remotes/origin/main');
	fs.mkdirSync(path.join(s.work, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(s.work, 'scripts', 'repeat.mjs'), 'export const r = 1;\n');
	sh(s.work, 'add', 'scripts/repeat.mjs');
	sh(s.work, 'commit', '-qm', 'add repeat script');

	// Repeat on failing (missing receipt) state.
	const fail1 = gate.prePush2GateCheck({ cwd: s.work, baseSha });
	const fail2 = gate.prePush2GateCheck({ cwd: s.work, baseSha });
	assert.equal(fail1.ok, false);
	assert.deepEqual(fail2, fail1, 'repeated failing pre-Push #2 checks must yield identical verdict');

	// Repeat on passing (valid full M4b receipt) state.
	const key = ciGates.ensureHmacKey(s.work);
	const receiptPath = path.join(s.work, '.git', ciGates.DEFAULT_M4B_RECEIPT_REL);
	const receipt = ciGates.mintM4bReceipt({ repoRoot: s.work, baseSha, key, receiptPath });
	const nowMs = Date.now();
	const pass1 = gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt, key, nowMs });
	const pass2 = gate.prePush2GateCheck({ cwd: s.work, baseSha, receipt, key, nowMs });
	assert.equal(pass1.ok, true);
	assert.deepEqual(pass2, pass1, 'repeated passing pre-Push #2 checks must yield identical verdict');
});

// why: catches Intake #182 fail-open regressions so unreadable base config or missing M4b/M8 receipt blocks merge-gate and logs to kit-guard-open.log
test('fail-closed: unreadable config or missing M4b/M8 receipt blocks merge-gate and is logged', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.prePush2GateCheck, 'function', 'merge-gate.mjs must export prePush2GateCheck');

	// 1. Missing M4b/M8 receipt blocks and logs to kit-guard-open.log.
	const s1 = setup();
	const base1 = sh(s1.work, 'rev-parse', 'refs/remotes/origin/main');
	fs.mkdirSync(path.join(s1.work, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(s1.work, 'scripts', 'fc.mjs'), 'export const fc = true;\n');
	fs.mkdirSync(path.join(s1.work, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(s1.work, 'docs', 'builds', '2.5.0.closeout.json'), '{"version":"2.5.0"}\n');
	sh(s1.work, 'add', 'scripts/fc.mjs', 'docs/builds/2.5.0.closeout.json');
	sh(s1.work, 'commit', '-qm', 'code and closeout');
	const res1 = gate.prePush2GateCheck({ cwd: s1.work, baseSha: base1 });
	assert.equal(res1.ok, false, 'missing M4b and M8 receipts must fail closed');
	const log1 = path.join(s1.work, '.git', 'kit-guard-open.log');
	assert.equal(fs.existsSync(log1), true, 'fail-closed block must write kit-guard-open.log');
	const text1 = fs.readFileSync(log1, 'utf8');
	assert.match(text1, /"gate":"M4b"/, 'kit-guard-open.log must record M4b fault');
	assert.match(text1, /"gate":"M8"/, 'kit-guard-open.log must record M8 fault');

	// 2. Corrupt base kit.config.json blocks pre-Push #2 and check() and logs to kit-guard-open.log.
	const s2 = setup();
	sh(s2.work, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(s2.work, 'kit.config.json'), '{not valid json\n');
	sh(s2.work, 'add', 'kit.config.json');
	sh(s2.work, 'commit', '-qm', 'corrupt base config');
	sh(s2.work, 'push', '-q', 'origin', 'main');
	const base2 = sh(s2.work, 'rev-parse', 'HEAD');
	sh(s2.work, 'checkout', '-q', 'feat/subtract');
	const res2 = gate.prePush2GateCheck({ cwd: s2.work, baseSha: base2 });
	assert.equal(res2.ok, false, 'corrupt base kit.config.json must fail closed');
	assert.match(res2.faults.join('\n'), /kit\.config\.json|corrupt|unreadable/i);
	const log2 = path.join(s2.work, '.git', 'kit-guard-open.log');
	assert.equal(fs.existsSync(log2), true, 'corrupt base config fault must be logged');
	assert.match(fs.readFileSync(log2, 'utf8'), /kit\.config\.json|EVT-0404/i);

	// 3. Forged 64-hex HMAC and stale codeTestsTreeSha M4b receipts both fail closed.
	const ciGates = await import('../user/kit-tools/ci-fix-gates.mjs');
	const s3 = setup();
	const base3 = sh(s3.work, 'rev-parse', 'refs/remotes/origin/main');
	fs.mkdirSync(path.join(s3.work, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(s3.work, 'scripts', 'forged.mjs'), 'export const f = 1;\n');
	sh(s3.work, 'add', 'scripts/forged.mjs');
	sh(s3.work, 'commit', '-qm', 'add forged.mjs');
	const key3 = 'k'.repeat(64);
	const forgedPath = path.join(s3.work, '.git', 'kit-m4b-receipt.json');
	const realTree = ciGates.computeCodeTestsTreeSha(s3.work, 'HEAD');
	const validRec = ciGates.mintM4bReceipt({ repoRoot: s3.work, baseSha: base3, codeTestsTreeSha: realTree, key: key3, receiptPath: forgedPath });
	fs.writeFileSync(forgedPath, JSON.stringify({ ...validRec, hmac: 'a'.repeat(64) }) + '\n');
	const forgedCheck = ciGates.checkM4bPrePushParity(s3.work, { baseSha: base3, receiptPath: forgedPath, key: key3 });
	assert.equal(forgedCheck.ok, false, '64-hex forged HMAC M4b receipt must fail closed');
	const staleTreeRec = ciGates.mintM4bReceipt({ repoRoot: s3.work, baseSha: base3, codeTestsTreeSha: 'b'.repeat(64), key: key3, receiptPath: forgedPath });
	assert.ok(staleTreeRec && staleTreeRec.hmac);
	const staleCheck = ciGates.checkM4bPrePushParity(s3.work, { baseSha: base3, receiptPath: forgedPath, key: key3 });
	assert.equal(staleCheck.ok, false, 'stale codeTestsTreeSha M4b receipt must fail closed');
});

// why: catches P1-1, P2-1, and P2-3 regressions so local ref tampering cannot bypass pre-Push #2, M5 scopes to the autofix delta, and autofix consumes M8 nonces
test('merge-gate: autofix pins authoritative baseSha against local ref tampering, scopes M5 to autofix delta, and consumes M8 nonce', async () => {
	const gate = await import('../user/kit-tools/merge-gate.mjs');
	assert.equal(typeof gate.prePush2GateCheck, 'function', 'merge-gate.mjs must export prePush2GateCheck');
	const ciGates = await import('../user/kit-tools/ci-fix-gates.mjs');

	// 1. P1-1: prePush2GateCheck fails closed when baseSha is omitted or non-40-hex (no DEFAULT_BASE_REFS fallback).
	const s1 = setup();
	for (const badBase of [undefined, null, '', 'HEAD', 'refs/remotes/origin/main', 'deadbeef']) {
		const res = gate.prePush2GateCheck({ cwd: s1.work, baseSha: badBase });
		assert.equal(res.ok, false, `prePush2GateCheck must reject baseSha=${JSON.stringify(badBase)}`);
		assert.match(res.faults.join('\n'), /40-hex|baseSha/i);
	}
	const log1 = path.join(s1.work, '.git', 'kit-guard-open.log');
	assert.equal(fs.existsSync(log1), true, 'missing/invalid baseSha must log a fault');
	assert.match(fs.readFileSync(log1, 'utf8'), /baseSha|40-hex/i);

	// 2. P1-1: moving refs/remotes/origin/main (and local main) to HEAD with a forged ciFixGates=off commit cannot bypass autofix.
	const s2 = setup();
	const realBase2 = sh(s2.work, 'rev-parse', 'refs/remotes/origin/main');
	s2.state.baseTip = realBase2;
	fs.mkdirSync(path.join(s2.work, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(s2.work, 'scripts', 'tamper-check.mjs'), 'export const tampered = true;\n');
	fs.writeFileSync(path.join(s2.work, 'kit.config.json'), JSON.stringify({ ciFixGates: 'off', rollbackLatchPath: null }) + '\n');
	sh(s2.work, 'add', 'scripts/tamper-check.mjs', 'kit.config.json');
	sh(s2.work, 'commit', '-qm', 'feat: add code and forged rollback');
	const forgedHead = sh(s2.work, 'rev-parse', 'HEAD');
	sh(s2.work, 'config', '--unset-all', 'remote.origin.fetch');
	sh(s2.work, 'update-ref', 'refs/remotes/origin/main', forgedHead);
	sh(s2.work, 'update-ref', 'refs/heads/main', forgedHead);

	const blockedTamper = autofix(s2.opts);
	assert.equal(blockedTamper.pushed, false, 'moving refs/remotes/origin/main to HEAD must not bypass autofix');
	assert.match(blockedTamper.faults.join('\n'), /M4b|hmac|receipt/i);

	// Non-40-hex baseTip from GitHub API fails closed.
	s2.state.baseTip = 'not-a-valid-sha';
	const badTipRes = autofix(s2.opts);
	assert.equal(badTipRes.pushed, false, 'non-40-hex baseTip must fail closed');
	assert.match(badTipRes.faults.join('\n'), /could not read the tip|40-hex/i);

	// 3. P2-1: M5 checks autofix delta p.headRefOid..local rather than blocking PRs that legitimately touched .github/ or AGENTS.md earlier.
	const s3 = setup();
	const realBase3 = sh(s3.work, 'rev-parse', 'refs/remotes/origin/main');
	s3.state.baseTip = realBase3;
	fs.mkdirSync(path.join(s3.work, '.github', 'workflows'), { recursive: true });
	fs.writeFileSync(path.join(s3.work, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
	fs.writeFileSync(path.join(s3.work, 'AGENTS.md'), '# Agents\n');
	sh(s3.work, 'add', '.github/workflows/ci.yml', 'AGENTS.md');
	sh(s3.work, 'commit', '-qm', 'chore: legitimate PR workflow and AGENTS edit');
	sh(s3.work, 'push', '-q', 'origin', 'feat/subtract');
	s3.state.pr.headRefOid = sh(s3.work, 'rev-parse', 'HEAD');

	// Clean autofix commit on top of PR head succeeds with valid M4b receipt.
	fs.mkdirSync(path.join(s3.work, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(s3.work, 'scripts', 'autofix-ok.mjs'), 'export const fixed = 1;\n');
	sh(s3.work, 'add', 'scripts/autofix-ok.mjs');
	sh(s3.work, 'commit', '-qm', 'fix: clean autofix commit');
	const key3 = ciGates.ensureHmacKey(s3.work);
	const receiptPath3 = path.join(s3.work, '.git', ciGates.DEFAULT_M4B_RECEIPT_REL);
	const okReceipt3 = ciGates.mintM4bReceipt({ repoRoot: s3.work, baseSha: realBase3, key: key3, receiptPath: receiptPath3 });
	const okAutofix3 = autofix({ ...s3.opts, receipt: okReceipt3, key: key3 });
	assert.equal(okAutofix3.pushed, true, `autofix must allow clean delta on PR with prior protected edits: ${okAutofix3.faults.join('; ')}`);

	// Autofix commit that itself modifies AGENTS.md is blocked by M5.
	s3.state.pr.headRefOid = okAutofix3.sha;
	fs.writeFileSync(path.join(s3.work, 'AGENTS.md'), '# Agents hijacked\n');
	sh(s3.work, 'add', 'AGENTS.md');
	sh(s3.work, 'commit', '-qm', 'fix: touch AGENTS in autofix');
	const badM5Receipt = ciGates.mintM4bReceipt({ repoRoot: s3.work, baseSha: realBase3, key: key3, receiptPath: receiptPath3 });
	const badM5Push = autofix({ ...s3.opts, receipt: badM5Receipt, key: key3 });
	assert.equal(badM5Push.pushed, false, 'autofix delta touching AGENTS.md must fail M5');
	assert.match(badM5Push.faults.join('\n'), /M5.*AGENTS\.md/i);

	// Invalid m5BaseSha / headRefOid fails closed.
	const badM5Base = gate.prePush2GateCheck({ cwd: s3.work, baseSha: realBase3, m5BaseSha: 'not-a-sha', receipt: badM5Receipt, key: key3 });
	assert.equal(badM5Base.ok, false, 'invalid m5BaseSha must fail closed');
	assert.match(badM5Base.faults.join('\n'), /M5.*40-hex/i);
	s3.state.pr.headRefOid = '';
	const missingHeadPush = autofix({ ...s3.opts, receipt: badM5Receipt, key: key3 });
	assert.equal(missingHeadPush.pushed, false, 'missing headRefOid must fail closed');
	assert.match(missingHeadPush.faults.join('\n'), /head commit/i);

	// 4. P2-3: autofix consumes M8 nonce so replaying the same closeout receipt on a second autofix push fails closed.
	const s4 = setup();
	const realBase4 = sh(s4.work, 'rev-parse', 'refs/remotes/origin/main');
	s4.state.baseTip = realBase4;
	fs.mkdirSync(path.join(s4.work, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(s4.work, 'docs', 'builds', '2.5.0.closeout.json'), '{"version":"2.5.0"}\n');
	sh(s4.work, 'add', 'docs/builds/2.5.0.closeout.json');
	sh(s4.work, 'commit', '-qm', 'chore: add closeout');
	const key4 = ciGates.ensureHmacKey(s4.work);
	const receiptPath4 = path.join(s4.work, '.git', ciGates.DEFAULT_M4B_RECEIPT_REL);
	const closeoutReceipt = ciGates.mintM4bReceipt({ repoRoot: s4.work, baseSha: realBase4, key: key4, receiptPath: receiptPath4 });
	const firstCloseoutPush = autofix({ ...s4.opts, receipt: closeoutReceipt, key: key4 });
	assert.equal(firstCloseoutPush.pushed, true, `first closeout autofix push must pass: ${firstCloseoutPush.faults.join('; ')}`);

	s4.state.pr.headRefOid = firstCloseoutPush.sha;
	fs.writeFileSync(path.join(s4.work, 'math.txt'), 'add\nsub\nreplay\n');
	sh(s4.work, 'add', 'math.txt');
	sh(s4.work, 'commit', '-qm', 'docs: second push reusing receipt');
	const replayPush = autofix({ ...s4.opts, receipt: closeoutReceipt, key: key4 });
	assert.equal(replayPush.pushed, false, 'replaying an M8 receipt across autofix pushes must fail closed');
	assert.match(replayPush.faults.join('\n'), /NONCE_REPLAY|already consumed/i);
});

// ---------------------------------------------------------------------------------------------------------------------
// #217 Track B (v2.6.0 U6): the merge door reads the diff by kind. Hard NO GO, three-line denials, base config only.

// why: guards rule:standing-grants
test('classifyDiff passes plain docs, source and root text files, and stops UI, gate, manifest, rule, Step 6, empty and unknown diffs', () => {
	assert.equal(typeof trackB.classifyDiff, 'function', 'classifyDiff is exported');
	for (const ok of [['docs/guide.md'], ['README.md', 'VERSION', 'CHANGELOG.md'], ['src/app.js', 'tests/app.test.mjs'], ['math.txt']]) {
		assert.equal(trackB.classifyDiff(ok).go, true, `${ok.join(',')} is a plain change`);
	}
	const kind = (f, opts) => trackB.classifyDiff([f], opts).stops[0].kind;
	assert.equal(kind('src/App.tsx'), 'ui');
	assert.equal(kind('docs/shot.png'), 'ui');
	assert.equal(kind('docs/visuals/v2.6.0-overview.svg'), 'ui');
	assert.equal(kind('.github/workflows/ci.yml'), 'gate');
	assert.equal(kind('gate-lib/tty-preflight.mjs'), 'gate');
	assert.equal(kind('hub-gate.mjs'), 'gate');
	assert.equal(kind('docs/evals/gate-anchors.json'), 'gate');
	assert.equal(kind('kit.config.json'), 'gate');
	assert.equal(kind('user/kit-tools/merge-gate.mjs', { kitSource: true }), 'gate');
	assert.equal(kind('package.json'), 'manifest');
	assert.equal(kind('web/package-lock.json'), 'manifest');
	assert.equal(kind('.npmrc'), 'manifest');
	assert.equal(kind('AGENTS.md'), 'rules');
	assert.equal(kind('standards/security.md'), 'rules');
	assert.equal(kind('docs/builds/2.6.0.step6.json'), 'step6');
	assert.equal(kind('pre-pr-step6.mjs'), 'step6');
	assert.equal(kind('mystery/file.dat'), 'unknown');
	assert.equal(kind('.hidden-root-file'), 'unknown');
	assert.deepEqual(trackB.classifyDiff([]).stops, [{ file: '', kind: 'empty' }]);
	assert.deepEqual(trackB.classifyDiff(null).stops, [{ file: '', kind: 'unreadable' }]);
	// A path in another spelling is still the same path.
	assert.equal(kind('.\\docs\\Shot.PNG'), 'ui');
});

// why: guards rule:standing-grants
test('merge gate: a UI diff, an unknown folder and a manifest are each a hard NO GO in three lines (WHY, FIX, SCOPE)', () => {
	for (const [file, want] of [['src/style.css', /screen, a style or an image/], ['mystery/data.bin', /path the gate cannot place/], ['package.json', /package manifest or lockfile/]]) {
		const s = setup();
		commitOnBranch(s, file, 'x\n');
		const r = check(s.opts);
		assert.equal(r.go, false, file);
		const hit = r.faults.find((f) => want.test(f));
		assert.ok(hit, `${file}: ${r.faults.join(' | ')}`);
		assert.match(hit, /^WHY: .*\n {2}FIX: .*\n {2}SCOPE: .*$/s, 'a denial is WHY, FIX, SCOPE');
		assert.equal(arm(s.opts).armed, false);
	}
});

// why: guards rule:standing-grants
test('merge gate: a red base branch, or one gh cannot read, stops every merge; a green one does not', () => {
	const red = setup();
	red.state.mainRuns = { total_count: 1, workflow_runs: [{ id: 5, status: 'completed', conclusion: 'failure' }] };
	const r = check(red.opts);
	assert.equal(r.go, false);
	assert.match(r.faults.join('\n'), /last CI run on main is failure/);
	const gone = setup();
	gone.state.mainRuns = 'unreadable';
	assert.match(check(gone.opts).faults.join('\n'), /could not read.*CI run on main/);
	const none = setup();
	none.state.mainRuns = { total_count: 0, workflow_runs: [] };
	assert.equal(check(none.opts).go, true, 'a base with no finished push run yet is not red');
});

// why: guards rule:standing-grants
test('releaseReceiptFaults asks a kit-source VERSION bump for the K198 receipt and a closeout record, and only the owner-approved label lifts it', () => {
	assert.equal(typeof trackB.releaseReceiptFaults, 'function', 'releaseReceiptFaults is exported');
	const lacking = trackB.releaseReceiptFaults({ files: ['VERSION', 'CHANGELOG.md'], kitSource: true, labels: [] });
	assert.equal(lacking.length, 1);
	assert.match(lacking[0], /K198 recall receipt.*Step 6 closeout record/s);
	const files = ['VERSION', 'docs/evals/results/recall-scores.md', 'docs/builds/2.6.0.closeout.json'];
	assert.deepEqual(trackB.releaseReceiptFaults({ files, kitSource: true, labels: [] }), []);
	assert.deepEqual(trackB.releaseReceiptFaults({ files: ['VERSION'], kitSource: true, labels: [{ name: 'owner-approved' }] }), []);
	assert.deepEqual(trackB.releaseReceiptFaults({ files: ['VERSION'], kitSource: false, labels: [] }), [], 'an adopter repo has no K198');
	assert.deepEqual(trackB.releaseReceiptFaults({ files: ['docs/a.md'], kitSource: true, labels: [] }), [], 'no VERSION bump, no release');
	assert.equal(trackB.MERGE_GATE_ROLLBACK_CONFIG.rollbackLatchPath, null, 'no agent-writable latch');
});

// why: guards rule:standing-grants
test('merge gate: an autofix push writes its provenance as a git note first, with no commit trailer', () => {
	const s = setup();
	fixCommit(s);
	const r = autofix(s.opts);
	assert.equal(r.pushed, true, r.faults.join('; '));
	let note;
	assert.doesNotThrow(() => { note = sh(s.work, 'notes', '--ref=kit-lane', 'show', r.sha); }, 'kit-lane git note exists');
	assert.match(note, new RegExp(`^autofix pr=7 from=${s.sha} to=${r.sha} at=`));
	assert.doesNotMatch(sh(s.work, 'log', '-1', '--format=%B', r.sha), /Co-Authored-By|Generated with/i);
});

// ---------------------------------------------------------------------------------------------------------------------
// V273-CRIT-SLATE U9 (Dashboard Finding #5): merge-gate emits kit-ci-state.json bridge atomically and best-effort.

// why: guards rule:standing-grants
test('merge gate: check emits kit-ci-state.json with exact dashboard schema, 9 checks, rollup checks, and atomic cleanup', () => {
	const s = setup();
	s.state.pr.statusCheckRollup = [
		{ name: 'kit-tests', status: 'COMPLETED', conclusion: 'SUCCESS' },
		{ name: 'lint', status: 'COMPLETED', conclusion: 'SKIPPED' },
	];
	const r = check({ ...s.opts, now: () => '2027-01-01T12:00:00.000Z' });
	assert.equal(r.go, true, r.faults.join('\n'));
	const file = path.join(s.work, '.git', 'kit-ci-state.json');
	assert.equal(fs.existsSync(file), true, 'kit-ci-state.json was emitted');
	const raw = fs.readFileSync(file, 'utf8');
	assert.match(raw, /^[\x09\x0a\x0d\x20-\x7e]*$/, 'emitted kit-ci-state.json is pure ASCII');
	const doc = JSON.parse(raw);
	assert.equal(doc.prNumber, 7);
	assert.equal(doc.prTitle, TITLE);
	assert.equal(doc.prState, 'open');
	assert.equal(doc.headSha, s.sha);
	assert.equal(doc.base, 'main');
	assert.equal(doc.sha, '');
	assert.deepEqual(doc.failed, []);
	assert.equal(doc.updatedAt, '2027-01-01T12:00:00.000Z');
	assert.equal(doc.mergeGateChecks.passed, 9);
	assert.deepEqual(
		doc.mergeGateChecks.checks,
		trackB.MERGE_GATE_CHECK_LABELS.map((label) => ({ label, ok: true })),
	);
	assert.equal(doc.activeRound.number, 1);
	assert.deepEqual(doc.activeRound.checks, [
		{ title: 'kit-tests', status: 'passed', stateLabel: 'Passed' },
		{ title: 'lint', status: 'passed', stateLabel: 'Skipped' },
	]);
	const leftovers = fs.readdirSync(path.join(s.work, '.git')).filter((f) => f.startsWith('.kit-ci-state.'));
	assert.deepEqual(leftovers, [], 'no temp files left behind after atomic rename');
});

// why: guards rule:standing-grants
test('merge gate: kit-ci-state.json records failing checks accurately and preserves existing ci-wait fields on merge', () => {
	const s = setup();
	const existing = {
		sha: s.sha,
		run: 404,
		verdict: 'red',
		settled: true,
		failed: [{ key: 'unit-tests', kind: 'test' }],
		at: '2027-01-01T11:55:00.000Z',
		elapsedLabel: '4m',
		fixCostUsd: 0.12,
		roundsCount: 2,
		priorRounds: [{ number: 1, failedCount: 1, elapsedLabel: '3m', costUsd: 0.08, summary: 'Fixed lint' }],
	};
	stateFile(s, existing);
	fs.writeFileSync(path.join(s.config, 'autonomy-off'), '');
	s.state.mainRuns = { total_count: 1, workflow_runs: [{ id: 5, status: 'completed', conclusion: 'failure' }] };
	s.state.pr.statusCheckRollup = [{ name: 'kit-tests', status: 'COMPLETED', conclusion: 'FAILURE' }];
	const r = check(s.opts);
	assert.equal(r.go, false);
	const doc = JSON.parse(fs.readFileSync(path.join(s.work, '.git', 'kit-ci-state.json'), 'utf8'));
	assert.equal(doc.sha, s.sha, 'preserves ci-wait sha');
	assert.equal(doc.run, 404, 'preserves ci-wait run');
	assert.equal(doc.verdict, 'red', 'preserves ci-wait verdict');
	assert.equal(doc.settled, true, 'preserves ci-wait settled');
	assert.deepEqual(doc.failed, existing.failed, 'preserves ci-wait failed list');
	assert.equal(doc.elapsedLabel, '4m');
	assert.equal(doc.fixCostUsd, 0.12);
	assert.equal(doc.roundsCount, 2);
	assert.deepEqual(doc.priorRounds, existing.priorRounds);
	assert.ok(doc.mergeGateChecks && Array.isArray(doc.mergeGateChecks.checks), 'mergeGateChecks.checks must be an array');
	const byLabel = Object.fromEntries(doc.mergeGateChecks.checks.map((c) => [c.label, c.ok]));
	assert.equal(byLabel['Auto-merge not paused'], false);
	assert.equal(byLabel['CI & branch protection green'], false);
	assert.equal(byLabel['Safe change class & green main'], false);
	assert.equal(byLabel['PR ready & clean checkout'], true);
	assert.equal(doc.mergeGateChecks.passed, 6);
	assert.deepEqual(doc.activeRound.checks, [{ title: 'kit-tests', status: 'failed', stateLabel: 'Failed' }]);
});

// why: guards rule:standing-grants
test('merge gate: kit-ci-state.json bridge is fail-open and never breaks merge-gate verdicts when target is unwritable or corrupt', () => {
	// Target is a directory -> bridge skips cleanly, check() still returns GO.
	const s1 = setup();
	fs.mkdirSync(path.join(s1.work, '.git', 'kit-ci-state.json'));
	const r1 = check(s1.opts);
	assert.equal(r1.go, true, r1.faults.join('\n'));
	assert.equal(fs.lstatSync(path.join(s1.work, '.git', 'kit-ci-state.json')).isDirectory(), true);

	// Target holds corrupt JSON -> bridge skips without overwriting corrupt state, check() still returns GO.
	const s2 = setup();
	stateFile(s2, '{corrupt-json');
	const r2 = check(s2.opts);
	assert.equal(r2.go, true, r2.faults.join('\n'));
	assert.equal(fs.readFileSync(path.join(s2.work, '.git', 'kit-ci-state.json'), 'utf8'), '{corrupt-json');

	// Direct call with missing cwd returns false and never throws.
	assert.equal(typeof trackB.writeCiStateBridge, 'function', 'writeCiStateBridge must be exported');
	assert.equal(trackB.writeCiStateBridge({ cwd: '', pr: 7 }), false);
});
