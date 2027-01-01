// K65 (1.35.0, the owner's ask 2026-11-15): the release-step check. 1.34.0's tag shipped with no GitHub release notes
// until the owner asked; nothing read the real state of each step before the closeout called the release done. The
// check reads each fact (PR merged, main CI green on the merge commit, the tag on the merge's files, the release notes
// published and audited, the state check, and for the kit the release copy and the installed version) and names every
// one missing. K66: ci-wait reports each CI run's end in one line, unasked, with a line mid-run past ten minutes.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as releaseCheckMod from '../project/.claude/release-check.mjs';
const { releaseCheck, argsOf, repoOf } = releaseCheckMod;
import { ciWait } from '../project/.claude/ci-wait.mjs';

kitTemp.sessionRoot();
const sh = (cwd, ...a) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};

// GitHub is a local repo here: its PR merged as one commit tagged v1.1.0, and a release copy cloned at that tag. The
// fake gh answers the API from that repo, so the tree compare runs on real commits.
function setup() {
	const work = kitTemp.makeTemp('rc-src-');
	sh(work, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(work, 'VERSION'), '1.1.0\n');
	sh(work, 'add', '.');
	sh(work, 'commit', '-qm', 'feat: one');
	sh(work, 'tag', 'v1.1.0');
	const merged = sh(work, 'rev-parse', 'HEAD');
	const project = path.join(kitTemp.makeTemp('rc-proj-'), 'p');
	sh(path.dirname(project), 'clone', '-q', work, project);
	const copy = path.join(kitTemp.makeTemp('rc-copy-'), 'release');
	sh(path.dirname(copy), 'clone', '-q', work, copy);
	sh(copy, 'checkout', '-q', '--detach', 'v1.1.0');
	const installed = kitTemp.makeTemp('rc-bench-');
	fs.mkdirSync(path.join(installed, '.kit'));
	fs.writeFileSync(path.join(installed, '.kit', 'kit-version.json'), JSON.stringify({ version: '1.1.0' }));
	const facts = {
		pr: { state: 'MERGED', mergeCommit: { oid: merged }, baseRefName: 'main' },
		runs: [{ name: 'CI', status: 'completed', conclusion: 'success', headBranch: 'main', event: 'push' }],
		release: { tagName: 'v1.1.0', isDraft: false, body: 'Methodology kit 1.1.0 adds one thing.' },
	};
	const calls = [];
	const gh = (args) => {
		calls.push(args);
		if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify(facts.pr) };
		if (args[0] === 'run') return { status: 0, stdout: JSON.stringify(facts.runs) };
		if (args[0] === 'release') return facts.release ? { status: 0, stdout: JSON.stringify(facts.release) } : { status: 1, stdout: '' };
		if (args[0] === 'api') {
			const ref = args[1].replace(/^repos\/o\/r\/commits\//, '');
			const sha = spawnSync('git', ['-C', work, 'rev-parse', '--verify', '-q', `${ref}^{commit}`], { encoding: 'utf8' }).stdout.trim();
			if (!sha) return { status: 1, stdout: '' };
			const tree = sh(work, 'rev-parse', `${sha}^{tree}`);
			return { status: 0, stdout: JSON.stringify({ sha, commit: { tree: { sha: tree } } }) };
		}
		return { status: 1, stdout: '' };
	};
	const lines = [];
	const deps = { gh, state: () => ({ status: 0, stdout: 'PASS state' }), audit: () => [], log: (l) => lines.push(l) };
	return { project, copy, installed, merged, facts, deps, lines, work, calls, opts: { tag: 'v1.1.0', pr: 5, repo: 'o/r', project } };
}
const all = (r) => r.missing.join('\n');

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
test('a release with every step done passes, names each step it read, and writes nothing in the project', () => {
	const t = setup();
	const before = fs.readdirSync(path.join(t.project, '.git')).sort();
	const tags = sh(t.project, 'tag');
	const r = releaseCheck({ ...t.opts, copy: t.copy, installed: t.installed }, t.deps);
	assert.equal(r.ok, true, t.lines.join('\n'));
	assert.equal(t.lines.filter((l) => /^\[\d\/7\] PASS/.test(l)).length, 7, t.lines.join('\n'));
	assert.deepEqual(fs.readdirSync(path.join(t.project, '.git')).sort(), before, 'no FETCH_HEAD, no new ref file');
	assert.equal(sh(t.project, 'tag'), tags);
	assert.ok(t.calls.every((a) => a[0] === 'api' || a.includes('-R')), 'every gh call names the repo, never the one gh guesses');
	// The build 20 sweep: a complete check is logged in the git folder of the project it checked (the done mark reads
	// it); a check with a step missing logs nothing.
	const logFile = path.join(t.project, '.git', 'kit-release-checks.jsonl');
	t.facts.release = null;
	assert.equal(releaseCheck(t.opts, t.deps).ok, false);
	assert.equal(fs.existsSync(logFile), false, 'a check with a step missing logs nothing');
	t.facts.release = { tagName: 'v1.1.0', isDraft: false, body: 'Methodology kit 1.1.0 adds one thing.' };
	assert.equal(releaseCheck(t.opts, t.deps).ok, true, t.lines.join('\n'));
	assert.ok(fs.existsSync(logFile), 'a complete check is logged');
	assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8').trim()).version, '1.1.0');
});

