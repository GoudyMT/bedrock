// K61 (the owner, 2026-11-15): merge on green had no exact steps. Install user and install project print each step the
// owner takes, the exact lines to paste or run, and whether it is done. Every line here was proven live first on a
// throwaway repo and a headless session (a wrong allow rule either does nothing or allows too much).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { mergeOnGreen, renderMergeOnGreen, allowLines } from '../scripts/merge-on-green.mjs';

kitTemp.sessionRoot();
const g = (dir, ...a) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', dir, ...a], { encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};
const ADAPTER = (a26, a27) => [
	'| Row | What | Module | Value |', '|---|---|---|---|',
	`| A26 | Branch rule on main: the CI gate check's name | First Push Gate | \`${a26}\` |`,
	`| A27 | Standing grants | Standing Grants | \`${a27}\` |`, ''].join('\n');
// A project on GitHub as the owner has it: origin is the GitHub repo, and origin/main holds what main holds.
function project({ a26 = '<fill in>', a27 = 'none', onMain = false, remote = 'https://github.com/pat/app.git' } = {}) {
	const dir = kitTemp.makeTemp('mog-');
	g(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'standards'));
	fs.writeFileSync(path.join(dir, 'standards', 'project-adapter.md'), ADAPTER(a26, a27));
	fs.writeFileSync(path.join(dir, 'README.md'), 'app\n');
	g(dir, 'add', 'README.md');
	if (onMain) g(dir, 'add', '-f', 'standards/project-adapter.md');
	g(dir, 'commit', '-q', '-m', 'chore: start');
	if (remote) {
		g(dir, 'remote', 'add', 'origin', remote);
		g(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	}
	return dir;
}
const homeWith = (allow) => {
	const home = kitTemp.makeTemp('mog-home-');
	if (allow) fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: { allow } }));
	return home;
};
const repoAnswer = (auto, del) => (args) => (args[1] === 'repos/pat/app'
	? { status: 0, stdout: JSON.stringify({ full_name: 'pat/app', allow_auto_merge: auto, delete_branch_on_merge: del }), stderr: '' }
	: { status: 1, stdout: '', stderr: 'unexpected' });
const step = (r, id) => r.steps.find((s) => s.id === id);

// why: guards rule:standing-grants (the allow lines proven live: the ~ form matches only the ~ command Claude runs)
test('the six allow lines name the gate by the spelling each shell runs, and only arm, disarm and autofix', () => {
	const home = path.join(kitTemp.makeTemp('mog-user-'), '.claude');
	const own = allowLines(home, path.dirname(home));
	assert.deepEqual(own.bash, ['arm', 'disarm', 'autofix'].map((a) => `Bash(node ~/.claude/kit-tools/merge-gate.mjs ${a} *)`));
	const posix = home.split(path.sep).join('/');
	// The PowerShell tool never auto-runs $HOME (proven live, 2026-11-15), so its lines carry the full path.
	assert.deepEqual(own.powershell, ['arm', 'disarm', 'autofix'].map((a) => `PowerShell(node ${posix}/kit-tools/merge-gate.mjs ${a} *)`));
	for (const l of [...own.bash, ...own.powershell]) assert.doesNotMatch(l, /\$HOME|\\|\*merge-gate/, 'no variable, backslash or wildcard path');
	// A config folder somewhere else is not ~/.claude, so the Bash lines carry its full path too.
	const other = kitTemp.makeTemp('mog-cfg-');
	assert.ok(allowLines(other, path.dirname(home)).bash.every((l) => l.startsWith(`Bash(node ${other.split(path.sep).join('/')}/kit-tools/merge-gate.mjs `)));
});