// J1 (build 11, the owner's pick "take, light"): before an item moves, one number in its result file is run again; a
// result with no re-run, or one whose re-run differs from what it recorded, keeps the release from being called done.
// why: guards rule:anti-hallucination (a recorded number is a claim until it is run again)
test('a result file passes only with a re-run that matches the number it recorded', () => {
	const t = setup();
	const result = path.join(kitTemp.makeTemp('rc-result-'), 'RESULT.md');
	const run = (text) => { fs.writeFileSync(result, text); return releaseCheck({ ...t.opts, result }, t.deps); };
	assert.equal(run('# Verify\n- **Re-run:** workbench list rows: recorded 397, re-run 397\n').ok, true, t.lines.join('\n'));
	assert.equal(run('# Verify\n- **Re-run:** list rows: recorded 1,204, re-run 1204\n').ok, true, 'a thousands comma reads as the same number');
	assert.match(all(run('# Verify\nAll rows verified.\n')), /re-run.*no "Re-run:" line/i);
	assert.match(all(run('# Verify\n- **Re-run:** list rows: recorded 397, re-run 396\n')), /re-run.*397.*396/i);
	assert.match(all(releaseCheck({ ...t.opts, result: path.join(path.dirname(result), 'none.md') }, t.deps)), /re-run.*cannot be read/i);
	assert.deepEqual(argsOf(['v1.0.0', '--pr', '7', '--result', 'r.md']).result, 'r.md');
});

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
// The 1.34.0 miss: the tag was out, the notes were not.
test('notes that are missing, a draft, empty, failing the audit or never audited are named missing', () => {
	for (const [release, audit, want] of [
		[null, () => [], /no published release notes/],
		[{ tagName: 'v1.1.0', isDraft: true, body: 'draft text' }, () => [], /still a draft/],
		[{ tagName: 'v1.1.0', isDraft: false, body: '  ' }, () => [], /no notes/],
		[{ tagName: 'v1.1.0', isDraft: false, body: 'wip' }, () => ['line 1: AI or tool reference'], /fail the release-notes audit: line 1/],
		[{ tagName: 'v1.1.0', isDraft: false, body: 'Notes.' }, () => null, /audit is not installed/],
	]) {
		const t = setup();
		t.facts.release = release;
		t.deps.audit = audit;
		const r = releaseCheck(t.opts, t.deps);
		assert.equal(r.ok, false, JSON.stringify(release));
		assert.match(all(r), want);
	}
	// Build 20: where the release's build record is, the live title and notes must be the ones it writes (v1.45.0 went
	// out with the changelog entry, and five of eleven titles were a bare tag); a project with no record is not asked.
	const written = '# Methodology Kit v1.1.0\n\nOne thing.\n';
	for (const [release, want] of [
		[{ tagName: 'v1.1.0', name: 'v1.1.0', isDraft: false, body: written }, /title is "v1\.1\.0", not "Methodology Kit v1\.1\.0"/],
		[{ tagName: 'v1.1.0', name: 'Methodology Kit v1.1.0', isDraft: false, body: '## 1.1.0 - 2026-11-20\n\n### Added\n\n- One thing.\n' }, /notes are not the ones the build record writes/],
		[{ tagName: 'v1.1.0', name: 'Methodology Kit v1.1.0', isDraft: false, body: written.replace(/\n/g, '\r\n') }, null],
	]) {
		const t = setup();
		fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(t.project, 'docs', 'builds', '1.1.0.json'), '{}');
		t.facts.release = release;
		t.deps.notes = () => written;
		const r = releaseCheck(t.opts, t.deps);
		if (want) assert.match(all(r), want);
		else assert.equal(r.ok, true, all(r));
	}
	// The real writer: with no script beside the record the notes cannot be written; with a release copy, the copy's
	// script writes them, never the project's (the build 20 sweep).
	const t = setup();
	fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(t.project, 'docs', 'builds', '1.1.0.json'), '{}');
	t.facts.release = { tagName: 'v1.1.0', name: 'Methodology Kit v1.1.0', isDraft: false, body: '# Methodology Kit v1.1.0\n\nFrom the copy.\n' };
	assert.match(all(releaseCheck(t.opts, t.deps)), /notes could not be written/);
	for (const [dir, text] of [[t.copy, 'From the copy.'], [t.project, 'From the project.']]) {
		fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'scripts', 'build-record.mjs'), `process.stdout.write('# Methodology Kit v1.1.0\\n\\n${text}\\n');\n`);
	}
	const r = releaseCheck({ ...t.opts, copy: t.copy }, t.deps);
	assert.equal(r.ok, true, all(r));
});

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
test('the live notes run the installed release-notes audit, in a temp folder that is removed after', () => {
	const home = kitTemp.makeTemp('rc-home-');
	fs.mkdirSync(path.join(home, 'skills', 'release-notes'), { recursive: true });
	fs.copyFileSync(path.resolve('user/skills/release-notes/audit.mjs'), path.join(home, 'skills', 'release-notes', 'audit.mjs'));
	if (fs.existsSync(path.resolve('user/skills/skill-path-core.mjs'))) {
		fs.copyFileSync(path.resolve('user/skills/skill-path-core.mjs'), path.join(home, 'skills', 'skill-path-core.mjs'));
	}
	// The audit starts git through the helper install lays beside the PR audits (build 23); missing only on a base from before it.
	if (fs.existsSync(path.resolve('user/kit-tools/audits/safe-spawn.cjs'))) {
		fs.mkdirSync(path.join(home, 'kit-tools', 'audits'), { recursive: true });
		fs.copyFileSync(path.resolve('user/kit-tools/audits/safe-spawn.cjs'), path.join(home, 'kit-tools', 'audits', 'safe-spawn.cjs'));
	}
	const before = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = home;
	try {
		for (const [body, ok] of [['Methodology kit 1.1.0 adds one thing.', true], ['Written by Claude -- fast.', false]]) {
			const t = setup();
			t.facts.release = { tagName: 'v1.1.0', isDraft: false, body };
			delete t.deps.audit;
			const r = releaseCheck(t.opts, t.deps);
			assert.equal(r.ok, ok, t.lines.join('\n'));
			if (!ok) assert.match(all(r), /fail the release-notes audit: line 1/);
		}
	} finally { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; }
});

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
test('every missing step is named at once, and a project with no state script is not a pass', () => {
	const t = setup();
	t.facts.pr = { state: 'OPEN', mergeCommit: null, baseRefName: 'main' };
	t.facts.release = null;
	t.deps.state = () => null;
	fs.writeFileSync(path.join(t.installed, '.kit', 'kit-version.json'), JSON.stringify({ version: '1.0.0' }));
	const r = releaseCheck({ ...t.opts, installed: t.installed }, t.deps);
	assert.equal(r.ok, false);
	for (const want of [/PR 5 is not merged/, /release notes/, /no state check ran/, /installed.*1\.0\.0/]) assert.match(all(r), want);
	const u = setup();
	fs.rmSync(path.join(u.installed, '.kit', 'kit-version.json'));
	assert.match(all(releaseCheck({ ...u.opts, installed: u.installed }, u.deps)), /not stamped/);
});

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
test('main CI counts only push runs on the base branch, every one of them green', () => {
	const run = (o) => ({ name: 'CI', status: 'completed', conclusion: 'success', headBranch: 'main', event: 'push', ...o });
	for (const runs of [
		[run({ conclusion: 'failure' })],
		[run({ status: 'in_progress', conclusion: '' })],
		[],
		[run({ event: 'pull_request' })],
		[run({ headBranch: 'feat/x' })],
		[run({ name: 'recall', event: 'workflow_dispatch' })],
		[run({ conclusion: 'skipped' })],
		[run({}), run({ name: 'Lint', conclusion: 'failure' })],
	]) {
		const t = setup();
		t.facts.runs = runs;
		const r = releaseCheck(t.opts, t.deps);
		assert.equal(r.ok, false, JSON.stringify(runs));
		assert.match(all(r), /main CI/);
	}
});

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
test('a tag whose files are not the merge commit\'s, and a release copy off the tag, are missing', () => {
	const t = setup();
	fs.writeFileSync(path.join(t.work, 'VERSION'), '1.1.1\n');
	sh(t.work, 'commit', '-qam', 'later');
	sh(t.work, 'tag', '-f', 'v1.1.0');
	const r = releaseCheck({ ...t.opts, copy: t.copy }, t.deps);
	assert.equal(r.ok, false);
	assert.match(all(r), /tag v1\.1\.0 .* merge commit's files/);
	assert.match(all(r), /release copy is not on v1\.1\.0/);
	// An annotated tag on the right commit passes: GitHub's commit for a tag name is the commit, never the tag object.
	const u = setup();
	sh(u.work, 'tag', '-f', '-a', '-m', 'release', 'v1.1.0', u.merged);
	assert.equal(releaseCheck({ ...u.opts, copy: u.copy }, u.deps).ok, true, u.lines.join('\n'));
});

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
test('a tag, PR, flag or repo that is not plain is refused before any call', () => {
	for (const [tag, pr] of [['--upload-pack=x', 5], ['a..b', 5], ['v1.1.0', '5; x'], ['v1.1.0', '-1']]) {
		const t = setup();
		const r = releaseCheck({ ...t.opts, tag, pr }, t.deps);
		assert.equal(r.ok, false);
		assert.equal(t.calls.length, 0, `${tag} ${pr}`);
	}
	assert.match(argsOf(['v1', '--pr', '5', '--copy']).why, /--copy needs a value/);
	assert.match(argsOf(['v1', '--pr', '5', '--instaled', 'x']).why, /unknown argument --instaled/);
	assert.match(argsOf(['v1', '--copy', 'x']).why, /--pr are needed/);
	assert.deepEqual(argsOf(['v1', '--pr', '5', '--repo', 'o/r']), { tag: 'v1', pr: '5', repo: 'o/r' });
	assert.equal(repoOf('https://github.com/GoudyMT/working-methodology.git'), 'GoudyMT/working-methodology');
	assert.equal(repoOf('git@github.com:o/r.git'), 'o/r');
	assert.equal(repoOf('C:/somewhere/r.git'), null);
	const t = setup();
	const r = releaseCheck({ ...t.opts, repo: undefined }, t.deps);
	assert.equal(r.ok, false, 'a local origin names no GitHub repo');
	assert.match(all(r), /GitHub repo/);
});

// K66: a fake clock and a fake GitHub that answers each poll in turn.
// A run-list call moves to the next answer; a job read (run view --json jobs) answers from the step the last run-list
// call gave, with no failure while the run is open, and does not move the fake on.
function polls(answers) {
	let i = 0;
	let now = 0;
	let cur = answers[0];
	const lines = [];
	const jobsOf = (id) => {
		const r = cur.find((x) => String(x.databaseId) === id);
		const done = Boolean(r) && r.status === 'completed';
		return { jobs: r ? [{ databaseId: 1, name: r.name, status: done ? 'completed' : 'in_progress', conclusion: done ? r.conclusion : '' }] : [] };
	};
	return {
		lines,
		at: () => now,
		deps: {
			gh: (args) => {
				if (args[0] === 'run' && args[1] === 'view') {
					return { status: 0, stdout: args.includes('--json') ? JSON.stringify(jobsOf(String(args[2]))) : '' };
				}
				cur = answers[Math.min(i++, answers.length - 1)];
				return { status: 0, stdout: JSON.stringify(cur) };
			},
			sleep: (ms) => { now += ms; },
			now: () => now,
			log: (l) => lines.push(`${now} ${l}`),
		},
	};
}
const run = (status, conclusion, name = 'CI', id = name.length) => ({ databaseId: id, name, status, conclusion, url: `https://github.com/o/r/actions/runs/${id}` });
const ends = (p) => p.lines.map((l) => l.replace(/^\d+ /, '')).filter((l) => /^CI (?!done:|still|:)/.test(l));

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
test('ci-wait prints one line as each run ends, green or red, and exits on the settled result', async () => {
	let p = polls([[run('queued', '')], [run('in_progress', '')], [run('completed', 'success')]]);
	const asked = [];
	const gh = p.deps.gh;
	p.deps.gh = (args) => { asked.push(args); return gh(args); };
	let r = await ciWait({ commit: 'abc1234', repo: 'o/r', every: 30 }, p.deps);
	assert.equal(r.code, 0);
	// gh runs outside the project folder, so every call names the repo.
	assert.ok(asked.every((a) => a.join(' ').includes('-R o/r')), JSON.stringify(asked[0]));
	assert.deepEqual(ends(p), ['CI CI: green (success) in 1m00s https://github.com/o/r/actions/runs/2']);
	p = polls([[run('in_progress', ''), run('in_progress', '', 'Lint')], [run('completed', 'failure'), run('in_progress', '', 'Lint')], [run('completed', 'failure'), run('completed', 'success', 'Lint')]]);
	r = await ciWait({ commit: 'abc1234', every: 30 }, p.deps);
	assert.equal(r.code, 1, 'one red run is a red result');
	assert.equal(ends(p).filter((l) => /^CI CI: red \(failure\)/.test(l)).length, 1, 'each end is reported once');
	assert.match(p.lines.at(-1), /CI done: 1 red, 1 green/);
	// A green run re-run while another is open, ending red: the red end is read and decides the result.
	p = polls([[run('completed', 'success'), run('in_progress', '', 'Lint')], [run('in_progress', ''), run('in_progress', '', 'Lint')], [run('completed', 'failure'), run('completed', 'success', 'Lint')]]);
	r = await ciWait({ commit: 'abc1234', every: 30 }, p.deps);
	assert.equal(r.code, 1);
	assert.deepEqual(ends(p).filter((l) => /^CI CI:/.test(l)).map((l) => l.split(' ')[2]), ['green', 'red']);
	// A run that registers after the first ones finish is waited for.
	p = polls([[run('completed', 'success')], [run('completed', 'success'), run('queued', '', 'Deploy')], [run('completed', 'success'), run('completed', 'failure', 'Deploy')]]);
	r = await ciWait({ commit: 'abc1234', every: 30 }, p.deps);
	assert.equal(r.code, 1, 'the late run counts');
	// Only skipped runs pass nothing.
	p = polls([[run('completed', 'skipped')]]);
	r = await ciWait({ commit: 'abc1234', every: 30 }, p.deps);
	assert.equal(r.code, 2);
});

// why: guards the owner's ask of 2026-11-15: confirm each release step and report each CI run (K65, K66)
// planted: {"file":"project/.claude/ci-wait.mjs","was":"if (left <= 0) { log(`CI: gave up after ${max} min; still running: ${open.map((x) => one(x.name)).join(', ') || 'none read'}`); return { code: 2 }; }","to":"if (left <= 0) { log(`CI: gave up after ${max} min; still running: ${open.map((x) => one(x.name)).join(', ') && 'none read'}`); return { code: 2 }; }"}
test('ci-wait says once at ten minutes that a run is still going, and keeps to its limit', async () => {
	const long = Array.from({ length: 40 }, () => [run('in_progress', '')]);
	const p = polls([...long, [run('completed', 'success')]]);
	assert.equal((await ciWait({ commit: 'abc1234', every: 60 }, p.deps)).code, 0);
	const mid = p.lines.filter((l) => /still running after 10 min/.test(l));
	assert.equal(mid.length, 1);
	assert.equal(Number(mid[0].split(' ')[0]), 600000, 'said at ten minutes, not before or later');
	const q = polls([[run('in_progress', '')]]);
	assert.equal((await ciWait({ commit: 'abc1234', every: 600, max: 5 }, q.deps)).code, 2);
	// K189 (the K160 slips): the give-up line names the run still going.
	assert.match(q.lines.at(-1), /gave up after 5 min; still running: CI$/);
	assert.equal(q.at(), 300000, 'a long poll interval does not carry it past --max');
	const none = polls([[]]);
	assert.equal((await ciWait({ commit: 'abc1234', every: 60 }, none.deps)).code, 2);
	assert.match(none.lines.at(-1), /no CI run started/);
});

// K179 (build 23b): each release's plugin is published pinned to the tag and a commit, so the build must record which
// kit commit it came from, and that record must be the tag's commit, or the plugin ships files the tag does not hold.
// why: catches a published plugin built from another commit than the kit tag's
test('a plugin build whose recorded tag or commit is not the kit tag\'s is missing (K179)', () => {
	const t = setup();
	const plugin = kitTemp.makeTemp('rc-plugin-');
	const record = (o) => fs.writeFileSync(path.join(plugin, 'kit-build.json'), JSON.stringify({ name: 'kit', version: '1.1.0', ...o }));
	record({ tag: 'v1.1.0', commit: t.merged });
	const ok = releaseCheck({ ...t.opts, plugin }, t.deps);
	assert.equal(ok.ok, true, t.lines.join('\n'));
	assert.ok(t.lines.some((l) => /PASS plugin build pinned to v1\.1\.0/.test(l)), t.lines.join('\n'));
	record({ tag: 'v1.1.0', commit: 'b'.repeat(40) });
	assert.match(all(releaseCheck({ ...t.opts, plugin }, t.deps)), /plugin build pinned to v1\.1\.0: .*bbbbbbbbbbbb/);
	record({ tag: 'v1.0.9', commit: t.merged });
	assert.match(all(releaseCheck({ ...t.opts, plugin }, t.deps)), /records v1\.0\.9/);
	fs.rmSync(path.join(plugin, 'kit-build.json'));
	assert.match(all(releaseCheck({ ...t.opts, plugin }, t.deps)), /kit-build\.json/);
	assert.equal(argsOf(['v1', '--pr', '5', '--plugin', 'p']).plugin, 'p');
});

// The build 23b sweep: the tag and commit a plugin records are two fields anyone can write, so with the release copy
// the check builds the plugin again from it and holds the guard manifests equal.
// why: catches a published plugin whose files are not the release's though its record says they are
test('a plugin build whose files differ from a build of the release copy is missing', () => {
	const t = setup();
	const plugin = kitTemp.makeTemp('rc-plugin-');
	fs.writeFileSync(path.join(plugin, 'kit-build.json'), JSON.stringify({ name: 'kit', version: '1.1.0', tag: 'v1.1.0', commit: t.merged }));
	const manifest = (files) => JSON.stringify({ files });
	fs.writeFileSync(path.join(plugin, 'guard-manifest.json'), manifest({ 'launch.cjs': 'aa' }));
	const built = [];
	const buildFrom = (want) => (copy, out) => { built.push(copy); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'guard-manifest.json'), manifest(want)); return { status: 0 }; };
	const same = releaseCheck({ ...t.opts, copy: t.copy, plugin }, { ...t.deps, buildPlugin: buildFrom({ 'launch.cjs': 'aa' }) });
	assert.ok(t.lines.some((l) => /PASS plugin files match a build of the release copy/.test(l)), t.lines.join('\n'));
	assert.deepEqual(built, [t.copy]);
	assert.ok(!same.missing.some((m) => /plugin files/.test(m)), same.missing.join('\n'));
	const other = releaseCheck({ ...t.opts, copy: t.copy, plugin }, { ...t.deps, buildPlugin: buildFrom({ 'launch.cjs': 'bb' }) });
	assert.match(all(other), /plugin files.*launch\.cjs/);
	// A copy with a changed file is not the release: its build script is never run.
	fs.writeFileSync(path.join(t.copy, 'extra.txt'), 'x\n');
	built.length = 0;
	assert.match(all(releaseCheck({ ...t.opts, copy: t.copy, plugin }, { ...t.deps, buildPlugin: buildFrom({ 'launch.cjs': 'aa' }) })), /not the clean tag/);
	assert.deepEqual(built, [], 'the build ran from a changed copy');
});

// why: catches commonDirFs on a .git file with no commondir (U1 null)
test('commonDirFs returns null, and never throws, for a .git file with no commondir, no gitdir line or a missing target', async () => {
	// U1: commonDirFs of project/.claude/cli.mjs, reached by a dynamic import so this file loads before that module exists.
	const CLI_MJS = path.resolve('project/.claude/cli.mjs');
	assert.ok(fs.existsSync(CLI_MJS), 'project/.claude/cli.mjs exists');
	const mod = await import((await import('node:url')).pathToFileURL(CLI_MJS).href);
	assert.equal(typeof mod.commonDirFs, 'function', 'cli.mjs exports commonDirFs');
	const commonDirFs = mod.commonDirFs;
	// A main repo folder with a worktree whose .git file, gitdir, commondir and back pointer are all as git writes them.
	const root = kitTemp.makeTemp('common-dir-');
	const gd = path.join(root, 'main', '.git');
	const wtGit = path.join(gd, 'worktrees', 'wt');
	const wt = path.join(root, 'wt');
	for (const [file, text] of [[path.join(gd, 'HEAD'), 'ref: refs/heads/main\n'], [path.join(wtGit, 'HEAD'), 'ref: refs/heads/wt\n'], [path.join(wtGit, 'commondir'), '../..\n'], [path.join(wtGit, 'gitdir'), `${path.join(wt, '.git')}\n`], [path.join(wt, '.git'), `gitdir: ${wtGit}\n`]]) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
	const L = { root, gd, wt, wtGit };
	assert.equal(fs.realpathSync.native(commonDirFs(L.wt)), fs.realpathSync.native(L.gd), 'a layout git wrote names its common folder');
	fs.rmSync(path.join(L.wtGit, 'commondir'));
	assert.equal(commonDirFs(L.wt), null, 'no commondir');
	fs.writeFileSync(path.join(L.wt, '.git'), 'not a pointer\n');
	assert.equal(commonDirFs(L.wt), null, 'no gitdir line');
	fs.writeFileSync(path.join(L.wt, '.git'), `gitdir: ${path.join(L.root, 'gone')}\n`);
	assert.equal(commonDirFs(L.wt), null, 'a gitdir that is not there');
});

// why: catches a plugin release whose sha is not the plugin repo tag, and a plugin flag that stops working alone
test('a plugin release accepts a matching sha and still passes a plugin flag alone (K338, K179)', () => {
	const GOOD = 'a'.repeat(40);
	const BAD = 'b'.repeat(40);
	const faults = [];
	const withSha = argsOf(['v1.1.0', '--pr', '5', '--plugin', 'p', '--sha', GOOD]);
	if (withSha.why !== undefined || withSha.sha !== GOOD || withSha.plugin !== 'p') faults.push(`args with sha: ${JSON.stringify(withSha)}`);
	const bare = argsOf(['v1.1.0', '--pr', '5', '--plugin', 'p']);
	if (bare.why || bare.plugin !== 'p' || bare.sha !== undefined) faults.push(`plugin alone args: ${JSON.stringify(bare)}`);
	const t = setup();
	const plugin = kitTemp.makeTemp('rc-plugin-sha-');
	fs.writeFileSync(path.join(plugin, 'kit-build.json'), JSON.stringify({ name: 'kit', version: '1.1.0', tag: 'v1.1.0', commit: t.merged }));
	const seen = [];
	const gh = (args) => {
		seen.push(args);
		if (args.some((a) => String(a).includes('GoudyMT/kit-plugin'))) {
			return { status: 0, stdout: JSON.stringify({ sha: GOOD, commit: { tree: { sha: 'c'.repeat(40) } } }) };
		}
		return t.deps.gh(args);
	};
	const deps = { ...t.deps, gh };
	const namesPlugin = (args) => args.join(' ').includes('GoudyMT/kit-plugin');
	const good = releaseCheck({ ...t.opts, plugin, sha: GOOD }, deps);
	if (!good.ok) faults.push(`matching sha failed: ${good.missing.join(' | ')}`);
	if (!seen.some(namesPlugin)) faults.push('matching sha made no GoudyMT/kit-plugin gh call');
	if (seen.some((a) => namesPlugin(a) && a.join(' ').includes('o/r'))) faults.push('the plugin sha call also names the kit repo');
	seen.length = 0;
	const bad = releaseCheck({ ...t.opts, plugin, sha: BAD }, deps);
	if (bad.ok || !/GoudyMT\/kit-plugin|sha/i.test(bad.missing.join('\n'))) faults.push(`bad sha: ${JSON.stringify(bad.missing)}`);
	seen.length = 0;
	const legacy = releaseCheck({ ...t.opts, plugin }, deps);
	if (!legacy.ok) faults.push(`plugin flag alone failed: ${legacy.missing.join(' | ')}`);
	if (seen.some(namesPlugin)) faults.push('plugin flag alone called GoudyMT/kit-plugin');
	assert.deepEqual(faults, []);
});

// why: catches a release passed on a closeout file nobody committed (U2 committed)
test('release-check with a dirty closeout file on disk reads the committed HEAD copy', () => {
	const REL = 'docs/builds/1.1.0.closeout.json';
	const STEP = 'release title and notes from the build record';
	const written = '# Methodology Kit v1.1.0\n\nOne thing.\n';
	const GOOD = JSON.stringify({ version: '1.1.0', findings: [], tickets: [] });
	const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
	// A release whose record, and closeout copy unless committed is null, are committed in the record's folder.
	const release = ({ committed = GOOD, sweep = true, where = 'project' } = {}) => {
		const t = setup();
		t.facts.release = { tagName: 'v1.1.0', name: 'Methodology Kit v1.1.0', isDraft: false, body: written };
		t.deps.notes = () => written;
		t.deps.record = () => {};
		t.dir = t[where];
		put(t.dir, 'docs/builds/1.1.0.json', JSON.stringify({ version: '1.1.0', ...(sweep ? { sweep: { commit: t.merged } } : {}) }));
		if (committed !== null) put(t.dir, REL, committed);
		sh(t.dir, 'add', '-A');
		sh(t.dir, 'commit', '-qm', 'docs: the record');
		return t;
	};
	const go = (t, extra = {}) => { t.lines.length = 0; return releaseCheck({ ...t.opts, ...extra }, t.deps); };
	const sixSteps = (t, what) => {
		const numbered = t.lines.filter((l) => /^\[\d+\/\d+\] /.test(l));
		assert.deepEqual(numbered.map((l) => l.split(' ')[0]), [1, 2, 3, 4, 5, 6].map((n) => `[${n}/6]`), `${what} keeps the six steps: ${t.lines.join('\n')}`);
		assert.ok(t.lines.includes('[3/6] PASS tag v1.1.0 on the merge'), `${what} leaves the tag step as it was: ${t.lines.join('\n')}`);
	};
	const passesClean = (t, what) => {
		assert.equal(go(t).ok, true, `${what} passes: ${t.lines.join('\n')}`);
		sixSteps(t, what);
	};

	passesClean(release(), 'a good committed closeout');
	for (const [what, dirty] of [
		['a dirty copy that is not JSON', (file) => fs.writeFileSync(file, '{ not json')],
		['a dirty copy of another version', (file) => fs.writeFileSync(file, JSON.stringify({ version: '9.9.9', findings: [], tickets: [] }))],
		['a copy deleted on disk', (file) => fs.rmSync(file)],
	]) {
		const t = release();
		dirty(path.join(t.dir, REL));
		passesClean(t, `a good committed closeout under ${what}`);
	}
	passesClean(release({ committed: null, sweep: false }), 'a record with no sweep and no closeout file');

	const stepMissing = (r, t, what) => {
		assert.equal(r.ok, false, `${what} is not a complete release: ${t.lines.join('\n')}`);
		assert.ok(r.missing.some((m) => m.startsWith(`${STEP}: `) && /closeout/i.test(m)), `${what}: the ${STEP} step names the closeout: ${t.lines.join('\n')}`);
	};
	// An edit nobody committed must not switch the check off: the sweep in the record at HEAD still asks for the closeout.
	const dropSweep = (t) => put(t.dir, 'docs/builds/1.1.0.json', JSON.stringify({ version: '1.1.0' }));
	const unswept = release({ committed: null });
	dropSweep(unswept);
	put(unswept.dir, REL, GOOD);
	stepMissing(go(unswept), unswept, 'a committed sweep dropped only on disk, with no committed closeout,');
	sixSteps(unswept, 'a committed sweep dropped only on disk');
	const kept = release();
	dropSweep(kept);
	passesClean(kept, 'a committed sweep dropped only on disk, with a good committed closeout,');
	// The other way round: the sweep in the record on disk asks for the closeout before that record is committed.
	const sweepOnDisk = (t) => put(t.dir, 'docs/builds/1.1.0.json', JSON.stringify({ version: '1.1.0', sweep: { commit: t.merged } }));
	const uncommittedSweep = release({ committed: null, sweep: false });
	sweepOnDisk(uncommittedSweep);
	stepMissing(go(uncommittedSweep), uncommittedSweep, 'a sweep only in the record on disk, with no committed closeout,');
	sixSteps(uncommittedSweep, 'a sweep only in the record on disk');
	const closedFirst = release({ sweep: false });
	sweepOnDisk(closedFirst);
	passesClean(closedFirst, 'a sweep only in the record on disk, with a good committed closeout,');
	for (const [what, committed] of [
		['no committed closeout', null],
		['a committed closeout that is not JSON', '{ not json'],
		['a committed closeout with no findings list', JSON.stringify({ version: '1.1.0', tickets: [] })],
		['a committed closeout whose findings is no list', JSON.stringify({ version: '1.1.0', findings: {}, tickets: [] })],
		['a committed closeout with no tickets list', JSON.stringify({ version: '1.1.0', findings: [] })],
		['a committed closeout of another version', JSON.stringify({ version: '9.9.9', findings: [], tickets: [] })],
	]) {
		const t = release({ committed });
		put(t.dir, REL, GOOD);
		stepMissing(go(t), t, `${what}, under a good copy dirty on disk,`);
		sixSteps(t, what);
	}
	const staged = release({ committed: null });
	put(staged.dir, REL, GOOD);
	sh(staged.dir, 'add', REL);
	stepMissing(go(staged), staged, 'a closeout that is staged and not committed');

	// Deleting the record on disk, committing nothing, must not switch the ask off. The rows are collected so one run
	// shows each that fails.
	const RECORD = 'docs/builds/1.1.0.json';
	const faults = [];
	const soft = (fn) => {
		try {
			fn();
		} catch (e) {
			if (e.code !== 'ERR_ASSERTION') throw e;
			faults.push(e.message);
		}
	};
	const asksCloseout = (r, t, what) => {
		assert.equal(r.ok, false, `${what} is not a complete release: ${t.lines.join('\n')}`);
		assert.ok(r.missing.some((m) => /closeout/i.test(m)), `${what}: a problem line names the closeout: ${t.lines.join('\n')}`);
	};
	soft(() => {
		const t = release({ committed: null });
		fs.rmSync(path.join(t.dir, RECORD));
		asksCloseout(go(t), t, 'a committed sweep whose record is deleted on disk, with no committed closeout,');
	});
	soft(() => {
		const t = release({ committed: null });
		sh(t.dir, 'rm', '-q', RECORD);
		asksCloseout(go(t), t, 'a committed sweep whose record deletion is only staged, with no committed closeout,');
	});
	// The release copy is the other place the record is looked for: here it alone holds the record.
	soft(() => {
		const t = release({ committed: null, where: 'copy' });
		fs.rmSync(path.join(t.copy, RECORD));
		const r = go(t, { copy: t.copy });
		asksCloseout(r, t, 'a record committed in the release copy and deleted on disk, with no committed closeout,');
	});
	soft(() => {
		const t = release();
		fs.rmSync(path.join(t.dir, RECORD));
		assert.equal(go(t).ok, false, `a record deleted on disk is not a complete release, though its closeout is committed: ${t.lines.join('\n')}`);
	});
	// Control: a project with no record at all, on disk or committed, is not asked.
	soft(() => {
		const t = setup();
		t.facts.release = { tagName: 'v1.1.0', name: 'Methodology Kit v1.1.0', isDraft: false, body: written };
		t.deps.record = () => {};
		const r = releaseCheck({ ...t.opts, copy: t.copy }, t.deps);
		assert.equal(r.ok, true, `a project with no record passes: ${t.lines.join('\n')}`);
		assert.ok(!t.lines.some((l) => /closeout|build record/i.test(l)), `a project with no record is not asked: ${t.lines.join('\n')}`);
	});
	assert.deepEqual(faults, []);

	// The record's folder is the one read: here the release copy, whose HEAD leaves the tag (its own step says so).
	const inCopy = release({ where: 'copy' });
	go(inCopy, { copy: inCopy.copy });
	assert.ok(inCopy.lines.some((l) => l.endsWith(`PASS ${STEP}`)), `a closeout committed in the record's folder passes the step: ${inCopy.lines.join('\n')}`);
	const elsewhere = release({ where: 'copy', committed: null });
	put(elsewhere.project, REL, GOOD);
	sh(elsewhere.project, 'add', '-A');
	sh(elsewhere.project, 'commit', '-qm', 'docs: a closeout in another folder');
	put(elsewhere.copy, REL, GOOD);
	stepMissing(go(elsewhere, { copy: elsewhere.copy }), elsewhere, 'a closeout committed outside the record\'s folder');

	// A committed closeout that names the tag's tree buys the tag step nothing.
	const wrong = setup();
	fs.writeFileSync(path.join(wrong.work, 'VERSION'), '1.1.1\n');
	sh(wrong.work, 'commit', '-qam', 'later');
	sh(wrong.work, 'tag', '-f', 'v1.1.0');
	put(wrong.project, 'docs/builds/1.1.0.json', JSON.stringify({ version: '1.1.0', sweep: { commit: wrong.merged, tree: sh(wrong.work, 'rev-parse', 'v1.1.0^{tree}') } }));
	put(wrong.project, REL, JSON.stringify({ version: '1.1.0', findings: [], tickets: [], tree: sh(wrong.work, 'rev-parse', 'v1.1.0^{tree}') }));
	sh(wrong.project, 'add', '-A');
	sh(wrong.project, 'commit', '-qm', 'docs: the record');
	assert.match(all(releaseCheck(wrong.opts, wrong.deps)), /tag v1\.1\.0 .* merge commit's files/, 'the tag step still compares the tag with the merge');
});

// R2 P1 portable C7 (v2.4.2). A release of v2.4.2 or later is bound to a green release-tag-install.yml run on the tag's commit
// and logged as one HMAC-signed row. These tests pass once the Owner applies the project/.claude/release-check.mjs patch.
const C7_PATH = '.github/workflows/release-tag-install.yml';
function c7Rig() {
	const t = setup();
	sh(t.work, 'tag', 'v2.4.2');
	t.opts.tag = 'v2.4.2';
	const home = path.join(t.project, '.git');
	const keyFile = path.join(home, 'kit-guard', 'hmac.key');
	const key = crypto.randomBytes(32);
	fs.mkdirSync(path.dirname(keyFile), { recursive: true });
	fs.writeFileSync(keyFile, key, { mode: 0o600 });
	t.run = { id: 777, path: C7_PATH, head_sha: t.merged, status: 'completed', conclusion: 'success', event: 'push' };
	t.runs = [t.run];
	t.c7Calls = [];
	const base = t.deps.gh;
	const gh = (args) => {
		if (args[0] === 'api' && /^repos\/o\/r\/actions\/workflows\//.test(args[1])) {
			t.c7Calls.push(args[1]);
			return t.runs === null ? { status: 1, stdout: '' } : { status: 0, stdout: JSON.stringify({ workflow_runs: t.runs }) };
		}
		return base(args);
	};
	// gh is injected, so the real key under .git/kit-guard is never read or made (R1 P1-2); this temp key file is the seam.
	t.deps = { ...t.deps, gh, keyFile };
	t.logFile = path.join(home, 'kit-release-checks.jsonl');
	t.keyFile = keyFile;
	t.key = key;
	return t;
}

// why: guards rule:outward-acts - catches the portable C7 writer logging an unsigned, oversized or unbound row, or a row for a tag whose install run is not green
test('R2 P1 release-check for v2.4.2 writes one HMAC-signed row bound to the green release-tag-install.yml run', () => {
	const t = c7Rig();
	const r = releaseCheck(t.opts, t.deps);
	assert.equal(r.ok, true, t.lines.join('\n'));
	assert.equal(t.lines.filter((l) => /^\[\d\/6\] PASS/.test(l)).length, 6, `the tag-install step is the sixth: ${t.lines.join('\n')}`);
	assert.ok(t.lines.some((l) => /PASS tagged install verified by release-tag-install\.yml/.test(l)));
	assert.match(t.c7Calls[0], /workflows\/release-tag-install\.yml\/runs\?head_sha=[0-9a-f]{40}&event=push/, 'the run is asked for by workflow file and the tag commit'); // pin: 1
	const text = fs.readFileSync(t.logFile, 'utf8');
	const lines = text.split('\n').filter(Boolean);
	assert.equal(lines.length, 1);
	assert.ok(Buffer.byteLength(lines[0]) <= 400, 'the row is 400 bytes or fewer');
	assert.doesNotMatch(lines[0], /[^\x20-\x7e]/, 'the row is plain ASCII');
	const row = JSON.parse(lines[0]);
	assert.deepEqual(Object.keys(row), ['at', 'tag', 'sha', 'ciRunId', 'carvedOut', 'wouldBlock', 'full', 'hmac']);
	assert.equal(row.tag, 'v2.4.2');
	assert.equal(row.sha, t.merged);
	assert.equal(row.ciRunId, '777');
	assert.equal(row.carvedOut, null);
	assert.equal(row.wouldBlock, false);
	assert.equal(row.full, true);
	const body = { at: row.at, tag: row.tag, sha: row.sha, ciRunId: row.ciRunId, carvedOut: null, wouldBlock: false, full: true };
	assert.equal(row.hmac, crypto.createHmac('sha256', t.key).update(JSON.stringify(body)).digest('hex'), 'the HMAC is over the seven fields with the key of the guard folder');
});

// why: guards rule:outward-acts - catches a release counted complete on a failed, missing, other-workflow or other-commit tag-install run (unbound or failed run)
test('R2 P1 release-check for v2.4.2 names the tag-install step missing and logs nothing without a green run on the tag commit', () => {
	for (const [label, runs] of [
		['a failed run', (t) => [{ ...t.run, conclusion: 'failure' }]],
		['a run still going', (t) => [{ ...t.run, status: 'in_progress', conclusion: null }]],
		['another workflow', (t) => [{ ...t.run, path: '.github/workflows/ci.yml' }]],
		['another commit', (t) => [{ ...t.run, head_sha: 'b'.repeat(40) }]],
		['no run', () => []],
		['no answer', () => null],
	]) {
		const t = c7Rig();
		t.runs = runs(t);
		const r = releaseCheck(t.opts, t.deps);
		assert.equal(r.ok, false, `${label} passed: ${t.lines.join('\n')}`);
		assert.match(all(r), /release-tag-install\.yml/, label);
		assert.equal(fs.existsSync(t.logFile), false, `${label} logged a row`);
	}
	// A release before 2.4.2 asks nothing of the workflow and keeps the 12-key row.
	const old = setup();
	assert.equal(releaseCheck(old.opts, old.deps).ok, true, old.lines.join('\n'));
	assert.equal(old.calls.filter((a) => /actions\/workflows/.test(String(a[1]))).length, 0);
});

// why: guards rule:outward-acts - catches a signed row written without a plain 0600 key file with one name, or into a log that is a second name for another file
test('R2 P1 release-check for v2.4.2 fails closed: no key, a hard-linked key or a hard-linked log writes no row', () => {
	const none = c7Rig();
	fs.rmSync(none.keyFile);
	assert.equal(releaseCheck(none.opts, none.deps).ok, true, 'the checks themselves pass');
	assert.equal(fs.existsSync(none.logFile), false, 'no key, no row');
	const linkedKey = c7Rig();
	fs.linkSync(linkedKey.keyFile, path.join(path.dirname(linkedKey.keyFile), 'second-name'));
	releaseCheck(linkedKey.opts, linkedKey.deps);
	assert.equal(fs.existsSync(linkedKey.logFile), false, 'a key with two names is no key');
	const linkedLog = c7Rig();
	fs.writeFileSync(linkedLog.logFile, 'kept\n');
	fs.linkSync(linkedLog.logFile, path.join(path.dirname(linkedLog.logFile), 'other-name'));
	releaseCheck(linkedLog.opts, linkedLog.deps);
	assert.equal(fs.readFileSync(linkedLog.logFile, 'utf8'), 'kept\n', 'a log with two names is not appended to');
	const odd = c7Rig();
	fs.writeFileSync(odd.keyFile, 'short', { mode: 0o600 });
	releaseCheck(odd.opts, odd.deps);
	assert.equal(fs.existsSync(odd.logFile), false, 'a key under 32 bytes is no key');
});

// R1 P0-1 / P1-2: recordComplete is module-private; the key is made only in the C7 branch, once, and never replaced.
// Tests exercise bootstrap through releaseCheck with allowTempBootstrap (which is confined to os.tmpdir()).
function bootRig() {
	const t = c7Rig();
	fs.rmSync(t.keyFile, { force: true });
	fs.rmSync(path.dirname(t.keyFile), { recursive: true, force: true });
	const gitDir = path.join(t.project, '.git');
	const key = path.join(gitDir, 'kit-guard', 'hmac.key');
	const log = path.join(gitDir, 'kit-release-checks.jsonl');
	const deps = { ...t.deps, keyFile: undefined, allowTempBootstrap: true };
	return { ...t, git: gitDir, key, log, deps };
}
const quiet = (fn) => { const w = process.stderr.write; process.stderr.write = () => true; try { return fn(); } finally { process.stderr.write = w; } };

// why: guards rule:outward-acts - catches a first v2.4.2 release never getting a key, a key made with loose mode or wrong size, or an existing key being rewritten
test('R1 P0-1 the first v2.4.2 record makes a 32 byte key and one signed row, and a later record never rewrites the key', () => {
	const b = bootRig();
	assert.equal(releaseCheck(b.opts, b.deps).ok, true, b.lines.join('\n'));
	assert.equal(fs.existsSync(b.key), true, 'v2.4.2 release-check must create hmac.key');
	const key = fs.readFileSync(b.key);
	assert.equal(key.length, 32);
	if (process.platform !== 'win32') assert.equal(fs.statSync(b.key).mode & 0o777, 0o600);
	const first = fs.readFileSync(b.log, 'utf8').split('\n').filter(Boolean);
	assert.equal(first.length, 1);
	const row = JSON.parse(first[0]);
	const body = { at: row.at, tag: row.tag, sha: row.sha, ciRunId: row.ciRunId, carvedOut: null, wouldBlock: false, full: true };
	assert.equal(row.hmac, crypto.createHmac('sha256', key).update(JSON.stringify(body)).digest('hex'));
	const ino = fs.statSync(b.key).ino;
	assert.equal(releaseCheck(b.opts, b.deps).ok, true);
	assert.deepEqual(fs.readFileSync(b.key), key, 'the key is never rewritten');
	assert.equal(fs.statSync(b.key).ino, ino);
	assert.equal(fs.readFileSync(b.log, 'utf8').split('\n').filter(Boolean).length, 2);
	// A release before 2.4.2 uses no key and makes none.
	const old = setup();
	old.opts.tag = 'v2.4.1';
	sh(old.work, 'tag', 'v2.4.1');
	assert.equal(releaseCheck(old.opts, { ...old.deps, allowTempBootstrap: true }).ok, true);
	assert.equal(fs.existsSync(path.join(old.project, '.git', 'kit-guard', 'hmac.key')), false);
});

// why: guards rule:outward-acts - catches a deleted key being silently replaced beside signed rows, so history could be re-signed
test('R1 P0-1 a missing key beside a signed row fails closed: no key is made and no row is added', () => {
	const b = bootRig();
	const signed = `${JSON.stringify({ at: 'x', tag: 'v2.4.2', sha: 'a'.repeat(40), ciRunId: '1', carvedOut: null, wouldBlock: false, full: true, hmac: '0'.repeat(64) })}\n`;
	fs.writeFileSync(b.log, signed);
	quiet(() => releaseCheck(b.opts, b.deps));
	assert.equal(fs.existsSync(b.key), false, 'no new key');
	assert.equal(fs.readFileSync(b.log, 'utf8'), signed, 'no row added');
});

// why: guards rule:outward-acts - catches key bootstrap or signing through a symlinked kit-guard folder, a symlinked log, a key over 4096 bytes, or a key beside an injected gh
test('R1 P2-3 a symlinked key folder or log, an oversized key, or an injected gh with no key seam writes no row', () => {
	const tryLink = (target, at) => { try { fs.symlinkSync(target, at, 'junction'); return true; } catch { return false; } };
	const b = bootRig();
	const elsewhere = kitTemp.makeTemp('rc-c7-elsewhere-');
	if (tryLink(elsewhere, path.join(b.git, 'kit-guard'))) {
		quiet(() => releaseCheck(b.opts, b.deps));
		assert.equal(fs.existsSync(path.join(elsewhere, 'hmac.key')), false, 'no key made through the link');
		assert.equal(fs.existsSync(b.log), false);
	}
	const l = bootRig();
	const target = path.join(elsewhere, 'target.jsonl');
	fs.writeFileSync(target, '');
	if (tryLink(target, l.log) || (() => { try { fs.symlinkSync(target, l.log); return true; } catch { return false; } })()) {
		quiet(() => releaseCheck(l.opts, l.deps));
		assert.equal(fs.readFileSync(target, 'utf8'), '', 'nothing written through a linked log');
		assert.equal(fs.existsSync(l.key), false, 'no key beside a linked log');
	}
	const big = c7Rig();
	fs.writeFileSync(big.keyFile, crypto.randomBytes(5000), { mode: 0o600 });
	releaseCheckMod.releaseCheck(big.opts, big.deps);
	assert.equal(fs.existsSync(big.logFile), false, 'a key over 4096 bytes is no key');
	const open = c7Rig();
	releaseCheckMod.releaseCheck(open.opts, { ...open.deps, keyFile: undefined });
	assert.equal(fs.existsSync(open.logFile), false, 'with gh injected and no key seam, the key under .git is never used');
	assert.deepEqual(fs.readFileSync(open.keyFile), open.key, 'and it is not touched');
});

// why: guards rule:outward-acts - catches the signing helpers or recordComplete being importable, so a caller could sign a row with the real key
// planted: {"file":"project/.claude/release-check.mjs","was":"function recordComplete(","to":"export function recordComplete("}
test('R1 P1-2 release-check.mjs does not export the C7 signing helpers or recordComplete', () => {
	for (const n of ['c7Key', 'c7Sign', 'c7Line', 'recordComplete']) assert.equal(n in releaseCheckMod, false, `${n} is exported`);
});

// why: guards rule:outward-acts - catches the tagged install workflow drifting from the C7 contract: wrong trigger, a carved-out or unverified install, --unreleased, a latch or env bypass, or no 90 second hold
test('R2 P1 release-tag-install.yml runs on release tags, verifies carvedOut null and wouldBlock false in a scratch Claude folder, and never passes --unreleased', () => {
	const file = new URL('../.github/workflows/release-tag-install.yml', import.meta.url);
	assert.equal(fs.existsSync(file), true, '.github/workflows/release-tag-install.yml must exist');
	const text = fs.readFileSync(file, 'utf8');
	assert.doesNotMatch(text, /[^\x00-\x7f]/, 'plain ASCII');
	const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
	assert.match(code, /on:\s*\n\s*push:\s*\n\s*tags:\s*\n\s*- 'v\*'/, 'it runs on release tags only');
	assert.doesNotMatch(code, /pull_request|workflow_dispatch|schedule:/, 'no other trigger');
	assert.match(code, /CLAUDE_CONFIG_DIR="\$HOME\/\.claude-c7-verify"/);
	assert.match(code, /carvedOut !== null \|\| r\.wouldBlock !== false/, 'the job fails unless carvedOut is null and wouldBlock is false');
	assert.match(code, /checkReleaseCopy\(/);
	assert.match(code, /node scripts\/kit\.mjs install user/);
	assert.doesNotMatch(code, /--unreleased/, '0 --unreleased');
	assert.doesNotMatch(code, /--from-source|KIT_G7_MODE|rollbackLatch|continue-on-error/, 'no bypass, latch or soft failure');
	assert.match(code, /-lt 90/, 'held to 90 seconds from day one');
	assert.match(code, /permissions:\s*\n\s*contents: read/, 'a read-only token');
});

// why: catches K523 release-check writes 12-key kit-release-checks.jsonl row with full true for non-kit repo (K523 U3-S1)
test('K523 release-check writes 12-key kit-release-checks.jsonl row with full true for non-kit repo', () => {
	const KEYS = ['at', 'tag', 'version', 'repo', 'steps', 'copy', 'installed', 'result', 'record', 'plugin', 'pluginSha', 'full'];
	const t = setup();
	const logFile = path.join(t.project, '.git', 'kit-release-checks.jsonl');
	const rows = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	// The installed project is the checked project itself, so the log lands in the one .git folder read below.
	fs.mkdirSync(path.join(t.project, '.kit'));
	fs.writeFileSync(path.join(t.project, '.kit', 'kit-version.json'), JSON.stringify({ version: '1.1.0' }));
	const withCopy = releaseCheck({ ...t.opts, copy: t.copy, installed: t.project }, t.deps);
	assert.equal(withCopy.ok, true, t.lines.join('\n'));
	// G3-1: the step lines and the RELEASE COMPLETE line stay byte for byte as they were.
	assert.equal(t.lines.filter((l) => /^\[\d\/7\] PASS /.test(l)).length, 7, t.lines.join('\n'));
	assert.equal(t.lines.at(-1), 'RELEASE COMPLETE: every step of v1.1.0 is done.');
	const first = rows().at(-1);
	assert.deepEqual(Object.keys(first).sort(), [...KEYS].sort(), `the row holds exactly the 12 keys: ${JSON.stringify(first)}`);
	assert.equal(typeof first.at, 'string');
	assert.equal(first.tag, 'v1.1.0');
	assert.equal(first.version, '1.1.0');
	assert.equal(first.repo, 'o/r');
	assert.equal(first.steps, 7);
	assert.equal(Boolean(first.copy), true, 'the copy step ran');
	assert.equal(Boolean(first.installed), true, 'the installed step ran');
	for (const k of ['result', 'record', 'plugin', 'pluginSha']) assert.equal(Boolean(first[k]), false, `${k} did not run`);
	assert.equal(first.full, true, 'a repo that is not the kit needs no optional step for full');
	// A check of a non-kit repo with only its five required steps, and one whose name only starts like the kit's, are full too.
	const bare = releaseCheck(t.opts, t.deps);
	assert.equal(bare.ok, true, t.lines.join('\n'));
	const second = rows().at(-1);
	assert.equal(second.steps, 5);
	assert.equal(second.full, true, 'five steps of a non-kit repo are full');
	const fork = releaseCheck({ ...t.opts, repo: 'GoudyMT/working-methodology-fork' }, { ...t.deps, gh: (args) => t.deps.gh(args.map((a) => String(a).replace(/^repos\/[^/]+\/[^/]+\/commits\//, 'repos/o/r/commits/'))) });
	assert.equal(fork.ok, true, t.lines.join('\n'));
	assert.equal(rows().at(-1).full, true, 'a name that only begins like the kit repo is not the kit repo');
	assert.equal(rows().length, 3);
});

// why: catches K523 release-check writes full true for GoudyMT/working-methodology only when all 12 steps run (K523 U3-S2)
test('K523 release-check writes full true for GoudyMT/working-methodology only when all 12 steps run', () => {
	const KEYS = ['at', 'tag', 'version', 'repo', 'steps', 'copy', 'installed', 'result', 'record', 'plugin', 'pluginSha', 'full'];
	const GOOD = 'a'.repeat(40);
	const t = setup();
	const gh = (args) => (String(args[1]).startsWith('repos/GoudyMT/kit-plugin/')
		? { status: 0, stdout: JSON.stringify({ sha: GOOD, commit: { tree: { sha: 'c'.repeat(40) } } }) }
		: t.deps.gh(args.map((a) => String(a).replace(/^repos\/(?!GoudyMT\/kit-plugin\/)[^/]+\/[^/]+\/commits\//, 'repos/o/r/commits/'))));
	const notes = 'Methodology kit 1.1.0 adds one thing.';
	t.facts.release = { tagName: 'v1.1.0', name: 'Methodology Kit v1.1.0', isDraft: false, body: notes };
	fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(t.project, 'docs', 'builds', '1.1.0.json'), '{"version":"1.1.0"}\n');
	const result = path.join(kitTemp.makeTemp('rc-result-'), 'RESULT.md');
	fs.writeFileSync(result, '# Verify\n- **Re-run:** rows: recorded 3, re-run 3\n');
	const plugin = kitTemp.makeTemp('rc-plugin-full-');
	fs.writeFileSync(path.join(plugin, 'kit-build.json'), JSON.stringify({ name: 'kit', version: '1.1.0', tag: 'v1.1.0', commit: t.merged }));
	fs.writeFileSync(path.join(plugin, 'guard-manifest.json'), JSON.stringify({ files: { 'launch.cjs': 'aa' } }));
	const buildPlugin = (copy, out) => { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'guard-manifest.json'), JSON.stringify({ files: { 'launch.cjs': 'aa' } })); return { status: 0 }; };
	const deps = { ...t.deps, gh, buildPlugin, notes: () => notes };
	const logFile = path.join(t.project, '.git', 'kit-release-checks.jsonl');
	fs.mkdirSync(path.join(t.project, '.kit'));
	fs.writeFileSync(path.join(t.project, '.kit', 'kit-version.json'), JSON.stringify({ version: '1.1.0' }));
	const r = releaseCheck({ ...t.opts, repo: 'GoudyMT/working-methodology', copy: t.copy, installed: t.project, result, plugin, sha: GOOD }, deps);
	assert.equal(r.ok, true, t.lines.join('\n'));
	assert.equal(t.lines.filter((l) => /^\[\d+\/12\] PASS /.test(l)).length, 12, `all 12 steps ran: ${t.lines.join('\n')}`);
	assert.equal(t.lines.at(-1), 'RELEASE COMPLETE: every step of v1.1.0 is done.');
	const row = JSON.parse(fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).at(-1));
	assert.deepEqual(Object.keys(row).sort(), [...KEYS].sort(), `the row holds exactly the 12 keys: ${JSON.stringify(row)}`);
	assert.equal(row.repo, 'GoudyMT/working-methodology');
	assert.equal(row.steps, 12);
	for (const k of ['copy', 'installed', 'result', 'record', 'plugin', 'pluginSha']) assert.equal(Boolean(row[k]), true, `${k} ran`);
	assert.equal(row.full, true, 'the kit repo with all 12 steps is full');
});

// why: catches K523 release-check writes full false for GoudyMT/working-methodology and lowercase goudymt/working-methodology when optional step omitted (K523 U3-S2)
test('K523 release-check writes full false for GoudyMT/working-methodology and lowercase goudymt/working-methodology when optional step omitted', () => {
	const GOOD = 'a'.repeat(40);
	const t = setup();
	const gh = (args) => (String(args[1]).startsWith('repos/GoudyMT/kit-plugin/')
		? { status: 0, stdout: JSON.stringify({ sha: GOOD, commit: { tree: { sha: 'c'.repeat(40) } } }) }
		: t.deps.gh(args.map((a) => String(a).replace(/^repos\/(?!GoudyMT\/kit-plugin\/)[^/]+\/[^/]+\/commits\//, 'repos/o/r/commits/'))));
	const notes = 'Methodology kit 1.1.0 adds one thing.';
	t.facts.release = { tagName: 'v1.1.0', name: 'Methodology Kit v1.1.0', isDraft: false, body: notes };
	fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(t.project, 'docs', 'builds', '1.1.0.json'), '{"version":"1.1.0"}\n');
	const result = path.join(kitTemp.makeTemp('rc-result-'), 'RESULT.md');
	fs.writeFileSync(result, '# Verify\n- **Re-run:** rows: recorded 3, re-run 3\n');
	const plugin = kitTemp.makeTemp('rc-plugin-part-');
	fs.writeFileSync(path.join(plugin, 'kit-build.json'), JSON.stringify({ name: 'kit', version: '1.1.0', tag: 'v1.1.0', commit: t.merged }));
	fs.writeFileSync(path.join(plugin, 'guard-manifest.json'), JSON.stringify({ files: { 'launch.cjs': 'aa' } }));
	const buildPlugin = (copy, out) => { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'guard-manifest.json'), JSON.stringify({ files: { 'launch.cjs': 'aa' } })); return { status: 0 }; };
	const deps = { ...t.deps, gh, buildPlugin, notes: () => notes };
	const logFile = path.join(t.project, '.git', 'kit-release-checks.jsonl');
	const rows = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	fs.mkdirSync(path.join(t.project, '.kit'));
	fs.writeFileSync(path.join(t.project, '.kit', 'kit-version.json'), JSON.stringify({ version: '1.1.0' }));
	const every = { copy: t.copy, installed: t.project, result, plugin, sha: GOOD };
	let runs = 0;
	for (const slug of ['GoudyMT/working-methodology', 'goudymt/working-methodology']) {
		for (const omitted of ['sha', 'result', 'installed', 'copy', 'plugin']) {
			const opts = { ...every };
			delete opts[omitted];
			const start = t.lines.length;
			const r = releaseCheck({ ...t.opts, repo: slug, ...opts }, deps);
			const runLines = t.lines.slice(start);
			runs++;
			assert.equal(r.ok, false, `${slug} without ${omitted}: ${runLines.join('\n')}`);
			assert.equal(r.full, false, `${slug} without ${omitted} returns full false`);
			assert.ok(!runLines.some((l) => /RELEASE COMPLETE/.test(l)), `${slug} without ${omitted} prints no RELEASE COMPLETE: ${runLines.join('\n')}`);
			assert.match(runLines.at(-1) || '', /^PARTIAL RELEASE CHECK \(\d+\/12 steps\):/, `${slug} without ${omitted} prints PARTIAL RELEASE CHECK: ${runLines.join('\n')}`);
			assert.equal(rows().length, runs, `${slug} without ${omitted} logged one row`);
			const row = rows().at(-1);
			assert.equal(row.full, false, `${slug} without ${omitted} is not full: ${JSON.stringify(row)}`);
			assert.equal(String(row.repo).toLowerCase(), 'goudymt/working-methodology', `${slug} without ${omitted} names its repo: ${JSON.stringify(row)}`);
		}
	}
	// Control: the same kit repo with nothing left out is full.
	const wholeStart = t.lines.length;
	const whole = releaseCheck({ ...t.opts, repo: 'goudymt/working-methodology', ...every }, deps);
	const wholeLines = t.lines.slice(wholeStart);
	assert.equal(whole.ok, true, wholeLines.join('\n'));
	assert.equal(whole.full, true, '12-step kit run returns full true');
	assert.equal(wholeLines.at(-1), 'RELEASE COMPLETE: every step of v1.1.0 is done.');
	assert.equal(rows().at(-1).full, true, 'every step run is full, whatever the case of the slug');
});

// why: catches repeat: K523 release-check run twice on partial kit inputs logs identical 12-key row with full false (K523 U3-S2)
test('repeat: K523 release-check run twice on partial kit inputs logs identical 12-key row with full false', () => {
	const KEYS = ['at', 'tag', 'version', 'repo', 'steps', 'copy', 'installed', 'result', 'record', 'plugin', 'pluginSha', 'full'];
	const t = setup();
	const gh = (args) => t.deps.gh(args.map((a) => String(a).replace(/^repos\/[^/]+\/[^/]+\/commits\//, 'repos/o/r/commits/')));
	const logFile = path.join(t.project, '.git', 'kit-release-checks.jsonl');
	fs.mkdirSync(path.join(t.project, '.kit'));
	fs.writeFileSync(path.join(t.project, '.kit', 'kit-version.json'), JSON.stringify({ version: '1.1.0' }));
	const opts = { ...t.opts, repo: 'GoudyMT/working-methodology', copy: t.copy, installed: t.project };
	const one = releaseCheck(opts, { ...t.deps, gh });
	const two = releaseCheck(opts, { ...t.deps, gh });
	assert.equal(one.ok, false, t.lines.join('\n'));
	assert.equal(two.ok, false, t.lines.join('\n'));
	assert.equal(one.full, false, t.lines.join('\n'));
	assert.equal(two.full, false, t.lines.join('\n'));
	assert.ok(!t.lines.some((l) => /RELEASE COMPLETE/.test(l)), t.lines.join('\n'));
	assert.equal(t.lines.filter((l) => /^PARTIAL RELEASE CHECK \(7\/12 steps\):/.test(l)).length, 2, t.lines.join('\n'));
	const rows = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	assert.equal(rows.length, 2, 'each complete run logs one row');
	// The stamp is the one volatile key: the rest of both rows is the same.
	const { at: atOne, ...restOne } = rows[0];
	const { at: atTwo, ...restTwo } = rows[1];
	assert.equal(typeof atOne, 'string');
	assert.equal(typeof atTwo, 'string');
	assert.deepEqual(Object.keys(rows[0]).sort(), [...KEYS].sort(), `the first row holds the 12 keys: ${JSON.stringify(rows[0])}`);
	assert.deepEqual(Object.keys(rows[1]).sort(), [...KEYS].sort(), `the second row holds the 12 keys: ${JSON.stringify(rows[1])}`);
	assert.deepEqual(restTwo, restOne, 'a repeat run logs the same row');
	assert.equal(restOne.full, false, 'the kit repo with only the copy and installed steps is not full');
	assert.equal(restOne.steps, 7);
});

// why: catches a release called done with no committed workbench result or a main tree never proven green
test('U3a K260 K523 K534 release-check requires --workbench full 5-step args and matching main CI tree -> U3a-S4', () => {
	assert.equal(argsOf(['v1.1.0', '--pr', '5', '--workbench', 'wb']).workbench, 'wb', '--workbench is a known flag');
	const t = setup();
	const wb = kitTemp.makeTemp('rc-wb-');
	sh(wb, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(wb, 'README.md'), 'workbench\n');
	sh(wb, 'add', '.');
	sh(wb, 'commit', '-qm', 'base');
	const logFile = path.join(t.project, '.git', 'kit-release-checks.jsonl');
	const run = () => releaseCheck({ ...t.opts, workbench: wb }, t.deps);
	assert.equal(run().ok, false, 'a workbench with no step 6 result');
	fs.mkdirSync(path.join(wb, 'results', 'v1.1.0-step6'), { recursive: true });
	fs.writeFileSync(path.join(wb, 'results', 'v1.1.0-step6', 'RESULT.md'), '# step 6\n');
	assert.equal(run().ok, false, 'an uncommitted result is not proof');
	assert.equal(fs.existsSync(logFile), false, 'nothing is logged while the result is missing');
	sh(wb, 'add', '.');
	sh(wb, 'commit', '-qm', 'result');
	assert.equal(run().ok, true, t.lines.join('\n'));
	assert.ok(fs.existsSync(logFile), 'the complete check is logged in the project git folder');
	assert.match(fs.readFileSync(path.resolve('project/.claude/release-check.mjs'), 'utf8'), /commonDirFs\(dir, dir\)/); // pin: 1
	// K534: the merge commit's own run flaked; a later green push run on main counts only when its tree is the tag's tree.
	const followUp = (change) => {
		const f = setup();
		if (change) {
			fs.writeFileSync(path.join(f.work, 'VERSION'), '1.1.1\n');
			sh(f.work, 'add', '.');
		}
		sh(f.work, 'commit', '--allow-empty', '-qm', 'chore: again');
		const next = sh(f.work, 'rev-parse', 'HEAD');
		const flaked = [{ name: 'CI', status: 'completed', conclusion: 'failure', headBranch: 'main', event: 'push', headSha: f.merged }];
		const green = [{ name: 'CI', status: 'completed', conclusion: 'success', headBranch: 'main', event: 'push', headSha: next }];
		const gh = (args) => {
			if (args[0] !== 'run') return f.deps.gh(args);
			const own = args.includes('--commit') && args[args.indexOf('--commit') + 1] === f.merged;
			return { status: 0, stdout: JSON.stringify(own ? flaked : [...green, ...flaked]) };
		};
		return { r: releaseCheck(f.opts, { ...f.deps, gh }), lines: f.lines.join('\n') };
	};
	const other = followUp(true);
	assert.equal(other.r.ok, false, `a green run on other files proves nothing: ${other.lines}`);
	const same = followUp(false);
	assert.equal(same.r.ok, true, `a green push run on main with the tag's tree passes step 2: ${same.lines}`);
});

// why: catches a gate that skips a missing input in silence instead of failing and logging it
// planted: {"file":"scripts/pre-grade-check.mjs","was":"pre-grade fault: ","to":"pre-grade note: "}
test('U3a fail-closed: release-check missing --workbench or pre-grade-check missing #anchor fails closed and is logged -> U3a-S4', async () => {
	const empty = kitTemp.makeTemp('rc-nopath-');
	const proj = kitTemp.makeTemp('rc-cli-');
	sh(proj, 'init', '-q', '-b', 'main');
	const env = { ...process.env, GH_CONFIG_DIR: empty, GH_TOKEN: '', GITHUB_TOKEN: '' };
	for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k];
	env.PATH = empty;
	const cli = spawnSync(process.execPath, [path.resolve('project/.claude/release-check.mjs'), 'v1.1.0', '--pr', '5', '--repo', 'GoudyMT/working-methodology'], { cwd: proj, env, encoding: 'utf8', timeout: 60000 });
	assert.notEqual(cli.status, 0, cli.stdout);
	assert.match(`${cli.stdout}${cli.stderr}`, /--workbench/, 'the kit run names the missing --workbench');
	const root = kitTemp.makeTemp('rc-grade-');
	const put = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), text);
	};
	put('kit.config.json', JSON.stringify({ caps: { module: 14000, skill: 14000 } }));
	put('docs/migrations/2.0.0-retired.json', JSON.stringify({ surviving: ['code-standards'], retired: [{ id: 'sweep-tiers', action: 'fold', decisionRef: 'D-1', approvalStatus: 'approved', preservedIn: 'rules/code.md#gone' }] }));
	put('rules/code.md', '## Code Standards {#code-standards}\n\nText.\n');
	put('user/skills/pr-body/SKILL.md', 'A skill.\n');
	sh(root, 'init', '-q', '-b', 'main');
	sh(root, 'add', '.');
	sh(root, 'commit', '-qm', 'base');
	const { preGradeCheck } = await import('../scripts/pre-grade-check.mjs');
	const logPath = path.join(kitTemp.makeTemp('rc-gradelog-'), 'pre-grade.log');
	await preGradeCheck(root, { baseRef: 'HEAD', logPath });
	const logged = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
	assert.match(logged, /pre-grade fault: retired anchor missing: rules\/code\.md#gone/); // pin: 1 (pre-grade fault line)
});

// why: catches release-check rejecting committed undotted workbench step 6 folders or passing uncommitted ones
test('release-check accepts committed undotted and dotted workbench step 6 folders and fails closed when uncommitted', () => {
	const makeWb = () => {
		const wb = kitTemp.makeTemp('rc-wb-flat-');
		sh(wb, 'init', '-q', '-b', 'main');
		fs.writeFileSync(path.join(wb, 'README.md'), 'workbench\n');
		sh(wb, 'add', '.');
		sh(wb, 'commit', '-qm', 'base');
		return wb;
	};
	// (a) and (b): uncommitted undotted fails closed, committed undotted passes.
	const tFlat = setup();
	const wbFlat = makeWb();
	const logFlat = path.join(tFlat.project, '.git', 'kit-release-checks.jsonl');
	const runFlat = () => releaseCheck({ ...tFlat.opts, workbench: wbFlat }, tFlat.deps);
	fs.mkdirSync(path.join(wbFlat, 'results', 'v110-step6'), { recursive: true });
	fs.writeFileSync(path.join(wbFlat, 'results', 'v110-step6', 'RESULT.md'), '# v1.1.0 verify\n');
	const uncommitted = runFlat();
	assert.equal(uncommitted.ok, false, 'an uncommitted undotted result fails closed');
	assert.equal(fs.existsSync(logFlat), false, 'nothing is logged while undotted result is uncommitted');
	const uncommittedOut = tFlat.lines.join('\n');
	assert.match(uncommittedOut, /results\/v110-step6\/RESULT\.md/, 'failure names undotted path');
	assert.match(uncommittedOut, /results\/v1\.1\.0-step6\/RESULT\.md/, 'failure names dotted path');
	sh(wbFlat, 'add', '.');
	sh(wbFlat, 'commit', '-qm', 'undotted result');
	assert.equal(runFlat().ok, true, tFlat.lines.join('\n'));
	assert.ok(fs.existsSync(logFlat), 'committed undotted result logs complete check');
	// (b2): a committed 0-byte file and a committed directory at the result path both fail closed.
	const tBad = setup();
	const wbBad = makeWb();
	fs.mkdirSync(path.join(wbBad, 'results', 'v110-step6'), { recursive: true });
	fs.writeFileSync(path.join(wbBad, 'results', 'v110-step6', 'RESULT.md'), '');
	sh(wbBad, 'add', '.');
	sh(wbBad, 'commit', '-qm', 'empty result');
	assert.equal(releaseCheck({ ...tBad.opts, workbench: wbBad }, tBad.deps).ok, false, 'a committed 0-byte RESULT.md fails closed');
	const tDir = setup();
	const wbDir = makeWb();
	fs.mkdirSync(path.join(wbDir, 'results', 'v110-step6', 'RESULT.md'), { recursive: true });
	fs.writeFileSync(path.join(wbDir, 'results', 'v110-step6', 'RESULT.md', 'keep'), 'x\n');
	sh(wbDir, 'add', '.');
	sh(wbDir, 'commit', '-qm', 'directory result');
	assert.equal(releaseCheck({ ...tDir.opts, workbench: wbDir }, tDir.deps).ok, false, 'a committed directory at RESULT.md fails closed');
	// (b3): v1.10.0 and v11.0.0 flatten to the same folder; the body must name the exact tag.
	const tCol = setup();
	const wbCol = makeWb();
	fs.mkdirSync(path.join(wbCol, 'results', 'v1100-step6'), { recursive: true });
	fs.writeFileSync(path.join(wbCol, 'results', 'v1100-step6', 'RESULT.md'), '# v11.0.0 verify\n');
	sh(wbCol, 'add', '.');
	sh(wbCol, 'commit', '-qm', 'collision result');
	assert.equal(releaseCheck({ ...tCol.opts, tag: 'v1.10.0', workbench: wbCol }, tCol.deps).ok, false, 'a v11.0.0 result does not satisfy v1.10.0');
	// (c): committed dotted still passes.
	const tDot = setup();
	const wbDot = makeWb();
	fs.mkdirSync(path.join(wbDot, 'results', 'v1.1.0-step6'), { recursive: true });
	fs.writeFileSync(path.join(wbDot, 'results', 'v1.1.0-step6', 'RESULT.md'), '# step 6\n');
	sh(wbDot, 'add', '.');
	sh(wbDot, 'commit', '-qm', 'dotted result');
	assert.equal(releaseCheck({ ...tDot.opts, workbench: wbDot }, tDot.deps).ok, true, tDot.lines.join('\n'));
	// (d): missing --workbench CLI output names the undotted canonical path.
	const proj = kitTemp.makeTemp('rc-cli-flat-');
	sh(proj, 'init', '-q', '-b', 'main');
	const cli = spawnSync(process.execPath, [path.resolve('project/.claude/release-check.mjs'), 'v1.1.0', '--pr', '5', '--repo', 'GoudyMT/working-methodology'], { cwd: proj, encoding: 'utf8', timeout: 60000 });
	assert.notEqual(cli.status, 0, cli.stdout);
	assert.match(`${cli.stdout}${cli.stderr}`, /results\/v110-step6\/RESULT\.md/, 'missing --workbench names undotted path');
	assert.match(`${cli.stdout}${cli.stderr}`, /results\/v1\.1\.0-step6\/RESULT\.md/, 'missing --workbench names dotted path');
});

// why: catches H2 (Bedrock cutover, phase 0): a release check under the renamed slug never fails open to "full" on fewer steps
test('H2 release-check holds GoudyMT/bedrock to the same 12 steps as the old slug, in any case, and a lookalike repo stays plain', () => {
	const GOOD = 'a'.repeat(40);
	const t = setup();
	const gh = (args) => (String(args[1]).startsWith('repos/GoudyMT/kit-plugin/')
		? { status: 0, stdout: JSON.stringify({ sha: GOOD, commit: { tree: { sha: 'c'.repeat(40) } } }) }
		: t.deps.gh(args.map((a) => String(a).replace(/^repos\/(?!GoudyMT\/kit-plugin\/)[^/]+\/[^/]+\/commits\//, 'repos/o/r/commits/'))));
	const notes = 'Methodology kit 1.1.0 adds one thing.';
	t.facts.release = { tagName: 'v1.1.0', name: 'Methodology Kit v1.1.0', isDraft: false, body: notes };
	fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(t.project, 'docs', 'builds', '1.1.0.json'), '{"version":"1.1.0"}\n');
	const result = path.join(kitTemp.makeTemp('rc-result-'), 'RESULT.md');
	fs.writeFileSync(result, '# Verify\n- **Re-run:** rows: recorded 3, re-run 3\n');
	const plugin = kitTemp.makeTemp('rc-plugin-h2-');
	fs.writeFileSync(path.join(plugin, 'kit-build.json'), JSON.stringify({ name: 'kit', version: '1.1.0', tag: 'v1.1.0', commit: t.merged }));
	fs.writeFileSync(path.join(plugin, 'guard-manifest.json'), JSON.stringify({ files: { 'launch.cjs': 'aa' } }));
	const buildPlugin = (copy, out) => { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'guard-manifest.json'), JSON.stringify({ files: { 'launch.cjs': 'aa' } })); return { status: 0 }; };
	const deps = { ...t.deps, gh, buildPlugin, notes: () => notes };
	fs.mkdirSync(path.join(t.project, '.kit'));
	fs.writeFileSync(path.join(t.project, '.kit', 'kit-version.json'), JSON.stringify({ version: '1.1.0' }));
	const every = { copy: t.copy, installed: t.project, result, plugin, sha: GOOD };
	for (const slug of ['GoudyMT/bedrock', 'goudymt/bedrock', 'GOUDYMT/BEDROCK']) {
		for (const omitted of ['sha', 'result', 'plugin']) {
			const opts = { ...every };
			delete opts[omitted];
			const start = t.lines.length;
			const r = releaseCheck({ ...t.opts, repo: slug, ...opts }, deps);
			const run = t.lines.slice(start);
			assert.equal(r.full, false, `${slug} without ${omitted} is not full: ${run.join('\n')}`);
			assert.equal(r.ok, false, `${slug} without ${omitted}`);
			assert.match(run.at(-1) || '', /^PARTIAL RELEASE CHECK \(\d+\/12 steps\):/, `${slug} without ${omitted}`);
		}
		const start = t.lines.length;
		const whole = releaseCheck({ ...t.opts, repo: slug, ...every }, deps);
		assert.equal(whole.ok, true, t.lines.slice(start).join('\n'));
		assert.equal(whole.full, true);
		assert.equal(t.lines.at(-1), 'RELEASE COMPLETE: every step of v1.1.0 is done.');
	}
	// A repo that only starts with the kit name is a plain project: its short check is full.
	const fork = releaseCheck({ ...t.opts, repo: 'GoudyMT/bedrock-fork' }, deps);
	assert.equal(fork.full, true, 'a lookalike slug is no kit repo');
	// The command line asks a kit repo for its workbench under the new slug too.
	const proj = kitTemp.makeTemp('rc-cli-h2-');
	sh(proj, 'init', '-q', '-b', 'main');
	const cli = spawnSync(process.execPath, [path.resolve('project/.claude/release-check.mjs'), 'v1.1.0', '--pr', '5', '--repo', 'GoudyMT/bedrock'], { cwd: proj, encoding: 'utf8', timeout: 60000 });
	assert.notEqual(cli.status, 0, cli.stdout);
	assert.match(`${cli.stdout}${cli.stderr}`, /MISSING --workbench/, 'the new slug is asked for its workbench');
});

// why: catches H5 (Bedrock cutover, phase 0): the live release title and notes heading are checked against either brand, never a mix
test('H5 release-check accepts the title Methodology Kit v<ver> or Bedrock v<ver>, with the same brand as the notes heading, and no other', () => {
	for (const writer of ['Methodology Kit', 'Bedrock']) {
		const written = `# ${writer} v1.1.0\n\nOne thing.\n`;
		const heading = (brand, rest = 'One thing.') => `# ${brand} v1.1.0\n\n${rest}\n`;
		for (const [name, body, want] of [
			['Methodology Kit v1.1.0', heading('Methodology Kit'), null],
			['Bedrock v1.1.0', heading('Bedrock'), null],
			['Bedrock v1.1.0', heading('Bedrock').replace(/\n/g, '\r\n'), null],
			['Bedrock v1.1.0', heading('Methodology Kit'), /heading/],
			['Methodology Kit v1.1.0', heading('Bedrock'), /heading/],
			['Bedrock v1.1.0', heading('Bedrock', 'Another thing.'), /notes are not the ones the build record writes/],
			['Bedrock v1.1.1', `# Bedrock v1.1.1\n\nOne thing.\n`, /title is "Bedrock v1\.1\.1"/],
			['bedrock v1.1.0', heading('bedrock'), /title is "bedrock v1\.1\.0"/],
			['Bedrock  v1.1.0', heading('Bedrock'), /title is/],
			['Bedrock v1.1.0 beta', heading('Bedrock'), /title is/],
			['v1.1.0', heading('Bedrock'), /title is "v1\.1\.0", not "Methodology Kit v1\.1\.0" or "Bedrock v1\.1\.0"/],
		]) {
			const t = setup();
			fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
			fs.writeFileSync(path.join(t.project, 'docs', 'builds', '1.1.0.json'), '{}');
			t.facts.release = { tagName: 'v1.1.0', name, isDraft: false, body };
			t.deps.notes = () => written;
			const r = releaseCheck(t.opts, t.deps);
			const label = `writer ${writer}, title "${name}"`;
			if (want) { assert.equal(r.ok, false, label); assert.match(all(r), want, label); } else assert.equal(r.ok, true, `${label}: ${all(r)}`);
		}
	}
});

// why: catches K544: the step 6 result names the tag even at the end of a sentence, and the failure says which fault it is
test('K544 a workbench result that ends a sentence with the tag counts, and a tag that is only a prefix of another does not', () => {
	const wb = (name, body, dir = 'results/v110-step6') => {
		const d = kitTemp.makeTemp('rc-wb-k544-');
		sh(d, 'init', '-q', '-b', 'main');
		fs.writeFileSync(path.join(d, 'README.md'), 'workbench\n');
		if (body !== null) { fs.mkdirSync(path.join(d, dir), { recursive: true }); fs.writeFileSync(path.join(d, dir, 'RESULT.md'), body); }
		sh(d, 'add', '.');
		sh(d, 'commit', '-qm', name);
		return d;
	};
	const step = (workbench, tag = 'v1.1.0') => {
		const t = setup();
		releaseCheck({ ...t.opts, tag, workbench }, t.deps);
		return t.lines.find((l) => /workbench step 6 result/.test(l)) || '';
	};
	for (const body of ['Verified v1.1.0.\n', 'Verified v1.1.0.', 'Release v1.1.0. Next line.\n', 'Release v1.1.0.\r\n', '(v1.1.0).\n', '# v1.1.0 verify\n', 'v1.1.0, v1.1.1\n']) {
		assert.match(step(wb('ok', body)), /PASS workbench step 6 result for v1\.1\.0/, JSON.stringify(body));
	}
	for (const body of ['v1.1.0.5\n', 'v1.1.0.x\n', 'v1.1.01\n', 'v1.1.0-rc1\n', 'v1.1.0_x\n', 'xv1.1.0\n', 'v11.1.0\n', 'nothing\n']) {
		const line = step(wb('bad', body));
		assert.match(line, /MISSING workbench step 6 result/, JSON.stringify(body));
		assert.match(line, /committed in .* but does not name the tag v1\.1\.0/, `the cause is the missing name: ${line}`);
	}
	// Tags that are prefixes of a longer one stay apart.
	assert.match(step(wb('p1', 'See v1.57.10.\n', 'results/v1571-step6'), 'v1.57.1'), /MISSING/);
	assert.match(step(wb('p2', 'See v1.5.71.\n', 'results/v157-step6'), 'v1.5.7'), /MISSING/);
	assert.match(step(wb('p3', 'See v1.57.1.\n', 'results/v1571-step6'), 'v1.57.1'), /PASS/);
	// The other faults keep their own words and stay held: nothing committed, empty, or a folder.
	const none = step(wb('none', null));
	assert.match(none, /MISSING.*is not committed in/);
	assert.doesNotMatch(none, /does not name the tag/);
	const empty = step(wb('empty', ''));
	assert.match(empty, /MISSING/);
	assert.doesNotMatch(empty, /does not name the tag/);
	const folder = kitTemp.makeTemp('rc-wb-k544-dir-');
	sh(folder, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(folder, 'results', 'v110-step6', 'RESULT.md'), { recursive: true });
	fs.writeFileSync(path.join(folder, 'results', 'v110-step6', 'RESULT.md', 'keep'), 'v1.1.0.\n');
	sh(folder, 'add', '.');
	sh(folder, 'commit', '-qm', 'dir');
	assert.match(step(folder), /MISSING/);
	// A result that is not committed stays missing even when the file is on disk.
	const loose = wb('loose', null);
	fs.mkdirSync(path.join(loose, 'results', 'v110-step6'), { recursive: true });
	fs.writeFileSync(path.join(loose, 'results', 'v110-step6', 'RESULT.md'), 'v1.1.0.\n');
	assert.match(step(loose), /MISSING.*is not committed in/);
});

// why: guards rule:post-merge-check - live release notes missing a # heading fail when expected notes have one
test('H5 release-check rejects live release notes with no # heading when expected notes have one', () => {
	const t = setup();
	fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(t.project, 'docs', 'builds', '1.1.0.json'), '{}');
	const body = 'What changed in this release.\n';
	t.deps.notes = () => `# Bedrock v1.1.0\n\n${body}`;
	t.facts.release = { tagName: 'v1.1.0', name: 'Bedrock v1.1.0', isDraft: false, body };
	const r = releaseCheck(t.opts, t.deps);
	assert.equal(r.ok, false, t.lines.join('\n'));
	assert.match(t.lines.join('\n'), /live notes heading is "\(none\)", not "# Bedrock v1\.1\.0"/);
});

// why: catches a fork or an org whose plugin release is checked against the original owner's plugin repo
test('EVT-0289 SPOF-10 release-check reads the plugin repo from kit.config.json pluginRepo and refuses a malformed one', () => {
	const GOOD = 'a'.repeat(40);
	const t = setup();
	const plugin = kitTemp.makeTemp('rc-pluginrepo-');
	fs.writeFileSync(path.join(plugin, 'kit-build.json'), JSON.stringify({ name: 'kit', version: '1.1.0', tag: 'v1.1.0', commit: t.merged }));
	const seen = [];
	const gh = (args) => {
		seen.push(args.join(' '));
		if (String(args[1]).includes('kit-plugin')) return { status: 0, stdout: JSON.stringify({ sha: GOOD }) };
		return t.deps.gh(args);
	};
	const config = (pluginRepo) => fs.writeFileSync(path.join(t.project, 'kit.config.json'), JSON.stringify({ pluginRepo }));
	config('acme/kit-plugin');
	const r = releaseCheck({ ...t.opts, plugin, sha: GOOD }, { ...t.deps, gh });
	assert.equal(r.ok, true, r.missing.join(' | '));
	assert.ok(seen.some((a) => a.includes('repos/acme/kit-plugin/commits/refs/tags/v1.1.0')), seen.join('\n'));
	assert.ok(!seen.some((a) => a.includes('GoudyMT/kit-plugin')), 'the default repo was still read');
	seen.length = 0;
	config('acme/../x/kit-plugin');
	assert.equal(releaseCheck({ ...t.opts, plugin, sha: GOOD }, { ...t.deps, gh }).ok, false, 'a malformed pluginRepo passed');
	assert.ok(!seen.some((a) => a.includes('kit-plugin')), 'a malformed pluginRepo reached gh');
});

// why: guards rule:post-merge-check (H11: release-check accepts EVT-0335 titled release + notes alongside legacy v1, and fails closed when audit.mjs exits non-zero without a line N: prefix)
test('H11 release-check accepts EVT-0335 titled release and notes alongside legacy v1, and fails closed on non-zero audit exit without line N:', () => {
	const v2Notes = '# Bedrock: Quota Freedom (v1.1.0)\n\nLong builds move across families within a hard budget.\n';
	for (const [name, body, want] of [
		['Bedrock: Quota Freedom (v1.1.0)', v2Notes, null],
		['Bedrock: Quota Freedom (v1.1.0)', v2Notes.replace(/\n/g, '\r\n'), null],
		['Bedrock v1.1.0', v2Notes, /title is "Bedrock v1\.1\.0", not "Bedrock: Quota Freedom \(v1\.1\.0\)"/],
		['Methodology Kit: Quota Freedom (v1.1.0)', v2Notes, /title is/],
		['Bedrock: Quota Freedom (v1.1.0)', '# Bedrock v1.1.0\n\nLong builds move across families within a hard budget.\n', /heading/],
		['Bedrock: Quota Freedom (v1.1.0)', 'Long builds move across families within a hard budget.\n', /heading is "\(none\)"/],
		['Bedrock: Quota Freedom (v1.1.0)', '# Bedrock: Quota Freedom (v1.1.0)\n\nDifferent body.\n', /notes are not the ones the build record writes/],
	]) {
		const t = setup();
		fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(t.project, 'docs', 'builds', '1.1.0.json'), '{}');
		t.facts.release = { tagName: 'v1.1.0', name, isDraft: false, body };
		t.deps.notes = () => v2Notes;
		const r = releaseCheck(t.opts, t.deps);
		if (want) {
			assert.equal(r.ok, false, `expected failure for ${name}`);
			assert.match(all(r), want, name);
		} else assert.equal(r.ok, true, all(r));
	}
	// Fail-closed when audit.mjs exits non-zero without any "line N:" prefix, or silently with no output at all.
	for (const [script, want] of [
		['console.log("the footer is not one line with one link"); process.exit(1);\n', /fail the release-notes audit: the footer is not one line/],
		['process.exit(2);\n', /fail the release-notes audit: audit exited 2/],
	]) {
		const home = kitTemp.makeTemp('rc-h11-home-');
		fs.mkdirSync(path.join(home, 'skills', 'release-notes'), { recursive: true });
		fs.writeFileSync(path.join(home, 'skills', 'release-notes', 'audit.mjs'), script);
		const prev = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = home;
		try {
			const t = setup();
			t.facts.release = { tagName: 'v1.1.0', isDraft: false, body: 'Some release notes.' };
			delete t.deps.audit;
			const r = releaseCheck(t.opts, t.deps);
			assert.equal(r.ok, false, `audit failed open on: ${script}`);
			assert.match(all(r), want);
		} finally {
			if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = prev;
		}
	}
});

// why: catches K523 partial 5-step release-check runs exiting zero or printing RELEASE COMPLETE when steps are missing
// why: guards rule:kit-standards (K523 release-check)
// planted: {"file":"project/.claude/release-check.mjs","was":"const full = KIT_REPOS.has(slug.toLowerCase()) ? kitSteps === 12 : true;","to":"const full = true;"}
test('K523 release-check exits non-zero and never prints RELEASE COMPLETE on a partial 5-step run', () => {
	const t = setup();
	const partial = releaseCheck({ ...t.opts, repo: 'GoudyMT/working-methodology' }, t.deps);
	assert.equal(partial.ok, false, `partial 5-step run must not be ok: ${t.lines.join('\n')}`);
	assert.equal(partial.full, false, 'partial 5-step run must report full: false');
	assert.doesNotMatch(t.lines.join('\n'), /RELEASE COMPLETE/, 'partial 5-step run must never print RELEASE COMPLETE');

	const proj = kitTemp.makeTemp('rc-k523-cli-');
	sh(proj, 'init', '-q', '-b', 'main');
	const cli = spawnSync(process.execPath, [path.resolve('project/.claude/release-check.mjs'), 'v1.1.0', '--pr', '5', '--repo', 'GoudyMT/working-methodology'], { cwd: proj, encoding: 'utf8', timeout: 60000 });
	assert.notEqual(cli.status, 0, `partial CLI run must exit non-zero: ${cli.stdout}${cli.stderr}`);
	assert.doesNotMatch(`${cli.stdout}${cli.stderr}`, /RELEASE COMPLETE/, 'partial CLI run must never print RELEASE COMPLETE');
});

// why: catches cutover manifest parity from 2.3.0 onward in code-constant shadow mode, grandfathering <=2.2.x and exiting 2 when enforced on missing or corrupt manifests
test('cutover manifest parity grandfathers <=2.2.x, observes missing or corrupt >=2.3.0 in shadow mode, and exits 2 in enforce mode', async () => {
	const mod = await import('../project/.claude/release-check.mjs');
	assert.equal(mod.CUTOVER_PARITY_MODE, 'shadow', 'ships in code-constant shadow mode');
	assert.equal(typeof mod.cutoverManifestFault, 'function', 'exports cutoverManifestFault');

	const makeVerSetup = (ver, cutoverContent = null) => {
		const work = kitTemp.makeTemp('rc-cutover-');
		sh(work, 'init', '-q', '-b', 'main');
		fs.writeFileSync(path.join(work, 'VERSION'), `${ver}\n`);
		if (cutoverContent !== null) {
			fs.mkdirSync(path.join(work, 'docs', 'builds'), { recursive: true });
			fs.writeFileSync(path.join(work, 'docs', 'builds', `${ver}.cutover.json`), cutoverContent);
		}
		sh(work, 'add', '.');
		sh(work, 'commit', '-qm', `release ${ver}`);
		sh(work, 'tag', `v${ver}`);
		const merged = sh(work, 'rev-parse', 'HEAD');
		const tree = sh(work, 'rev-parse', 'HEAD^{tree}');
		const lines = [];
		const gh = (args) => {
			if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify({ state: 'MERGED', mergeCommit: { oid: merged }, baseRefName: 'main' }) };
			if (args[0] === 'run') return { status: 0, stdout: JSON.stringify([{ name: 'CI', status: 'completed', conclusion: 'success', headBranch: 'main', event: 'push' }]) };
			if (args[0] === 'release') return { status: 0, stdout: JSON.stringify({ tagName: `v${ver}`, name: `Bedrock v${ver}`, isDraft: false, body: `Bedrock ${ver} notes.` }) };
			if (args[0] === 'api') return { status: 0, stdout: JSON.stringify({ sha: merged, commit: { tree: { sha: tree } } }) };
			return { status: 1, stdout: '' };
		};
		const deps = { gh, state: () => ({ status: 0, stdout: 'ok', stderr: '' }), audit: () => [], log: (l) => lines.push(l), record: () => {} };
		return { work, opts: { tag: `v${ver}`, pr: 99, repo: 'o/r', project: work }, deps, lines };
	};

	// <= 2.2.x grandfathered even with no cutover.json in enforce mode.
	const s221 = makeVerSetup('2.2.1', null);
	assert.equal(mod.cutoverManifestFault(s221.work, '2.2.1'), null, '2.2.1 is grandfathered');
	const r221 = mod.releaseCheck(s221.opts, { ...s221.deps, cutoverMode: 'enforce' });
	assert.equal(r221.ok, true, '2.2.1 passes without cutover.json');

	// >= 2.3.0 with valid cutover.json passes in enforce mode.
	const validCutover = JSON.stringify({
		version: '2.3.0',
		defaultFlips: ['cache-ttl'],
		deprecatedFlags: [],
		requiredCmdUpdates: ['kit install user'],
		noDefaultFlipReason: '',
	}, null, 2) + '\n';
	const s230Good = makeVerSetup('2.3.0', validCutover);
	assert.equal(mod.cutoverManifestFault(s230Good.work, '2.3.0'), null, 'valid 2.3.0 cutover.json passes');
	const r230Good = mod.releaseCheck(s230Good.opts, { ...s230Good.deps, cutoverMode: 'enforce' });
	assert.equal(r230Good.ok, true, 'valid 2.3.0 release passes in enforce mode');

	// >= 2.3.0 missing cutover.json: shadow records without failing or exit 2; enforce fails with exitCode 2.
	const s230Miss = makeVerSetup('2.3.0', null);
	assert.match(String(mod.cutoverManifestFault(s230Miss.work, '2.3.0')), /cutover\.json/i);
	const r230Shadow = mod.releaseCheck(s230Miss.opts, s230Miss.deps);
	assert.equal(r230Shadow.ok, true, 'shadow mode does not fail releaseCheck on missing cutover.json');
	assert.notEqual(r230Shadow.exitCode, 2, 'shadow mode does not return exitCode 2');
	assert.match(String(r230Shadow.cutoverShadow || ''), /cutover\.json/i, 'shadow mode records missing cutover');
	const r230Enforce = mod.releaseCheck(s230Miss.opts, { ...s230Miss.deps, cutoverMode: 'enforce' });
	assert.equal(r230Enforce.ok, false, 'enforce mode fails on missing cutover.json');
	assert.equal(r230Enforce.exitCode, 2, 'enforce mode returns exitCode 2 on missing cutover.json');

	// Empty defaultFlips without noDefaultFlipReason, corrupt JSON, non-ASCII, and > 8192 B are rejected.
	const sEmptyFlip = makeVerSetup('2.3.0', JSON.stringify({ version: '2.3.0', defaultFlips: [], deprecatedFlags: [], requiredCmdUpdates: [], noDefaultFlipReason: '' }));
	assert.match(String(mod.cutoverManifestFault(sEmptyFlip.work, '2.3.0')), /noDefaultFlipReason/i);
	const sCorrupt = makeVerSetup('2.3.0', '{bad json');
	assert.match(String(mod.cutoverManifestFault(sCorrupt.work, '2.3.0')), /JSON|corrupt/i);
	const sBig = makeVerSetup('2.3.0', JSON.stringify({ version: '2.3.0', defaultFlips: ['x'.repeat(9000)], deprecatedFlags: [], requiredCmdUpdates: [], noDefaultFlipReason: '' }));
	assert.match(String(mod.cutoverManifestFault(sBig.work, '2.3.0')), /8192/);
	const sNonAscii = makeVerSetup('2.3.0', JSON.stringify({ version: '2.3.0', defaultFlips: ['caf' + String.fromCharCode(0xe9)], deprecatedFlags: [], requiredCmdUpdates: [], noDefaultFlipReason: '' }));
	assert.match(String(mod.cutoverManifestFault(sNonAscii.work, '2.3.0')), /ASCII/i);

	// Tripped rollback latch (active:true) forces shadow mode even under cutoverMode:'enforce'; non-boolean latch faults.
	const latchPath = path.join(s230Miss.work, '.git', 'evt-0405-cutover-rollback.json');
	fs.writeFileSync(latchPath, JSON.stringify({ active: true, reason: 'rollback test' }));
	const r230Rolled = mod.releaseCheck(s230Miss.opts, { ...s230Miss.deps, cutoverMode: 'enforce' });
	assert.equal(r230Rolled.ok, true, 'tripped cutover latch forces shadow mode in enforce');
	assert.notEqual(r230Rolled.exitCode, 2, 'tripped cutover latch does not exit 2');
	fs.writeFileSync(latchPath, JSON.stringify({ reason: 'missing boolean' }));
	const r230BadLatch = mod.releaseCheck(s230Good.opts, { ...s230Good.deps, cutoverMode: 'enforce' });
	assert.equal(r230BadLatch.ok, true, 'non-latch repo stays green');
	fs.writeFileSync(path.join(s230Good.work, '.git', 'evt-0405-cutover-rollback.json'), JSON.stringify({ reason: 'missing boolean' }));
	assert.match(String(mod.cutoverManifestFault(s230Good.work, '2.3.0')), /boolean|active|tripped|latch/i, 'latch without boolean field faults');

	// Uncommitted disk-only cutover.json does not satisfy HEAD requirement; dirty disk != HEAD faults.
	const sDiskOnly = makeVerSetup('2.3.0', null);
	fs.mkdirSync(path.join(sDiskOnly.work, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(sDiskOnly.work, 'docs', 'builds', '2.3.0.cutover.json'), validCutover);
	assert.match(String(mod.cutoverManifestFault(sDiskOnly.work, '2.3.0')), /HEAD|missing|committed/i, 'uncommitted disk-only cutover manifest faults');
	const sDrift = makeVerSetup('2.3.0', validCutover);
	fs.writeFileSync(path.join(sDrift.work, 'docs', 'builds', '2.3.0.cutover.json'), validCutover.replace('cache-ttl', 'other-flip'));
	assert.match(String(mod.cutoverManifestFault(sDrift.work, '2.3.0')), /differ|HEAD|disk/i, 'disk cutover manifest differing from HEAD faults');
});

// why: catches a pure fixed or changed 2.3.2 patch still demanding GitHub release notes
test('a pure fixed or changed 2.3.2 patch skips GitHub release notes and logs SKIP (minor-patch-policy)', () => {
	const prevBase = process.env.PR_BASE;
	delete process.env.PR_BASE;
	try {
	const rec = {
		version: '2.3.2', level: 'patch', date: '2026-12-16', area: 'Notes', title: 'fix: skip notes on a quiet patch',
		headline: 'A quiet patch.', buildTitle: 'Quiet Patch',
		items: [{ id: 'F1', kind: 'fixed', text: 'The row stays.', evidence: 'tests/x.test.mjs', reach: 'kit' }],
		decisions: [{ decision: 'Skip notes', why: 'nothing new for a user to read' }],
		verification: ['The notes step logs the skip.'],
	};
	const arm = (over, commit) => {
		const t = setup();
		sh(t.work, 'tag', 'v2.3.2');
		fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(t.project, 'docs', 'builds', '2.3.2.json'), JSON.stringify({ ...rec, ...over }));
		sh(t.project, 'commit', '--allow-empty', '-qm', 'fix: quiet');
		if (commit) sh(t.project, 'commit', '--allow-empty', '-qm', commit);
		t.opts.tag = 'v2.3.2';
		t.facts.release = null;
		const shadow = path.join(t.project, 'shadow-evt-0473-patch-notes.jsonl');
		const prev = { opt: process.env.KIT_SHADOW_OPT_IN, file: process.env.SHADOW_EVT_0473_PATCH_NOTES };
		process.env.KIT_SHADOW_OPT_IN = '1';
		process.env.SHADOW_EVT_0473_PATCH_NOTES = shadow;
		try {
			const r = releaseCheck(t.opts, t.deps);
			return { r, lines: t.lines.join('\n'), shadow };
		} finally {
			if (prev.opt === undefined) delete process.env.KIT_SHADOW_OPT_IN; else process.env.KIT_SHADOW_OPT_IN = prev.opt;
			if (prev.file === undefined) delete process.env.SHADOW_EVT_0473_PATCH_NOTES; else process.env.SHADOW_EVT_0473_PATCH_NOTES = prev.file;
		}
	};
	const skipped = arm({}, null);
	assert.match(skipped.lines, /SKIP \(minor-patch-policy\)/, skipped.lines);
	assert.equal(skipped.r.ok, true, skipped.lines);
	assert.doesNotMatch(skipped.r.missing.join('\n'), /release notes/);
	const row = JSON.parse(fs.readFileSync(skipped.shadow, 'utf8').trim());
	assert.equal(row.verdict, 'skip');
	assert.equal(row.skipReason, 'minor-patch-policy');
	assert.equal(row.hookFault, false);
	assert.equal(row.rollbackLatchPath, undefined);
	const { rowSha256, ...rest } = row;
	const ordered = {};
	for (const k of Object.keys(rest).sort()) ordered[k] = rest[k];
	assert.equal(rowSha256, crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex'));
	assert.ok(Buffer.byteLength(JSON.stringify(row)) <= 400);
	const kept = arm({ items: [{ id: 'S1', kind: 'security', text: 'A token was logged.', evidence: 'tests/s.test.mjs', reach: 'kit' }] }, null);
	assert.doesNotMatch(kept.lines, /SKIP \(minor-patch-policy\)/);
	assert.match(kept.r.missing.join('\n'), /release notes/);
	const foot = setup();
	sh(foot.work, 'tag', 'v2.3.2');
	fs.mkdirSync(path.join(foot.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(foot.project, 'docs', 'builds', '2.3.2.json'), JSON.stringify(rec));
	const msg = path.join(foot.project, 'MSG');
	fs.writeFileSync(msg, 'fix: tidy the row\n\nBREAKING CHANGE: the row shape\n');
	sh(foot.project, 'commit', '--allow-empty', '-qF', msg);
	foot.opts.tag = 'v2.3.2';
	foot.facts.release = null;
	const broke = releaseCheck(foot.opts, foot.deps);
	assert.doesNotMatch(foot.lines.join('\n'), /SKIP \(minor-patch-policy\)/, foot.lines.join('\n'));
	assert.match(broke.missing.join('\n'), /release notes/);
	const hyphen = setup();
	sh(hyphen.project, 'commit', '--allow-empty', '-qm', 'fix: tidy\n\nBREAKING-CHANGE: the row shape');
	fs.mkdirSync(path.join(hyphen.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(hyphen.project, 'docs', 'builds', '2.3.2.json'), JSON.stringify(rec));
	hyphen.opts.tag = 'v2.3.2';
	hyphen.facts.release = null;
	const hyphenRun = releaseCheck(hyphen.opts, hyphen.deps);
	assert.doesNotMatch(hyphen.lines.join('\n'), /SKIP \(minor-patch-policy\)/);
	assert.match(hyphenRun.missing.join('\n'), /release notes/);
	const empty = setup();
	fs.mkdirSync(path.join(empty.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(empty.project, 'docs', 'builds', '2.3.2.json'), JSON.stringify(rec));
	empty.opts.tag = 'v2.3.2';
	empty.facts.release = null;
	const emptyRun = releaseCheck(empty.opts, empty.deps);
	assert.doesNotMatch(empty.lines.join('\n'), /SKIP \(minor-patch-policy\)/);
	assert.equal(emptyRun.ok, false);
	assert.match(emptyRun.missing.join('\n'), /release notes/);
	const crlf = setup();
	sh(crlf.work, 'tag', 'v2.3.2');
	const pretty = `${JSON.stringify(rec, null, 2)}\n`;
	fs.mkdirSync(path.join(crlf.project, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(crlf.project, 'docs', 'builds', '2.3.2.json'), pretty);
	sh(crlf.project, 'add', 'docs/builds/2.3.2.json');
	sh(crlf.project, 'commit', '-qm', 'fix: quiet');
	fs.writeFileSync(path.join(crlf.project, 'docs', 'builds', '2.3.2.json'), pretty.replace(/\n/g, '\r\n'));
	crlf.opts.tag = 'v2.3.2';
	crlf.facts.release = null;
	const crlfRun = releaseCheck(crlf.opts, crlf.deps);
	assert.match(crlf.lines.join('\n'), /SKIP \(minor-patch-policy\)/, crlf.lines.join('\n'));
	assert.equal(crlfRun.ok, true, crlf.lines.join('\n'));
	const quietRec = { version: '2.3.2', level: 'patch', items: [{ kind: 'fixed' }, { kind: 'changed' }] };
	assert.equal(typeof releaseCheckMod.patchNotesDecision, 'function', 'release-check exports patchNotesDecision');
	for (const msg of ['Breaking-Change: drops the router', 'breaking change: drops the router', 'BREAKING  CHANGE: drops the router', 'BREAKING\tCHANGE: drops the router', `BREAKING${String.fromCharCode(0x1e)}CHANGE: drops the router`]) {
		const decided = releaseCheckMod.patchNotesDecision(quietRec, { commits: [`fix: tidy\n\n${msg}\n`] });
		assert.equal(decided.skip, false, msg);
		assert.equal(decided.skipReason, 'breaking-commit', msg);
	}
	} finally {
		if (prevBase === undefined) delete process.env.PR_BASE; else process.env.PR_BASE = prevBase;
	}
});

// why: catches a quiet patch skipping notes on a version conflict, a log error, or --release-notes
test('release notes skip fails closed on a version conflict, a log error, and --release-notes', () => {
	const prevBase = process.env.PR_BASE;
	delete process.env.PR_BASE;
	try {
	const flagged = argsOf(['v2.3.2', '--pr', '5', '--release-notes']);
	assert.equal(flagged.why, undefined);
	assert.equal(flagged.releaseNotes, true);
	assert.equal(flagged.pr, '5');
	assert.equal(argsOf(['v2.3.2', '--release-notes', '--pr', '9']).pr, '9');
	const rec = {
		version: '2.3.2', level: 'patch', date: '2026-12-16', area: 'Notes', title: 'fix: skip notes on a quiet patch',
		headline: 'A quiet patch.', buildTitle: 'Quiet Patch',
		items: [{ id: 'F1', kind: 'fixed', text: 'The row stays.', evidence: 'tests/x.test.mjs', reach: 'kit' }],
		decisions: [{ decision: 'Skip notes', why: 'nothing new for a user to read' }],
		verification: ['The notes step logs the skip.'],
	};
	const plant = (over) => {
		const t = setup();
		fs.mkdirSync(path.join(t.project, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(t.project, 'docs', 'builds', '2.3.2.json'), JSON.stringify({ ...rec, ...over }));
		sh(t.project, 'commit', '--allow-empty', '-qm', 'fix: quiet');
		t.opts.tag = 'v2.3.2';
		t.facts.release = null;
		return t;
	};
	const mismatch = plant({ version: '9.9.9' });
	const mismatchRun = releaseCheck(mismatch.opts, mismatch.deps);
	assert.doesNotMatch(mismatch.lines.join('\n'), /SKIP \(minor-patch-policy\)/, mismatch.lines.join('\n'));
	assert.equal(mismatchRun.ok, false);
	assert.match(mismatchRun.missing.join('\n'), /release notes/);
	const loose = plant({ version: '2.3.2 ' });
	const looseRun = releaseCheck(loose.opts, loose.deps);
	assert.doesNotMatch(loose.lines.join('\n'), /SKIP \(minor-patch-policy\)/);
	assert.equal(looseRun.ok, false);
	assert.match(looseRun.missing.join('\n'), /release notes/);
	const conflict = plant({});
	sh(conflict.project, 'add', 'docs/builds/2.3.2.json');
	sh(conflict.project, 'commit', '-qm', 'fix: record');
	fs.writeFileSync(path.join(conflict.project, 'docs', 'builds', '2.3.2.json'), JSON.stringify({ ...rec, headline: 'A different quiet patch.' }));
	const conflictRun = releaseCheck(conflict.opts, conflict.deps);
	assert.doesNotMatch(conflict.lines.join('\n'), /SKIP \(minor-patch-policy\)/, conflict.lines.join('\n'));
	assert.equal(conflictRun.ok, false);
	assert.match(conflictRun.missing.join('\n'), /release notes/);
	const opted = plant({});
	const optedRun = releaseCheck({ ...opted.opts, releaseNotes: true }, opted.deps);
	assert.doesNotMatch(opted.lines.join('\n'), /SKIP \(minor-patch-policy\)/);
	assert.equal(optedRun.ok, false);
	assert.match(optedRun.missing.join('\n'), /release notes/);
	const overflow = plant({});
	overflow.deps.git = (dir, ...args) => args[0] === 'log' ? { status: null, error: { code: 'ENOBUFS' }, stdout: '' } : spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
	const overflowRun = releaseCheck(overflow.opts, overflow.deps);
	assert.doesNotMatch(overflow.lines.join('\n'), /SKIP \(minor-patch-policy\)/);
	assert.match(overflowRun.missing.join('\n'), /release notes/);
	const real = kitTemp.makeTemp('rc-shadow-real-');
	fs.mkdirSync(path.join(real, 'scratch'));
	const linkHome = kitTemp.makeTemp('rc-shadow-link-');
	const link = path.join(linkHome, 'anc');
	fs.symlinkSync(real, link, 'junction');
	const through = path.join(link, 'scratch', 'notes.jsonl');
	const joined = plant({});
	const prevShadow = process.env.SHADOW_EVT_0473_PATCH_NOTES;
	const prevOpt = process.env.KIT_SHADOW_OPT_IN;
	process.env.SHADOW_EVT_0473_PATCH_NOTES = through;
	process.env.KIT_SHADOW_OPT_IN = '1';
	try { releaseCheck(joined.opts, joined.deps); }
	finally {
		if (prevShadow === undefined) delete process.env.SHADOW_EVT_0473_PATCH_NOTES; else process.env.SHADOW_EVT_0473_PATCH_NOTES = prevShadow;
		if (prevOpt === undefined) delete process.env.KIT_SHADOW_OPT_IN; else process.env.KIT_SHADOW_OPT_IN = prevOpt;
	}
	assert.deepEqual(fs.readdirSync(path.join(real, 'scratch')), []);
	const plain = setup();
	const prevTest = process.env.NODE_TEST_CONTEXT;
	const prevCi = process.env.CI;
	const prevGha = process.env.GITHUB_ACTIONS;
	const prevOptPlain = process.env.KIT_SHADOW_OPT_IN;
	const prevShadowPlain = process.env.SHADOW_EVT_0473_PATCH_NOTES;
	delete process.env.NODE_TEST_CONTEXT;
	delete process.env.SHADOW_EVT_0473_PATCH_NOTES;
	delete process.env.KIT_SHADOW_OPT_IN;
	delete process.env.GITHUB_ACTIONS;
	const common = sh(plain.project, 'rev-parse', '--git-common-dir');
	const shadowFile = path.resolve(plain.project, common, 'shadow', 'shadow-evt-0473-patch-notes.jsonl');
	try {
		process.env.CI = '1';
		releaseCheck(plain.opts, plain.deps);
		assert.equal(fs.existsSync(shadowFile), false);
		delete process.env.CI;
		delete process.env.GITHUB_ACTIONS;
		releaseCheck(plain.opts, plain.deps);
		assert.equal(fs.existsSync(shadowFile), true);
	} finally {
		if (prevTest === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prevTest;
		if (prevCi === undefined) delete process.env.CI; else process.env.CI = prevCi;
		if (prevGha === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = prevGha;
		if (prevOptPlain === undefined) delete process.env.KIT_SHADOW_OPT_IN; else process.env.KIT_SHADOW_OPT_IN = prevOptPlain;
		if (prevShadowPlain === undefined) delete process.env.SHADOW_EVT_0473_PATCH_NOTES; else process.env.SHADOW_EVT_0473_PATCH_NOTES = prevShadowPlain;
	}
	const hold = kitTemp.makeTemp('rc-shadow-hold-');
	const kept = path.join(hold, 'kept.jsonl');
	fs.writeFileSync(kept, 'kept\n');
	const hard = path.join(hold, 'hard.jsonl');
	fs.linkSync(kept, hard);
	const rowFields = { at: '2026-12-16T00:00:00.000Z', canary: false, verdict: 'skip', skipReason: 'minor-patch-policy', hookFault: false };
	const captureFault = (file, fields) => {
		const chunks = [];
		const orig = process.stderr.write;
		process.stderr.write = (chunk, enc, cb) => {
			chunks.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
			const done = typeof enc === 'function' ? enc : cb;
			if (typeof done === 'function') done();
			return true;
		};
		assert.equal(typeof releaseCheckMod.writeShadowFile, 'function', 'release-check exports writeShadowFile');
		try { releaseCheckMod.writeShadowFile(file, fields); }
		finally { process.stderr.write = orig; }
		return chunks.join('');
	};
	assert.match(captureFault(hard, rowFields), /hookFault/);
	assert.equal(fs.readFileSync(kept, 'utf8'), 'kept\n');
	assert.equal(fs.readFileSync(hard, 'utf8'), 'kept\n');
	const marked = path.join(hold, 'marked.jsonl');
	fs.writeFileSync(marked, 'kept\n');
	assert.match(captureFault(marked, { ...rowFields, skipReason: 'caf\u00e9' }), /hookFault/);
	assert.equal(fs.readFileSync(marked, 'utf8'), 'kept\n');
	const wide = path.join(hold, 'wide.jsonl');
	fs.writeFileSync(wide, 'kept\n');
	assert.match(captureFault(wide, { ...rowFields, skipReason: 'x'.repeat(500) }), /hookFault/);
	assert.equal(fs.readFileSync(wide, 'utf8'), 'kept\n');
	} finally {
		if (prevBase === undefined) delete process.env.PR_BASE; else process.env.PR_BASE = prevBase;
	}
});