// why: guards rule:standing-grants
test('install user shows the allow step to do until all six lines are in the settings, then done', () => {
	const home = homeWith(null);
	const todo = mergeOnGreen({ home, platform: 'win32' });
	assert.deepEqual(todo.steps.map((s) => s.id), ['allow']);
	assert.equal(step(todo, 'allow').state, 'to do');
	const text = renderMergeOnGreen({ ...todo, platform: 'win32' }).join('\n');
	for (const l of [...allowLines(home).bash, ...allowLines(home).powershell]) assert.ok(text.includes(`"${l}"`), l);
	assert.match(text, /settings\.json/);
	// The whole block to paste, as it sits in the file (the K61 sweep: six bare lines left where they go to a guess).
	assert.match(text, /"permissions": \{\n\s+"allow": \[/);
	const own = (h, n = 6) => {
		const l = [...allowLines(h).bash, ...allowLines(h).powershell].slice(0, n);
		fs.writeFileSync(path.join(h, 'settings.json'), JSON.stringify({ permissions: { allow: l } }));
		return h;
	};
	assert.equal(step(mergeOnGreen({ home: own(homeWith(null), 5), platform: 'win32' }), 'allow').state, 'to do', 'five of six is not done');
	const done = own(homeWith(null));
	assert.equal(step(mergeOnGreen({ home: done, platform: 'win32' }), 'allow').state, 'done');
	assert.doesNotMatch(renderMergeOnGreen({ ...mergeOnGreen({ home: done, platform: 'win32' }), platform: 'win32' }).join('\n'), /Bash\(/, 'a done step prints no lines');
	// K338: POSIX installs require only the three Bash allow lines, never PowerShell.
	const posixHome = homeWith(null);
	const posixTodo = mergeOnGreen({ home: posixHome, platform: 'linux' });
	const posixText = renderMergeOnGreen({ ...posixTodo, platform: 'linux' }).join('\n');
	for (const l of allowLines(posixHome).bash) assert.ok(posixText.includes(`"${l}"`), l);
	assert.match(posixText, /three lines/);
	assert.doesNotMatch(posixText, /PowerShell\(/);
	const ownPosix = (h, n = 3) => {
		const l = allowLines(h).bash.slice(0, n);
		fs.writeFileSync(path.join(h, 'settings.json'), JSON.stringify({ permissions: { allow: l } }));
		return h;
	};
	assert.equal(step(mergeOnGreen({ home: ownPosix(homeWith(null), 2), platform: 'linux' }), 'allow').state, 'to do', 'two of three is not done');
	for (const p of ['linux', 'darwin']) {
		assert.equal(step(mergeOnGreen({ home: ownPosix(homeWith(null)), platform: p }), 'allow').state, 'done', p);
	}
});

// why: guards rule:standing-grants (live on the probe repo: the kit's files stay out of git, so a grant only in the
// working copy never reaches main and the gate reads none)
test('install project shows the grant as done only once row A27 grants merge on main', () => {
	const home = homeWith(null);
	const opts = (dir) => ({ home, projectDir: dir, gh: repoAnswer(true, true), protection: () => 'protected' });
	const none = mergeOnGreen(opts(project()));
	assert.equal(step(none, 'grant').state, 'to do');
	const text = renderMergeOnGreen(none).join('\n');
	assert.match(text, /merge through the merge gate; auto-fix push/);
	assert.match(text, /"standards\/project-adapter\.md"/, 'names the track entry');
	assert.match(text, /git add -f standards\/project-adapter\.md/);
	assert.match(text, /you merge/i);
	// Paste-ready: the exact track file and the commands, the same in both shells, and the fetch after the merge.
	for (const l of ['{ "track": ["standards/project-adapter.md"] }', 'git switch -c docs/grant-merge-on-green', 'git add -f standards/project-adapter.md .kit/tracking.json', 'git push -u origin docs/grant-merge-on-green', 'git fetch origin']) assert.ok(text.includes(l), l);
	assert.match(text, /main pushed/);
	assert.equal(step(mergeOnGreen(opts(project({ a27: 'merge through the merge gate; auto-fix push' }))), 'grant').state, 'to do', 'granted in the working copy only');
	assert.equal(step(mergeOnGreen(opts(project({ a27: 'no merge', onMain: true }))), 'grant').state, 'to do');
	assert.equal(step(mergeOnGreen(opts(project({ a27: 'merge through the merge gate; auto-fix push', onMain: true }))), 'grant').state, 'done');
});

// why: guards rule:first-push-gate
test('install project names the real repo in the repo and protect steps, and marks each from GitHub', () => {
	const home = homeWith(null);
	const dir = project({ a26: 'kit-tests; solo' });
	const off = mergeOnGreen({ home, projectDir: dir, gh: repoAnswer(false, true), protection: () => 'unprotected', platform: 'win32' });
	assert.equal(step(off, 'repo').state, 'to do');
	assert.equal(step(off, 'protect').state, 'to do');
	const text = renderMergeOnGreen({ ...off, platform: 'win32' }).join('\n');
	// pin: 1 (the owner pastes these commands as printed, and gh reads them)
	assert.ok(text.includes('gh api -X PATCH repos/pat/app -F allow_auto_merge=true -F delete_branch_on_merge=true'), text);
	assert.ok(text.includes('gh api -X PUT repos/pat/app/branches/main/protection --input .kit/branch-protection.json'), text);
	assert.match(text, /"kit-tests"/, 'the check name from row A26');
	assert.match(text, /merge-gate\.mjs check <PR>/);
	// The check line in each shell's spelling, and the protect file copied in each shell, from the project folder.
	const full = home.split(path.sep).join('/');
	assert.ok(text.includes(`PowerShell: node ${full}/kit-tools/merge-gate.mjs check <PR>`), 'the PowerShell check line');
	for (const l of ['cp .claude/kit/branch-protection.json .kit/branch-protection.json', 'Copy-Item .claude/kit/branch-protection.json .kit/branch-protection.json']) assert.ok(text.includes(l), l);
	assert.match(text, /project folder/);
	assert.match(text, /has run/, 'a required check must have run once');
	const offLinux = mergeOnGreen({ home, projectDir: dir, gh: repoAnswer(false, true), protection: () => 'unprotected', platform: 'linux' });
	const linuxText = renderMergeOnGreen({ ...offLinux, platform: 'linux' }).join('\n');
	assert.match(linuxText, /Bash:\s+node .*check <PR>/);
	assert.doesNotMatch(linuxText, /PowerShell:\s+node |PowerShell\(/);
	assert.equal(step(off, 'cloud-push'), undefined, 'cloudPush is off by default');
	const withCloud = mergeOnGreen({ home, projectDir: dir, gh: repoAnswer(true, true), protection: () => 'protected', cloudPush: true, platform: 'linux' });
	assert.equal(step(withCloud, 'cloud-push').state, 'to do');
	const cloudText = renderMergeOnGreen({ ...withCloud, platform: 'linux' }).join('\n');
	assert.match(cloudText, /K298/);
	assert.match(cloudText, /kit-agy-install\.mjs/);
	const on = mergeOnGreen({ home, projectDir: dir, gh: repoAnswer(true, true), protection: () => 'protected' });
	assert.equal(step(on, 'repo').state, 'done');
	assert.equal(step(on, 'protect').state, 'done');
	// No answer from GitHub is not a pass: the step stays unchecked, with its command.
	const blind = mergeOnGreen({ home, projectDir: dir, gh: () => ({ status: 1, stdout: '', stderr: 'HTTP 401' }), protection: () => null });
	assert.equal(step(blind, 'repo').state, 'not checked');
	assert.equal(step(blind, 'protect').state, 'not checked');
	const blindText = renderMergeOnGreen(blind).join('\n');
	assert.match(blindText, /gh api -X PATCH repos\/pat\/app/);
	// Each unchecked step says why and how to check again.
	assert.match(blindText, /not checked: [^\n]*gh auth login[^\n]*install project again/);
	assert.match(blindText, /private repo/, 'the Free-plan limit on a private repo');
	// No GitHub remote yet: the steps wait for the first push, with the repo left for the owner to name.
	const local = mergeOnGreen({ home, projectDir: project({ remote: null }), gh: repoAnswer(true, true), protection: () => 'protected' });
	assert.equal(step(local, 'repo').state, 'not checked');
	assert.match(renderMergeOnGreen(local).join('\n'), /repos\/<owner>\/<repo>/);
	assert.match(renderMergeOnGreen(local).join('\n'), /not checked: [^\n]*push the repo to GitHub first/);
});

// why: guards rule:standing-grants (the K61 security review: a URL whose path only mentions github.com named a repo,
// so status read another repo's settings)
test('the GitHub repo is read from the start of the remote URL only', async () => {
	const { slugOf } = await import('../scripts/safe-git.mjs');
	for (const [url, slug] of [['https://github.com/pat/app.git', 'pat/app'], ['https://x@github.com/pat/app', 'pat/app'], ['git@github.com:pat/app.git', 'pat/app'], ['ssh://git@github.com/pat/app/', 'pat/app']]) {
		assert.equal(slugOf(url), slug, url);
	}
	for (const url of ['https://evil.example/github.com/pat/app', 'https://github.com.evil.example/pat/app', 'https://github.com/../app', 'https://github.com/pat/..', 'file:///c/github.com/pat/app', '']) {
		assert.equal(slugOf(url), null, url);
	}
});

// why: guards rule:standing-grants
test('mergeOnGreen activates cloud-push from project-adapter.md when enabled and carries platform through to renderMergeOnGreen', () => {
	const home = homeWith(null);
	const dir = project({ onMain: true });
	const adp = path.join(dir, 'standards', 'project-adapter.md');
	fs.writeFileSync(adp, fs.readFileSync(adp, 'utf8') + '| A28 | Cloud push | K298 | cloud-push: enabled |\n');
	const res = mergeOnGreen({ home, projectDir: dir, gh: repoAnswer(true, true), protection: () => 'protected', platform: 'linux' });
	assert.ok(step(res, 'cloud-push'), 'cloud-push step activated from adapter row');
	assert.equal(res.platform, 'linux', 'mergeOnGreen returns its resolved platform');
	const rendered = renderMergeOnGreen(res).join('\n');
	assert.doesNotMatch(rendered, /PowerShell:/, 'renderMergeOnGreen inherits posix platform from result');
	const offDir = project({ onMain: true });
	const offRes = mergeOnGreen({ home, projectDir: offDir, gh: repoAnswer(true, true), protection: () => 'protected', platform: 'linux' });
	assert.equal(step(offRes, 'cloud-push'), undefined, 'control: cloud-push stays off when adapter omits it');
});

// why: catches a ready-list merge that runs the whole suite for each unit instead of only the tests mapped to the unit's own files, a warm agent continued on a stale head or sent a tester more than one unit ahead of its lane's builder, and a moved closeout cap (K405 K404 K407 U2-S3)
test('K405 K404 K407 lanes warm and merge-on-green enforce closeout caps and ready-list merges', async () => {
	// Each section runs on its own, so one failing section never hides the others; the faults are asserted once at the end.
	const faults = [];
	const soft = (label, fn) => {
		try { fn(); } catch (e) { if (e && e.code === 'ERR_ASSERTION') faults.push(`${label}: ${e.message}`); else throw e; }
	};
	const mod = await import('../scripts/merge-on-green.mjs');
	const warm = await import('../user/kit-tools/warm.mjs');
	// K407. Contract: readyMergePlan(ready, map) takes the ready list in merge order, [{ id, files: [...] }], and the affected-test map,
	// { <file>: [<test file>, ...] }. It returns one { unit, tests } per ready unit, in the same order, where tests holds the
	// sorted, de-duplicated tests the map names for that unit's own files and nothing else; a unit whose files map to no test
	// gets an empty list (never the whole suite).
	soft('K407 ready-list merge plan', () => {
		assert.equal(typeof mod.readyMergePlan, 'function', 'merge-on-green.mjs exports readyMergePlan(ready, map)');
		const map = {
			'src/a.mjs': ['tests/a.test.mjs', 'tests/shared.test.mjs'],
			'src/b.mjs': ['tests/b.test.mjs', 'tests/shared.test.mjs'],
			'src/c.mjs': ['tests/c.test.mjs'],
			'src/orphan.mjs': [],
		};
		const ready = [{ id: 'U2', files: ['src/b.mjs', 'src/a.mjs'] }, { id: 'U1', files: ['src/c.mjs'] }, { id: 'U3', files: ['src/orphan.mjs', 'src/unmapped.mjs'] }];
		const plan = mod.readyMergePlan(ready, map);
		assert.deepEqual(plan, [
			{ unit: 'U2', tests: ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/shared.test.mjs'] },
			{ unit: 'U1', tests: ['tests/c.test.mjs'] },
			{ unit: 'U3', tests: [] },
		]);
		assert.deepEqual(mod.readyMergePlan(ready, map), plan, 'repeat: the same ready list gives the same plan');
		assert.deepEqual(mod.readyMergePlan([], map), [], 'an empty ready list merges nothing');
	});
	// K404. The caps the warm hold reads: the reviewer closeout stays 315000 tokens and the worker 110000.
	soft('K404 closeout caps', () => {
		assert.equal(warm.CONTEXT_LIMITS.reviewerCloseout, 315000);
		assert.equal(warm.CONTEXT_LIMITS.worker, 110000);
	});
	// K405. Contract: warm.mjs exports warmContinue(agent, next, state), the rule for sending an open warm agent its next unit.
	//   agent = { role, lane, unit, tokens, head }: the open agent's role and lane, its last unit, its context size and the HEAD it last saw
	//   next  = { role, lane, unit }: the unit it would be sent
	//   state = { head, builderUnit }: the repo's HEAD now and the unit the lane's builder is on
	// It returns { ok: true }, or { ok: false, reason }. It holds the continue when: the role or lane differs from the agent's (reason names
	// "role" or "lane"); the agent is at or over CONTEXT_LIMITS.warm tokens (reason names "tokens"); the agent's head is not the current head
	// (reason names "stale head"); or a tester's next unit is more than 1 unit ahead of its lane's builder (reason names "one unit ahead").
	soft('K405 warm continue', () => {
		assert.equal(typeof warm.warmContinue, 'function', 'warm.mjs exports warmContinue(agent, next, state)');
		const HEAD = 'a'.repeat(40);
		const agent = { role: 'tester', lane: 'A', unit: 'U3', tokens: 100000, head: HEAD };
		const next = (over = {}) => ({ role: 'tester', lane: 'A', unit: 'U4', ...over });
		const state = (over = {}) => ({ head: HEAD, builderUnit: 'U3', ...over });
		const held = [];
		const expectOk = (what, a, n, s) => { const r = warm.warmContinue(a, n, s); if (!r || r.ok !== true) held.push(`${what}: ${JSON.stringify(r)}`); };
		const expectHold = (what, a, n, s, reason) => { const r = warm.warmContinue(a, n, s); if (!r || r.ok !== false || !reason.test(String(r.reason))) held.push(`${what}: ${JSON.stringify(r)}`); };
		expectOk('a same-lane tester one unit ahead of its builder', agent, next(), state());
		expectOk('a same-lane tester on its builder\'s own unit', agent, next({ unit: 'U3' }), state());
		expectOk('a same-lane tester behind its builder', agent, next({ unit: 'U2' }), state());
		expectHold('a same-lane tester two units ahead of its builder', agent, next({ unit: 'U5' }), state(), /one unit ahead/i);
		expectOk('control: the same two-unit gap once the builder has moved up', agent, next({ unit: 'U5' }), state({ builderUnit: 'U4' }));
		expectHold('a tester of another lane', agent, next({ lane: 'B' }), state(), /lane/i);
		expectHold('another role than the open agent\'s', agent, next({ role: 'builder' }), state(), /role/i);
		expectHold('a stale head (the agent last saw an older commit)', { ...agent, head: 'b'.repeat(40) }, next(), state(), /stale head/i);
		expectOk('control: the current head', { ...agent, head: HEAD }, next(), state());
		expectOk('an agent one token under the warm limit', { ...agent, tokens: warm.CONTEXT_LIMITS.warm - 1 }, next(), state());
		expectHold('an agent at the warm limit', { ...agent, tokens: warm.CONTEXT_LIMITS.warm }, next(), state(), /tokens/i);
		const first = warm.warmContinue(agent, next({ unit: 'U5' }), state());
		assert.deepEqual(held, [], 'the K405 continue rules');
		assert.deepEqual(warm.warmContinue(agent, next({ unit: 'U5' }), state()), first, 'repeat: the same continue gets the same answer');
	});
	// K298. The install-time cloud-push print stays where it is: mergeOnGreen still takes the cloudPush flag (K298 waits for B5B U1).
	soft('K298 mergeOnGreen kept', () => {
		assert.equal(typeof mod.mergeOnGreen, 'function');
	});
	assert.deepEqual(faults, []);
});

// why: catches readyMergePlan silently dropping unmapped units without flagging them or mergeOnGreen ignoring explicit cloudPush overrides
test('readyMergePlan flags unmapped units and mergeOnGreen respects explicit cloudPush true and false overrides', async () => {
	const mod = await import('../scripts/merge-on-green.mjs');
	assert.equal(typeof mod.readyMergePlan, 'function', 'merge-on-green exports readyMergePlan');
	const map = {
		'src/a.mjs': ['tests/a.test.mjs'],
		'src/empty.mjs': [],
	};
	const ready = [
		{ id: 'U1', files: ['src/a.mjs'] },
		{ id: 'U2', files: ['src/missing.mjs'] },
		{ id: 'U3', files: ['src/empty.mjs'] },
		{ id: 'U4', files: ['src/a.mjs', 'src/missing.mjs'] },
	];
	const plan = mod.readyMergePlan(ready, map);
	assert.equal(plan[0].unmapped, false, 'fully mapped unit is not flagged unmapped');
	assert.deepEqual(plan[0].unmappedFiles, []);
	assert.equal(plan[1].unmapped, true, 'unit with file absent from map is flagged unmapped');
	assert.deepEqual(plan[1].unmappedFiles, ['src/missing.mjs']);
	assert.equal(plan[2].unmapped, true, 'unit whose file maps to empty test list is flagged unmapped');
	assert.deepEqual(plan[2].unmappedFiles, ['src/empty.mjs']);
	assert.equal(plan[3].unmapped, true, 'unit with any unmapped file is flagged unmapped');
	assert.deepEqual(plan[3].unmappedFiles, ['src/missing.mjs']);
	const protoPlan = mod.readyMergePlan([{ id: 'U5', files: ['toString'] }], map);
	assert.equal(protoPlan[0].unmapped, true, 'prototype property name is treated as unmapped');
	assert.deepEqual(protoPlan[0].tests, []);

	// Explicit cloudPush: true adds cloud-push even when project-adapter omits it; cloudPush: false suppresses it even when enabled.
	const home = homeWith(null);
	const plainDir = project({ onMain: true });
	const forcedOn = mergeOnGreen({ home, projectDir: plainDir, gh: repoAnswer(true, true), protection: () => 'protected', cloudPush: true, platform: 'linux' });
	assert.ok(step(forcedOn, 'cloud-push'), 'cloudPush: true adds the cloud-push step');
	assert.equal(step(forcedOn, 'cloud-push').state, 'to do');
	const adp = path.join(plainDir, 'standards', 'project-adapter.md');
	fs.writeFileSync(adp, fs.readFileSync(adp, 'utf8') + '| A28 | Cloud push | K298 | cloud-push: enabled |\n');
	const forcedOff = mergeOnGreen({ home, projectDir: plainDir, gh: repoAnswer(true, true), protection: () => 'protected', cloudPush: false, platform: 'linux' });
	assert.equal(step(forcedOff, 'cloud-push'), undefined, 'cloudPush: false suppresses the cloud-push step');
});

// why: catches runSerialMergeQueue failing to cherry-pick disjoint commits in order on a real git repo
test('runSerialMergeQueue cherry-picks disjoint feature commits in order and reports merged SHAs', async () => {
	const { runSerialMergeQueue } = await import('../scripts/merge-on-green.mjs');
	assert.equal(typeof runSerialMergeQueue, 'function', 'merge-on-green.mjs must export runSerialMergeQueue');
	assert.equal(typeof runSerialMergeQueue, 'function', 'merge-on-green.mjs exports runSerialMergeQueue');

	const repoDir = kitTemp.makeTemp('mog-queue-ok-');
	g(repoDir, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n', 'utf8');
	g(repoDir, 'add', 'base.txt');
	g(repoDir, 'commit', '-q', '-m', 'chore: base');
	const baseSha = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', '-b', 'feat-1', baseSha);
	fs.writeFileSync(path.join(repoDir, 'a.txt'), 'alpha\n', 'utf8');
	g(repoDir, 'add', 'a.txt');
	g(repoDir, 'commit', '-q', '-m', 'feat: add a');
	const sha1 = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', '-b', 'feat-2', baseSha);
	fs.writeFileSync(path.join(repoDir, 'b.txt'), 'beta\n', 'utf8');
	g(repoDir, 'add', 'b.txt');
	g(repoDir, 'commit', '-q', '-m', 'feat: add b');
	const sha2 = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', 'main');
	const res = runSerialMergeQueue([sha1, sha2], { repoDir });
	assert.deepEqual(res, { ok: true, merged: [sha1, sha2], conflicted: null, aborted: false });
	assert.equal(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'alpha\n');
	assert.equal(fs.readFileSync(path.join(repoDir, 'b.txt'), 'utf8').replace(/\r\n/g, '\n'), 'beta\n');
});

// why: catches runSerialMergeQueue leaving a dirty cherry-pick state instead of aborting cleanly on conflict
test('runSerialMergeQueue aborts conflicting cherry-pick cleanly with no CHERRY_PICK_HEAD left behind', async () => {
	const { runSerialMergeQueue } = await import('../scripts/merge-on-green.mjs');
	assert.equal(typeof runSerialMergeQueue, 'function', 'merge-on-green.mjs must export runSerialMergeQueue');
	assert.equal(typeof runSerialMergeQueue, 'function', 'merge-on-green.mjs exports runSerialMergeQueue');

	const repoDir = kitTemp.makeTemp('mog-queue-conflict-');
	g(repoDir, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'line1\n', 'utf8');
	g(repoDir, 'add', 'shared.txt');
	g(repoDir, 'commit', '-q', '-m', 'chore: base');
	const baseSha = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', '-b', 'feat-1', baseSha);
	fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'from-feat-1\n', 'utf8');
	g(repoDir, 'add', 'shared.txt');
	g(repoDir, 'commit', '-q', '-m', 'feat: edit shared 1');
	const sha1 = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', '-b', 'feat-2', baseSha);
	fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'from-feat-2\n', 'utf8');
	g(repoDir, 'add', 'shared.txt');
	g(repoDir, 'commit', '-q', '-m', 'feat: edit shared 2');
	const conflictSha = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', 'main');
	const res = runSerialMergeQueue([sha1, conflictSha], { repoDir });
	assert.deepEqual(res, { ok: false, merged: [sha1], conflicted: conflictSha, aborted: true });
	assert.equal(g(repoDir, 'status', '--porcelain'), '', 'working tree must be clean after conflict abort');
	assert.equal(fs.existsSync(path.join(repoDir, '.git', 'CHERRY_PICK_HEAD')), false, 'CHERRY_PICK_HEAD must not remain');
});

// why: catches runSerialMergeQueue passing invalid or non-hex commit SHAs to git instead of rejecting fail-closed
test('runSerialMergeQueue rejects invalid and non-hex commit SHAs fail-closed without executing git', async () => {
	const { runSerialMergeQueue } = await import('../scripts/merge-on-green.mjs');
	assert.equal(typeof runSerialMergeQueue, 'function', 'merge-on-green.mjs must export runSerialMergeQueue');
	assert.equal(typeof runSerialMergeQueue, 'function', 'merge-on-green.mjs exports runSerialMergeQueue');

	const nonGitDir = kitTemp.makeTemp('mog-queue-invalid-');
	for (const badCommits of [['not-a-sha'], ['--exec=evil'], ['zzzzzzzz'], ['a'.repeat(40), '../bad']]) {
		const res = runSerialMergeQueue(badCommits, { repoDir: nonGitDir });
		assert.equal(res.ok, false, `must reject invalid SHA list: ${JSON.stringify(badCommits)}`);
		assert.deepEqual(res.merged, []);
		assert.equal(res.aborted, false);
	}
});

// why: catches runSerialMergeQueue invoking git on bad SHAs, omitting hook/gpg flags, or using cherry-pick --abort instead of reset --merge prePickHead
test('runSerialMergeQueue recording git stub proves zero git calls on bad SHAs, safe flags, and reset --merge on conflict', async () => {
	const { runSerialMergeQueue } = await import('../scripts/merge-on-green.mjs');
	assert.equal(typeof runSerialMergeQueue, 'function', 'merge-on-green.mjs must export runSerialMergeQueue');
	const dir = kitTemp.makeTemp('mog-queue-stub-');
	const sha1 = '1'.repeat(40);
	const sha2 = '2'.repeat(40);
	const head0 = 'a'.repeat(40);
	const head1 = 'b'.repeat(40);

	// Invalid SHA must not invoke git at all.
	const badCalls = [];
	const badStub = (repoDir, ...args) => {
		badCalls.push(args);
		return { status: 0, stdout: '', stderr: '' };
	};
	const badRes = runSerialMergeQueue([sha1, '--exec=pwn'], { repoDir: dir, git: badStub });
	assert.equal(badRes.ok, false);
	assert.equal(badCalls.length, 0, 'invalid SHA must reject before any git call');

	// Conflict on second commit must undo only the second pick with reset --merge <head1>, never cherry-pick --abort.
	const calls = [];
	let currentHead = head0;
	const stub = (repoDir, ...args) => {
		calls.push(args);
		if (args[0] === 'rev-parse' && args[1] === '--git-path') {
			return { status: 0, stdout: `.git/${args[2]}\n`, stderr: '' };
		}
		if (args[0] === 'config' && args[1] === '--get') {
			return { status: 0, stdout: 'user@example.test\n', stderr: '' };
		}
		if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'HEAD') {
			return { status: 0, stdout: `${currentHead}\n`, stderr: '' };
		}
		if (args.includes('cherry-pick') && args.includes(sha1)) {
			currentHead = head1;
			return { status: 0, stdout: '', stderr: '' };
		}
		if (args.includes('cherry-pick') && args.includes(sha2)) {
			return { status: 1, stdout: '', stderr: 'conflict' };
		}
		if (args.includes('reset') && args.includes('--merge') && args.includes(head1)) {
			return { status: 0, stdout: '', stderr: '' };
		}
		return { status: 1, stdout: '', stderr: `unexpected git call: ${args.join(' ')}` };
	};
	const res = runSerialMergeQueue([sha1, sha2], { repoDir: dir, git: stub });
	assert.deepEqual(res, { ok: false, merged: [sha1], conflicted: sha2, aborted: true });
	const pickCalls = calls.filter((a) => a.includes('cherry-pick'));
	assert.equal(pickCalls.length, 2, 'two cherry-pick attempts recorded');
	for (const c of pickCalls) {
		assert.ok(c.some((arg) => arg.startsWith('core.hooksPath=')), 'hooks disabled on cherry-pick');
		assert.ok(c.includes('commit.gpgsign=false'), 'gpgsign disabled on cherry-pick');
		assert.ok(!c.includes('--abort'), 'must never call cherry-pick --abort');
	}
	const resetCalls = calls.filter((a) => a.includes('reset') && a.includes('--merge'));
	assert.equal(resetCalls.length, 1, 'conflict triggers git reset --merge');
	assert.equal(resetCalls[0][resetCalls[0].length - 1], head1, 'reset --merge targets prePickHead of the conflicting pick');
});

// why: catches runSerialMergeQueue disturbing an already-open cherry-pick, sequencer, revert, merge, or rebase state
test('runSerialMergeQueue refuses when any open git sequence, merge, revert, or rebase state exists and preserves prior picks on conflict', async () => {
	const { runSerialMergeQueue } = await import('../scripts/merge-on-green.mjs');
	assert.equal(typeof runSerialMergeQueue, 'function', 'merge-on-green.mjs must export runSerialMergeQueue');
	const repoDir = kitTemp.makeTemp('mog-queue-open-');
	g(repoDir, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(repoDir, 'file.txt'), 'base\n', 'utf8');
	g(repoDir, 'add', 'file.txt');
	g(repoDir, 'commit', '-q', '-m', 'chore: base');
	const baseSha = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', '-b', 'feat-1', baseSha);
	fs.writeFileSync(path.join(repoDir, 'file.txt'), 'feat-1\n', 'utf8');
	g(repoDir, 'add', 'file.txt');
	g(repoDir, 'commit', '-q', '-m', 'feat: 1');
	const sha1 = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', '-b', 'feat-2', baseSha);
	fs.writeFileSync(path.join(repoDir, 'file.txt'), 'feat-2\n', 'utf8');
	g(repoDir, 'add', 'file.txt');
	g(repoDir, 'commit', '-q', '-m', 'feat: 2');
	const sha2 = g(repoDir, 'rev-parse', 'HEAD');

	g(repoDir, 'checkout', '-q', 'main');
	const gitDir = path.join(repoDir, '.git');
	const markers = [
		['CHERRY_PICK_HEAD', 'file'],
		['sequencer', 'dir'],
		['REVERT_HEAD', 'file'],
		['MERGE_HEAD', 'file'],
		['rebase-merge', 'dir'],
		['rebase-apply', 'dir'],
	];
	for (const [name, kind] of markers) {
		const target = path.join(gitDir, name);
		if (kind === 'dir') fs.mkdirSync(target, { recursive: true });
		else fs.writeFileSync(target, `${sha1}\n`, 'utf8');
		const res = runSerialMergeQueue([sha1], { repoDir });
		assert.deepEqual(res, { ok: false, merged: [], conflicted: null, aborted: false }, `must refuse when ${name} exists`);
		assert.equal(fs.existsSync(target), true, `${name} must not be deleted or aborted by the queue`);
		assert.equal(g(repoDir, 'rev-parse', 'HEAD'), baseSha, `HEAD unchanged when ${name} blocks queue`);
		fs.rmSync(target, { recursive: true, force: true });
	}

	// Control: once clear, sha1 merges and conflicting sha2 is undone via reset --merge leaving sha1 committed.
	const conflictRes = runSerialMergeQueue([sha1, sha2], { repoDir });
	assert.deepEqual(conflictRes, { ok: false, merged: [sha1], conflicted: sha2, aborted: true });
	assert.equal(fs.readFileSync(path.join(repoDir, 'file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'feat-1\n');
	assert.equal(fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD')), false);
});
