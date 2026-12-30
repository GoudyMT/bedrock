// The kit's own CI workflows, read as GitHub reads them. pin: 1 (GitHub runs these lines)
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const read = (f) => fs.readFileSync(path.resolve(f), 'utf8');
// A job's text: from its "  <name>:" line to the next job.
const job = (text, name) => text.split(new RegExp(`^  ${name}:$`, 'm'))[1].split(/^  [a-z-]+:$/m)[0];
// A step's text: from its name to the next step.
const step = (text, name) => text.split(`- name: ${name}\n`)[1].split(/\n\s+- (?:name|uses):/)[0];

// K128 (build 17): a PR could change the script that judges it, since every gate but the recall gate ran from the PR's
// own tree. Each judging step now runs the base commit's copy, unpacked before it in the same job, and says so when the
// base has none.
// The build 17 sweep: PR code that ran before the unpack could plant a replace ref, so git archive handed back the PR's
// own blob as the base's (or swap the unpacked copy, or the tools on the path); the build record still ran the PR's copy;
// and a check that only looked for the base path anywhere in the step passed a step that named it in a message. Each
// judging step now comes before any step that runs the PR's code, the unpack ignores replace refs, and every node line
// in it runs a copy set from the base.
// why: guards rule:outward-acts (a PR that rewrites its own gate merges unchecked)
test('every step that judges a PR runs the base commit\'s copy of its script, before any of the PR\'s code runs', () => {
	const ci = read('.github/workflows/ci.yml');
	const body = read('.github/workflows/pr-body.yml');
	assert.match(ci, /^  static:$/m, 'ci.yml has the static job that holds the content checks');
	const judged = [
		[job(ci, 'test-check'), 'Test check'],
		[job(ci, 'static'), 'Unit check backstop'],
		// Build 23: the spawn check holds every installed launch of a bare program name to node's own folder.
		[job(ci, 'unit-tests'), 'Spawn check'],
		[job(ci, 'windows-tests'), 'Test check, Windows part'],
		[job(ci, 'static'), 'Branch and commit names'],
		[job(ci, 'static'), 'Secret scan'],
		[job(ci, 'static'), 'Build record'],
		// K135 (build 18): the six content checks ran the PR's own copies, so a PR could switch off the check of its content.
		[job(ci, 'static'), 'Scrub'],
		[job(ci, 'static'), 'Word check'],
		[job(ci, 'static'), 'Project map'],
		[job(ci, 'static'), 'Rule map is fresh'],
		[job(ci, 'static'), 'Link scan'],
		[job(ci, 'static'), 'Build is fresh'],
		[job(body, 'pr-body'), 'PR body audit'],
		[job(body, 'pr-body'), 'The fix lines match the build record'],
	];
	// What may run before a judge: the checkout, node, git settings, a step that only fails the job, the unpack, a judge.
	const safe = new Set(['Prepare git identity', 'Prepare the shell and git identity', 'PR main ref parity', 'Every test job passed', 'The install check passed or was not owed', "The base commit's scripts", ...judged.map(([, n]) => n)]);
	for (const [text, name] of judged) {
		const at = text.indexOf(`- name: ${name}\n`);
		const unpack = text.indexOf("- name: The base commit's scripts\n");
		assert.ok(unpack >= 0 && unpack < at, `${name}: no base unpacked before it`);
		const u = step(text, "The base commit's scripts");
		// PR 53's first run: Git for Windows' tar read "D:" in the temp path as a remote host, so it gets the path in its
		// own form (cygpath, where there is one).
		assert.match(u, /B="\$RUNNER_TEMP\/base"; command -v cygpath > \/dev\/null && B="\$\(cygpath -u "\$B"\)"/); // pin: 1 (GitHub runs it)
		// K135: kit.mjs, which scrub and build run, loads the launcher from user/kit-tools, so the base copy carries user/.
		assert.match(u, /git archive "\$BASE_SHA" scripts project tests user \| tar -x -C "\$B"/); // pin: 1 (GitHub runs these lines)
		assert.match(u, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/); // pin: 1 (GitHub reads it)
		assert.match(u, /GIT_NO_REPLACE_OBJECTS: '1'/, `${name}: the unpack reads replace refs`);
		for (const [, kind, what] of text.slice(0, at).matchAll(/^\s+- (name|uses|run): (.+)$/gm)) {
			if (kind === 'uses') assert.match(what, /^actions\/(checkout|setup-node)@/, `${name}: ${what} runs before it`);
			else if (kind === 'run') assert.match(what, /^git config /, `${name}: ${what} runs before it`);
			else assert.ok(safe.has(what), `${name}: the step "${what}" runs before it`);
		}
		const run = step(text, name);
		assert.ok(run.includes('the base has no '), `${name} does not say when the base has no copy`);
		// The audits read the project's settings and the canary phrase from PR_BASE (the build 17 sweep).
		if (name === 'PR body audit') assert.match(run, /PR_BASE: origin\/\$\{\{ github\.base_ref \}\}/);
		// Every node line runs a script named by a variable set from the base copy (the PR's copy only in the fallback),
		// or the base's pr-scope.mjs; node -e runs no file.
		const lines = run.split('\n').filter((l) => /\bnode\s/.test(l) && !/^\s*#/.test(l) && !/\bnode -e\b/.test(l));
		assert.ok(lines.length > 0, `${name} runs nothing`);
		for (const l of lines) {
			if (l.includes('node "$RUNNER_TEMP/pr-scope.mjs"')) { assert.match(run, /git show "\$PR_BASE:scripts\/pr-scope\.mjs" > "\$RUNNER_TEMP\/pr-scope\.mjs"/); continue; } // pin: 1 (GitHub runs it)
			const m = /\bnode\s+"\$(\w+)/.exec(l);
			assert.ok(m, `${name} runs a script by its own path: ${l.trim()}`);
			assert.match(run, new RegExp(`(^|[\\s;])${m[1]}="\\$RUNNER_TEMP/base[/"]`), `${name}: $${m[1]} is not set from the base copy`);
		}
	}
});

// S1 (the build 23b sweep): a cloud build thread pushes its feature branch with no pre-push hook, and the PR's scans
// come only once a PR is open, so a pushed secret was public until then. Every push to a branch other than main runs
// main's copies of the secret scan and the name check, before any of the branch's own code.
// why: guards rule:security-standards (a cloud push that skips the PC's secret scan and name check)
test('every feature-branch push runs main\'s secret scan and name check (S1)', () => {
	assert.ok(fs.existsSync(path.resolve('.github/workflows/branch-push.yml')), 'a workflow runs on each branch push');
	const flow = read('.github/workflows/branch-push.yml');
	assert.match(flow, /^on:\n  push:\n    branches-ignore: \[main\]$/m);
	assert.match(flow, /^permissions:\n  contents: read$/m);
	const unpack = step(flow, "Main's scripts");
	assert.match(unpack, /git archive origin\/main project\/\.claude/);
	for (const name of ['Secret scan', 'Branch and commit names']) {
		const s = step(flow, name);
		assert.ok(flow.indexOf(`- name: ${name}`) > flow.indexOf("- name: Main's scripts"), `${name} runs after the unpack`);
		for (const line of s.split('\n').filter((l) => /\bnode\b/.test(l))) assert.match(line, /node "\$RUNNER_TEMP\/main\/project\/\.claude\//, line);
	}
	// The commit review: a net diff misses a key added and then removed, which the push still sent, so every commit of
	// the branch past main is read one by one, by the push mode.
	assert.match(step(flow, 'Secret scan'), /secret-shapes\.mjs" --push\b/);
	assert.match(step(flow, 'Secret scan'), /git rev-parse origin\/main/);
	// The branch carries this file, so a change to it shows: it is held to main's copy once main has one.
	assert.match(step(flow, 'Same check as main'), /git diff --quiet origin\/main HEAD -- \.github\/workflows\/branch-push\.yml/); // pin: 1 (GitHub runs this line)
	// pin: 1 (GitHub runs this line)
	assert.match(step(flow, 'Branch and commit names'), /name-check\.mjs" branch "\$GITHUB_REF_NAME"/);
});

// E-3 (build 1 U1): the base commit's copy of a check judges the PR first, and the PR's own copy runs too, so a PR that
// weakens a script is held by whichever copy sees it. Each PR-copy twin runs only on a pull request, and the test check's
// twin leaves when the base has no copy (the base's step already ran the PR's).
// why: guards rule:outward-acts (a PR that weakens a check hides behind the base copy, or skips its own copy)
test('ci.yml runs the base commit\'s copy and the PR\'s own copy of each judging script (E-3)', () => {
	const ci = read('.github/workflows/ci.yml');
	const tc = job(ci, 'test-check');
	assert.ok(tc.indexOf('- name: Test check\n') >= 0 && tc.indexOf('- name: Test check\n') < tc.indexOf("- name: Test check, the PR's own copy\n"), 'the test check runs the base copy first');
	assert.match(step(tc, 'Test check'), /G="\$RUNNER_TEMP\/base"; \[ -f "\$G\/scripts\/test-check\.mjs" \]/);
	const own = step(tc, "Test check, the PR's own copy");
	assert.match(own, /node scripts\/test-check\.mjs "\$BASE_SHA" --strict/, 'the PR\'s copy runs from the head tree');
	assert.match(own, /\[ -f "\$RUNNER_TEMP\/base\/scripts\/test-check\.mjs" \] \|\| \{[^}]*exit 0; \}/, 'with no base copy the twin leaves');
	const st = job(ci, 'static');
	const twins = [["Scrub, the PR's own copy", /KIT_CHECK_ROOT=\. node scripts\/kit\.mjs scrub/], ["Word check, the PR's own copy", /node scripts\/word-check\.mjs \./], ["Build is fresh, the PR's own copy", /KIT_CHECK_ROOT=\. node scripts\/kit\.mjs build/]];
	for (const [name, runs] of twins) {
		const s = step(st, name);
		assert.match(s, /if: \$\{\{ !cancelled\(\) && github\.event_name == 'pull_request' \}\}/, `${name}: runs on a pull request only`);
		assert.match(s, runs, `${name}: runs the PR's own script`);
	}
	// Control: the base-copy steps these twins pair with still run the base's script, not the PR's.
	assert.match(step(st, 'Scrub'), /K="\$RUNNER_TEMP\/base\/scripts\/kit\.mjs"/);
	assert.match(step(st, 'Word check'), /W="\$RUNNER_TEMP\/base\/scripts\/word-check\.mjs"/);
	// The test integrity job has no PR-copy twin on purpose, and its copy is the base's.
	assert.match(step(job(ci, 'test-integrity'), "Test integrity, the base commit's copy"), /G="\$RUNNER_TEMP\/base"; \[ -f "\$G\/scripts\/test-integrity\.mjs" \]/);
});

// C2 (build 1 U1 check round 1): the PR's own copies run PR code, which could swap the unpacked base copy or the tools, so in
// the static job every PR-copy step comes after every base-copy step, the recall gate and the workflow lint, and the
// base-copy fault report comes last.
// why: pin: the static job runs every base-copy step before every PR-copy step and the lint (C2)
test('in the static job every PR-copy step runs after every base-copy step and the lint, and the fault report is last (C2)', () => {
	const st = job(read('.github/workflows/ci.yml'), 'static');
	const at = (name) => { const i = st.indexOf(`- name: ${name}\n`); assert.ok(i >= 0, `${name}: no such step`); return i; };
	const base = ["The base commit's scripts", 'Branch and commit names', 'Secret scan', 'Build record', 'Scrub', 'Word check', 'Project map', 'Rule map is fresh', 'Link scan', 'Build is fresh', 'Workflow lint', 'Rule changes carry a passing recall score'];
	const own = ["Scrub, the PR's own copy", "Word check, the PR's own copy", "Build is fresh, the PR's own copy"];
	const firstOwn = Math.min(...own.map(at));
	for (const name of base) assert.ok(at(name) < firstOwn, `${name} runs before the first PR-copy step`);
	assert.ok(at('Base-copy faults') > Math.max(...own.map(at)), 'the fault report comes after every PR-copy step');
	assert.equal(st.lastIndexOf('\n      - name: '), st.indexOf('\n      - name: Base-copy faults\n'), 'the fault report is the last step of the job');
	assert.match(step(st, 'Base-copy faults'), /if: \$\{\{ always\(\) \}\}/, 'the report runs even when a step failed');
});

// E-2 (build 1 U1): a PR that changes a workflow or the holds file needs the owner's label. The guard runs from the base
// branch (pull_request_target), never checks out or runs the PR's code, and holds a read-only token.
// why: guards rule:outward-acts (a PR edits the workflow that judges it, or the holds file, with no owner label)
test('workflow-guard.yml judges workflow and holds changes from the base branch with the owner label only (E-2)', () => {
	assert.ok(fs.existsSync(path.resolve('.github/workflows/workflow-guard.yml')), 'workflow-guard.yml exists');
	const g = read('.github/workflows/workflow-guard.yml');
	assert.match(g, /^on:\n  pull_request_target:\n    branches: \[main\]\n    types: \[opened, synchronize, reopened, labeled, unlabeled\]$/m); // pin: 1 (GitHub reads these lines)
	// actions: read lets the guard list its own earlier runs for the same-repo push carry-over (#225-C4); every scope is read-only.
	assert.match(g, /^permissions:\n  contents: read\n  pull-requests: read\n  actions: read$/m, 'the token reads only');
	assert.doesNotMatch(g, /actions\/checkout|setup-node|^\s+ref:|\bnpm /m, 'the PR\'s code is never checked out or run');
	assert.ok(g.includes("grep -E '^(\\.github/workflows/|user/kit-hooks/holds\\.json$)'"), 'the protected paths are workflows and the holds file');
	assert.ok(g.includes('[ "$ACTION" = "labeled" ] && [ "$LABEL" = "owner-approved" ]'), 'the owner-approved label event is the one that applies the approval (a same-repo push carries it over only for record files)');
	assert.ok(g.includes('[ "$SENDER" = "$OWNER" ]'), 'the label must come from the repository owner');
	assert.ok(g.includes('[ "$now" = "$HEAD" ]'), 'the label counts only for the head it was applied to');
	assert.match(g, /exit 1\s*$/, 'any other event with a protected path changed fails');
});

// O2 (build 1 U1, owner-ratified): the model table is read by the base commit's copy at $RUNNER_TEMP/base, so a PR cannot
// edit the table it is checked against; the hold check blocks with no `|| echo` to soften it; and kit-tests gates on the
// test check and its all-slices job.
// why: guards rule:outward-acts (a PR edits the model table it is checked against, or a failing hold check passes)
test('ci.yml checks the model table from the base copy, blocks on the hold check, and gates kit-tests on test-check (O2)', () => {
	const ci = read('.github/workflows/ci.yml');
	const u = job(ci, 'unit-tests');
	const model = step(u, 'Model table check');
	assert.match(model, /M="\$RUNNER_TEMP\/base\/user\/kit-tools\/model-table\.mjs"/);
	assert.match(model, /node "\$M" check \./, 'the base copy reads the PR\'s tree');
	assert.match(model, /the base has no model-table\.mjs: this run's copy runs/); // pin: 1 (the step prints it)
	assert.ok(u.indexOf("- name: The base commit's scripts\n") < u.indexOf('- name: Model table check\n'), 'the base is unpacked before the table check');
	const hold = step(u, 'Hold check');
	assert.match(hold, /H="\$RUNNER_TEMP\/base\/user\/kit-tools\/hold-check\.mjs"/);
	assert.match(hold, /node "\$H" \./);
	assert.doesNotMatch(hold, /\|\|\s*echo|continue-on-error/, 'a failing hold check fails the job');
	const kt = job(ci, 'kit-tests');
	const needs = /^    needs: \[([^\]]*)\]$/m.exec(kt)[1].split(',').map((s) => s.trim());
	for (const n of ['test-check', 'test-check-all', 'static', 'test-integrity']) assert.ok(needs.includes(n), `kit-tests needs ${n}`);
	assert.match(kt, /\(needs\.test-check\.result != 'success' && needs\.test-check\.result != 'skipped'\) \|\| \(needs\.test-check-all\.result != 'success' && needs\.test-check-all\.result != 'skipped'\)/); // pin: 1 (GitHub evaluates it)
});

// why: guard proof: it catches a PR that rewrites scripts/test-run.mjs, the runner CI runs from the PR tree, passing the guard unlabeled (sweep S2F1)
test('workflow-guard fails a PR that changes scripts/test-run.mjs with no owner label event', async () => {
	const { spawnSync } = await import('node:child_process');
	assert.ok(fs.existsSync(path.resolve('.github/workflows/workflow-guard.yml')), 'workflow-guard.yml exists');
	const g = read('.github/workflows/workflow-guard.yml');
	const lines = g.split('\n');
	const at = lines.findIndex((l) => l === '        run: |');
	const script = lines.slice(at + 1).map((l) => l.slice(10)).join('\n');
	const dir = kitTemp.makeTemp('guard-s2f1-');
	fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/bash\ncase "$*" in\n *"/files"*) printf \'%s\\n\' "$STUB_ROWS" ;;\n *"/git/trees/"*) printf \'OK\\n%s\\n\' "$STUB_TREE_SYMLINKS" | sed \'/^$/d\' ;;\n *"/tarball/"*) [ -f "$PWD/stub-main.tgz" ] || git -C "' + path.resolve('.').replace(/\\/g, '/') + '" archive --format=tar.gz --prefix=repo/ HEAD > "$PWD/stub-main.tgz"; cat "$PWD/stub-main.tgz" ;;\n *) printf \'%s\\n\' "$STUB_NOW" ;;\nesac\n', { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), script);
	const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'o/r', PR: '5', CHANGED: '1', ACTION: 'synchronize', LABEL: '', HEAD: 'aaa', SENDER: 'dev', OWNER: 'owner', STUB_ROWS: 'F scripts/test-run.mjs', STUB_NOW: 'aaa' };
	const r = spawnSync('bash', ['run.sh'], { cwd: dir, env, encoding: 'utf8' });
	assert.equal(r.status, 1, `the runner is a protected path: ${r.stdout}${r.stderr}`);
	assert.match(r.stdout, /scripts\/test-run\.mjs/, 'the protected path is named');
	const ok = spawnSync('bash', ['run.sh'], { cwd: dir, env: { ...env, STUB_ROWS: 'F docs/guide.md' }, encoding: 'utf8' });
	assert.equal(ok.status, 0, `a file outside the protected paths still passes: ${ok.stdout}${ok.stderr}`);
	const symDoc = spawnSync('bash', ['run.sh'], { cwd: dir, env: { ...env, STUB_ROWS: 'F docs/guide.md', STUB_TREE_SYMLINKS: 'S docs/guide.md' }, encoding: 'utf8' });
	assert.equal(symDoc.status, 1, `120000 symlink at docs/guide.md must classify CRITICAL in CI: ${symDoc.stdout}${symDoc.stderr}`);
});

// why: guard proof: it catches a PR that rewrites project/.claude/kit-temp.cjs or protected hook files (.githooks/*, user/kit-hooks/*.cjs, project/.claude/*.cjs) passing the guard unlabeled (sweep SE-C1, #214 Part 1)
test('workflow-guard fails a PR that changes project/.claude/kit-temp.cjs with no owner label event', async () => {
	const { spawnSync } = await import('node:child_process');
	assert.ok(fs.existsSync(path.resolve('.github/workflows/workflow-guard.yml')), 'workflow-guard.yml exists');
	const g = read('.github/workflows/workflow-guard.yml').replace(/\r\n/g, '\n');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const lines = g.split('\n');
	const at = lines.findIndex((l) => l === '        run: |');
	const dir = kitTemp.makeTemp('guard-sec1-');
	const repoPosix = path.resolve('.').replace(/\\/g, '/');
	fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/bash\ncase "$*" in\n *"/files"*) printf \'%s\\n\' "$STUB_ROWS" ;;\n *"/git/trees/"*) printf \'OK\\n%s\\n\' "$STUB_TREE_SYMLINKS" | sed \'/^$/d\' ;;\n *"/contents/"*) p="${2#*contents/}"; p="${p%%\\?*}"; if [ -f "' + repoPosix + '/$p" ]; then printf \'FILE\\t%s\\n\' "$(base64 "' + repoPosix + '/$p" | tr -d \'\\r\\n\')"; else printf \'REMOVED\\t\\n\'; fi ;;\n *"/tarball/"*) [ -f "$PWD/stub-main.tgz" ] || git -C "' + repoPosix + '" archive --format=tar.gz --prefix=repo/ HEAD > "$PWD/stub-main.tgz"; cat "$PWD/stub-main.tgz" ;;\n *) printf \'%s\\n\' "$STUB_NOW" ;;\nesac\n', { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), lines.slice(at + 1).map((l) => l.slice(10)).join('\n'));
	const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'o/r', PR: '5', CHANGED: '1', ACTION: 'synchronize', LABEL: '', HEAD: 'aaa', SENDER: 'dev', OWNER: 'owner', STUB_ROWS: 'F project/.claude/kit-temp.cjs', STUB_NOW: 'aaa' };
	const run = (rows, over = {}) => spawnSync(bash, ['run.sh'], { cwd: dir, env: { ...env, ...over, STUB_ROWS: rows }, encoding: 'utf8' });
	const r = run('F project/.claude/kit-temp.cjs');
	assert.equal(r.status, 1, `the runner's temp module is a protected path: ${r.stdout}${r.stderr}`);
	assert.match(r.stdout, /project\/\.claude\/kit-temp\.cjs/, 'the protected path is named');
	const ok = run('F docs/other.md');
	assert.equal(ok.status, 0, `a neighbouring file still passes: ${ok.stdout}${ok.stderr}`);
	for (const p of ['.githooks/pre-push', 'user/kit-hooks/agent-model.cjs', 'project/.claude/owner-proof.cjs']) {
		const editRes = run(`F ${p}`);
		assert.equal(editRes.status, 1, `unlabeled edit to ${p} must exit 1: ${editRes.stdout}${editRes.stderr}`);
		assert.ok(editRes.stdout.includes(p), `unlabeled edit output must name ${p}: ${editRes.stdout}`);
		const renameRes = run(`F docs/moved.txt\nP ${p}`);
		assert.equal(renameRes.status, 1, `unlabeled rename from ${p} must exit 1: ${renameRes.stdout}${renameRes.stderr}`);
		assert.ok(renameRes.stdout.includes(p), `unlabeled rename output must name ${p}: ${renameRes.stdout}`);
		const approvedRes = run(`F ${p}`, { ACTION: 'labeled', LABEL: 'owner-approved', SENDER: 'owner' });
		assert.equal(approvedRes.status, 0, `owner-approved label on current head for ${p} must exit 0: ${approvedRes.stdout}${approvedRes.stderr}`);
	}
	assert.equal(run('F reports/summary.md').status, 0, 'allowlisted reports/summary.md passes unlabeled');
});

// why: pin: the shipped branch rule requires exactly the one gate check, not the workflow guard (sweep SE-C2)
// planted: {"file":"project/.claude/kit/branch-protection.json","was":"\"contexts\": [\"<the CI gate check name, adapter A26>\"]","to":"\"contexts\": [\"<the CI gate check name, adapter A26>\", \"guard\"]"}
test('the shipped branch-protection.json requires exactly the one gate check, not the workflow guard', () => {
	const rule = JSON.parse(read('project/.claude/kit/branch-protection.json'));
	assert.deepEqual(rule.required_status_checks.contexts, ['<the CI gate check name, adapter A26>']);
});

// why: pin: the guard job name is unique among all jobs, so no other check can satisfy it (sweep S2F3, SE-C3)
test('the guard job has a unique name that no other job in .github/workflows carries', () => {
	// Comments are dropped first, so a commented job or `jobs: # c` cannot hide a name; a name that is an expression
	// cannot be compared, so it throws.
	const jobNames = (file, text) => {
		const body = text.split('\n').map((l) => l.replace(/(^|\s)#.*$/, '')).join('\n').split(/^jobs:[ \t]*$/m)[1] || '';
		const out = [];
		for (const m of body.matchAll(/^  ([A-Za-z0-9_-]+):[ \t]*\n((?:    .*\n|\n)*)/gm)) {
			const nm = /^    name:[ \t]*["']?([^"'\n]+?)["']?[ \t]*$/m.exec(m[2]);
			if (nm && nm[1].includes('${{')) throw new Error(`${file}: job ${m[1]} has an expression name`);
			out.push({ file, id: m[1], name: nm ? nm[1] : m[1] });
		}
		return out;
	};
	const dup = (t) => { const j = jobNames('x.yml', t); return j.length !== new Set(j.map((x) => x.name)).size; };
	assert.equal(dup('jobs:\n  a:\n    name: Same\n  b:\n    name: Same\n'), true, 'a plain duplicate is caught');
	assert.equal(dup('jobs:\n  a:\n    name: One\n  b:\n    name: Two\n'), false, 'distinct names pass');
	assert.equal(dup('jobs: # c\n  a:\n    name: Same\n  b:\n    name: Same\n'), true, 'jobs: with a comment is read');
	assert.equal(dup('jobs:\n  a:\n    name: Same # c\n  b:\n    name: Same\n'), true, 'a comment after a name is stripped');
	assert.throws(() => jobNames('x.yml', 'jobs:\n  a:\n    name: ${{ matrix.n }}\n'), /expression name/, 'an expression name is refused');
	const dir = path.resolve('.github/workflows');
	const jobs = [];
	for (const f of fs.readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) jobs.push(...jobNames(f, fs.readFileSync(path.join(dir, f), 'utf8')));
	const guard = jobs.find((j) => j.file === 'workflow-guard.yml');
	assert.ok(guard, 'the guard job is found');
	assert.notEqual(guard.name, 'guard', 'the check name is not the bare id');
	assert.notEqual(guard.name, guard.id, 'the guard job sets its own name');
	const same = jobs.filter((j) => j.name === guard.name || j.id === guard.name);
	assert.equal(same.length, 1, `only the guard carries ${guard.name}: ${JSON.stringify(same)}`);
});

// why: guard proof: it catches a PR that changes an unrelated script skipping the base build freshness check (sweep S2F4)
test('Build is fresh skips only when scripts/kit.mjs or a module it imports changed', async () => {
	const { spawnSync } = await import('node:child_process');
	const t = step(job(read('.github/workflows/ci.yml'), 'static'), 'Build is fresh');
	const lines = t.split('\n');
	const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
	const indent = lines[at].match(/^\s*/)[0].length + 2;
	const script = lines.slice(at + 1).map((l) => l.slice(indent)).join('\n');
	const mk = (changed) => {
		const dir = kitTemp.makeTemp('fresh-s2f4-');
		const sh = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
		sh('init', '-q', '-b', 'main');
		sh('config', 'user.email', 'a@b.c');
		sh('config', 'user.name', 'n');
		fs.mkdirSync(path.join(dir, 'scripts'));
		fs.writeFileSync(path.join(dir, 'scripts/kit.mjs'), "import './helper.mjs';\nconsole.log('BUILD RAN');\n");
		fs.writeFileSync(path.join(dir, 'scripts/helper.mjs'), 'export const a = 1;\n');
		fs.writeFileSync(path.join(dir, 'scripts/other.mjs'), 'export const b = 1;\n');
		sh('add', '-A');
		sh('commit', '-q', '-m', 'base');
		const base = sh('rev-parse', 'HEAD').stdout.trim();
		fs.writeFileSync(path.join(dir, changed), 'export const c = 2;\n');
		sh('add', '-A');
		sh('commit', '-q', '-m', 'change');
		return spawnSync('bash', ['-c', script], { cwd: dir, env: { ...process.env, BASE_SHA: base, RUNNER_TEMP: path.join(dir, 'tmp') }, encoding: 'utf8' });
	};
	const unrelated = mk('scripts/other.mjs');
	assert.match(unrelated.stdout, /BUILD RAN/, `a script kit.mjs does not import leaves the base build check running: ${unrelated.stdout}${unrelated.stderr}`);
	const imported = mk('scripts/helper.mjs');
	assert.match(imported.stdout, /this PR changes scripts\//, `an imported module skips it: ${imported.stdout}${imported.stderr}`);
	assert.doesNotMatch(imported.stdout, /BUILD RAN/);
});

// why: guard proof: it catches a guard-path test that only greps substrings, so a guard that exits 0 early or has a job-level permission passes (sweep S8F1)
test('workflow-guard run block exits as the owner label rules say, under bash with a stub gh', async () => {
	const { spawnSync } = await import('node:child_process');
	assert.ok(fs.existsSync(path.resolve('.github/workflows/workflow-guard.yml')), 'workflow-guard.yml exists');
	const g = read('.github/workflows/workflow-guard.yml');
	assert.doesNotMatch(job(g, 'guard'), /^    permissions:/m, 'no job-level permissions widen the read-only token');
	const lines = g.split('\n');
	const at = lines.findIndex((l) => l === '        run: |');
	const dir = kitTemp.makeTemp('guard-s8f1-');
	fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/bash\ncase "$*" in\n *"/files"*) printf \'%s\\n\' "$STUB_ROWS" ;;\n *) printf \'%s\\n\' "$STUB_NOW" ;;\nesac\n', { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), lines.slice(at + 1).map((l) => l.slice(10)).join('\n'));
	const base = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'o/r', PR: '5', CHANGED: '1', ACTION: 'labeled', LABEL: 'owner-approved', HEAD: 'aaa', SENDER: 'owner', OWNER: 'owner', STUB_ROWS: 'F .github/workflows/ci.yml', STUB_NOW: 'aaa' };
	const code = (over) => spawnSync('bash', ['run.sh'], { cwd: dir, env: { ...base, ...over }, encoding: 'utf8' }).status;
	assert.equal(code({}), 0, 'the owner label on the current head passes');
	assert.equal(code({ SENDER: 'dev' }), 1, 'a label from a non-owner fails');
	assert.equal(code({ STUB_NOW: 'bbb' }), 1, 'a head that moved since the label fails');
	assert.equal(code({ STUB_ROWS: 'F src/app.js' }), 0, 'no protected path passes with no label');
	assert.equal(code({ ACTION: 'synchronize' }), 1, 'a protected path on a non-label event fails');
});

// why: pin: the Hold check step ends no node line with || true, || exit 0, || : or set +e (sweep S8F2)
test('the Hold check step has no || true, || exit 0, || : or set +e after its node lines', () => {
	const unit = job(read('.github/workflows/ci.yml'), 'unit-tests');
	assert.ok(unit.includes('- name: Hold check\n'), 'unit-tests has the Hold check step');
	const hold = step(unit, 'Hold check');
	assert.match(hold, /node "\$H" \./, 'the hold check still runs');
	assert.doesNotMatch(hold, /\|\|\s*(true|exit\s+0|:)(\s|$)/, 'no softening || after the check');
	assert.doesNotMatch(hold, /set\s+\+e/, 'errexit stays on');
});

// why: catches an installed guard that no CI case ever feeds a known-bad call to
test('U3a ci-install-check D2 covers 21/21 known-bad guard matrix and unrecorded skill-less repo probe -> U3a-S6', async () => {
	const src = read('scripts/ci-install-check.mjs');
	assert.match(src, /^export const GUARD_MATRIX = \[/m, 'D2 holds its known-bad cases in one exported list'); // pin: 1 (the list is the contract)
	const { spawnSync } = await import('node:child_process');
	const { pathToFileURL } = await import('node:url');
	const url = pathToFileURL(path.resolve('scripts/ci-install-check.mjs')).href;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); process.stdout.write(JSON.stringify(m.GUARD_MATRIX));`], { encoding: 'utf8', timeout: 60000 });
	assert.equal(r.status, 0, r.stderr);
	assert.doesNotMatch(r.stdout, /INSTALL CHECK/, 'an import reads the list and installs nothing');
	const cases = JSON.parse(r.stdout);
	assert.ok(new Set(cases.map((c) => c.name)).size >= 21, `21 named cases: ${cases.length}`);
	assert.ok(cases.some((c) => c.event === 'PreSkillShellCommand'), 'the skill shell event has a case');
	assert.match(src, /say\([^\n]*GUARD_MATRIX|for \(const [^)]* of GUARD_MATRIX\)/, 'D2 runs the list'); // pin: 1
	assert.match(src, /say\([^\n]*unrecorded[^\n]*skill-less|say\([^\n]*skill-less[^\n]*unrecorded/, 'D2 reports the probe of an unrecorded repo with no skill'); // pin: 1 (CI prints it)
});

// why: guards rule:outward-acts - catches a PR that loosens its own merge approvals with no owner label
test('U3a K487 K505 ci.yml and workflow-guard.yml enforce protected .claude/approvals and ci-budget envelopes -> U3a-S6', async () => {
	const { spawnSync } = await import('node:child_process');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const kt = job(read('.github/workflows/ci.yml').replace(/\r\n/g, '\n'), 'kit-tests');
	for (const name of ['Attempt check', 'Time budget of the run\'s jobs']) {
		assert.match(step(kt, name), /if: \$\{\{ !cancelled\(\) \}\}/, `${name} runs after an earlier failed step`);
	}
	const budget = step(kt, 'Time budget of the run\'s jobs');
	assert.match(budget, /scripts\/ci-budget\.mjs" --jobs [^\n]*--self [^\n]*--skip minimal-code/); // pin: 1 (GitHub runs it)
	assert.doesNotMatch(budget, /--limit\b/, 'the script\'s own limits hold, with no override');
	const g = read('.github/workflows/workflow-guard.yml').replace(/\r\n/g, '\n');
	assert.ok(g.includes("grep -E '^(\\.github/workflows/|user/kit-hooks/holds\\.json$)'"), 'the first protected-path line stays as it is');
	const lines = g.split('\n');
	const at = lines.findIndex((l) => l === '        run: |');
	assert.ok(at >= 0, 'workflow-guard run block found');
	const dir = kitTemp.makeTemp('guard-u3a-');
	fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/bash\ncase "$*" in\n *"/files"*) printf \'%s\\n\' "$STUB_ROWS" ;;\n *"/git/trees/"*) printf \'OK\\n%s\\n\' "$STUB_TREE_SYMLINKS" | sed \'/^$/d\' ;;\n *"/tarball/"*) [ -f "$PWD/stub-main.tgz" ] || git -C "' + path.resolve('.').replace(/\\/g, '/') + '" archive --format=tar.gz --prefix=repo/ HEAD > "$PWD/stub-main.tgz"; cat "$PWD/stub-main.tgz" ;;\n *) printf \'%s\\n\' "$STUB_NOW" ;;\nesac\n', { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), lines.slice(at + 1).map((l) => l.slice(10)).join('\n'));
	const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'o/r', PR: '5', CHANGED: '1', ACTION: 'synchronize', LABEL: '', HEAD: 'aaa', SENDER: 'dev', OWNER: 'owner', STUB_NOW: 'aaa' };
	const run = (rows, over = {}) => spawnSync(bash, ['run.sh'], { cwd: dir, env: { ...env, ...over, STUB_ROWS: rows }, encoding: 'utf8' });
	for (const rows of ['F .claude/approvals.yml', 'F services/api/.claude/approvals.yaml', 'F .claude/classifiers/risk.md', 'F docs/old.yml\nP .claude/approvals.yml']) {
		const r = run(rows);
		assert.equal(r.status, 1, `${rows}: needs the owner label: ${r.stdout}${r.stderr}`);
		assert.match(r.stdout, /\.claude\//, `${rows}: the path is named`);
	}
	for (const rows of ['F docs/guide.md', 'F docs/approvals-note.md', 'F reports/approvals-note.md']) {
		assert.equal(run(rows).status, 0, `${rows}: not a protected path`);
	}
	assert.equal(run('F .claude/approvals.yml', { ACTION: 'labeled', LABEL: 'owner-approved', SENDER: 'owner' }).status, 0, 'the owner label passes it');
});

// #214 U7: user/kit-tools/agent-markers.json is the one list every guard's AI-shell test reads, so a PR that edits it needs the
// owner's label like the hooks it feeds. The first protected-path line (workflows and the holds file) stays as it is.
// why: guard proof: catches a PR that empties or rewrites the agent-marker registry with no owner label
// planted: {"file":".github/workflows/workflow-guard.yml","was":"|user/kit-tools/agent-markers\\.json$)","to":")"}
test('U7 workflow-guard.yml holds a PR that changes user/kit-tools/agent-markers.json until the owner applies owner-approved', async () => {
	const { spawnSync } = await import('node:child_process');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const g = read('.github/workflows/workflow-guard.yml').replace(/\r\n/g, '\n');
	assert.ok(g.includes("grep -E '^(\\.github/workflows/|user/kit-hooks/holds\\.json$)'"), 'the first protected-path line stays as it is');
	const hooks = g.split('\n').find((l) => l.includes('hooks="$(printf'));
	assert.ok(hooks, 'the hooks= line is found');
	assert.ok(hooks.includes('user/kit-tools/agent-markers\\.json$'), 'the registry is on the hooks= line');
	for (const kept of ['\\.githooks/', 'user/kit-hooks/[^/]+\\.cjs$', 'project/\\.claude/[^/]+\\.cjs$']) assert.ok(hooks.includes(kept), `the hooks= line still holds ${kept}`);
	const lines = g.split('\n');
	const at = lines.findIndex((l) => l === '        run: |');
	assert.ok(at >= 0, 'workflow-guard run block found');
	const dir = kitTemp.makeTemp('guard-u7-');
	fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/bash\ncase "$*" in\n *"/files"*) printf \'%s\\n\' "$STUB_ROWS" ;;\n *"/git/trees/"*) printf \'OK\\n%s\\n\' "$STUB_TREE_SYMLINKS" | sed \'/^$/d\' ;;\n *"/tarball/"*) [ -f "$PWD/stub-main.tgz" ] || git -C "' + path.resolve('.').replace(/\\/g, '/') + '" archive --format=tar.gz --prefix=repo/ HEAD > "$PWD/stub-main.tgz"; cat "$PWD/stub-main.tgz" ;;\n *) printf \'%s\\n\' "$STUB_NOW" ;;\nesac\n', { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), lines.slice(at + 1).map((l) => l.slice(10)).join('\n'));
	const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'o/r', PR: '5', CHANGED: '1', ACTION: 'synchronize', LABEL: '', HEAD: 'aaa', SENDER: 'dev', OWNER: 'owner', STUB_NOW: 'aaa' };
	const run = (rows, over = {}) => spawnSync(bash, ['run.sh'], { cwd: dir, env: { ...env, ...over, STUB_ROWS: rows }, encoding: 'utf8' });
	for (const rows of ['F user/kit-tools/agent-markers.json', 'F docs/old.json\nP user/kit-tools/agent-markers.json']) {
		const r = run(rows);
		assert.equal(r.status, 1, `${rows}: needs the owner label: ${r.stdout}${r.stderr}`);
		assert.match(r.stdout, /user\/kit-tools\/agent-markers\.json/, `${rows}: the path is named`);
	}
	for (const rows of ['F docs/agent-markers-note.md', 'F reports/agent-markers-note.md', 'F docs/sub/agent-markers.md', 'F reports/evals/agent-markers.md', 'F reports/sub/agent-markers.md']) {
		assert.equal(run(rows).status, 0, `${rows}: not a protected path`);
	}
	assert.equal(run('F user/kit-tools/agent-markers.json', { ACTION: 'labeled', LABEL: 'owner-approved', SENDER: 'owner' }).status, 0, 'the owner label passes it');
	assert.equal(run('F user/kit-tools/agent-markers.json', { ACTION: 'labeled', LABEL: 'owner-approved', SENDER: 'dev' }).status, 1, 'a label from anyone else does not');
});

// why: guards rule:kit-standards (ci.yml EVT-0368 M3, EVT-0369 M6, and RETRO-G1 wiring)
test('U6 ci.yml wires EVT-0368 M3 win-times.json, EVT-0369 M6 PR-copy dry-runs, and RETRO-G1 parity', () => {
	const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');

	// EVT-0368 M3: win-times.json upload on main.
	assert.match(ci, /win-times\.json/, 'ci.yml must reference win-times.json for EVT-0368 M3');
	assert.match(ci, /upload-artifact@[\s\S]{0,300}win-times/, 'ci.yml must upload win-times artifact on main');

	// EVT-0369 M6: PR-copy dry-runs when BS7/BS8/BS4 scripts are edited.
	assert.match(ci, /dry-run/i, 'ci.yml must wire EVT-0369 M6 PR-copy dry-run checks');

	// RETRO-G1: static unpacks kit.config.json, wires PR_BASE and PR_HEAD, and keeps static Build record base-only.
	const staticJob = job(ci, 'static');
	const unpack = step(staticJob, "The base commit's scripts");
	assert.match(unpack, /git\s+(?:archive|show)\s+"\$BASE_SHA"[^\n]*kit\.config\.json/, 'static base unpack must include kit.config.json');
	const buildRec = step(staticJob, 'Build record');
	assert.match(buildRec, /PR_BASE:/, 'static Build record must wire PR_BASE');
	assert.match(buildRec, /PR_HEAD:/, 'static Build record must wire PR_HEAD');
	assert.doesNotMatch(staticJob, /Build record,\s*the PR's own copy/i, 'static Build record must remain base-only');

	// RETRO-G1 M4: test-check runs PR-copy parity wiring.
	const checkJob = job(ci, 'test-check');
	assert.match(checkJob, /kit\.config\.json/, 'test-check must unpack kit.config.json for RETRO-G1 parity');
	assert.match(checkJob, /PR_BASE:/, 'test-check must wire PR_BASE');
	assert.match(checkJob, /PR_HEAD:/, 'test-check must wire PR_HEAD');
	assert.match(checkJob, /build-record\.mjs/, 'test-check must include M4 PR-copy build-record parity check');
});

// why: guards rule:kit-standards (R2-F6, R4-F8: assert exact step commands and triggers in ci.yml M6 PR-copy dry-run)
test('R2-F6 ci.yml M6 dry-run step runs name-check message/ident, build-record --draft-counts, and triggers on shared config/helpers', () => {
	const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');
	let dry = '';
	try { dry = step(job(ci, 'static'), "Edited checks, the PR's own copy (dry-run)"); } catch { dry = ''; }
	assert.ok(dry.length > 0, 'M6 PR-copy dry-run step must exist in static job');
	assert.match(dry, /PR_HEAD:\s*\$\{\{\s*github\.event\.pull_request\.head\.sha\s*\}\}/, 'M6 dry-run must wire PR_HEAD'); // pin: 1
	assert.match(dry, /edited\(\) \{ ! git diff --quiet "\$BASE_SHA" HEAD -- "\$@"; \}/, 'edited() helper must accept multiple paths');
	assert.match(dry, /if edited project\/\.claude\/name-check\.mjs user\/kit-tools\/safe-spawn\.cjs;/, 'name-check dry-run must trigger on safe-spawn.cjs'); // pin: 1
	assert.match(dry, /node project\/\.claude\/name-check\.mjs message /, 'name-check dry-run must run message mode');
	assert.match(dry, /node project\/\.claude\/name-check\.mjs ident\b/, 'name-check dry-run must run ident mode');
	assert.match(dry, /if edited project\/\.claude\/secret-shapes\.mjs project\/\.claude\/secret-patterns\.mjs user\/kit-tools\/safe-spawn\.cjs;/, 'secret-shapes dry-run must trigger on secret-patterns and safe-spawn'); // pin: 1
	assert.match(dry, /if edited scripts\/build-record\.mjs kit\.config\.json project\/\.claude\/secret-patterns\.mjs user\/kit-tools\/safe-spawn\.cjs; then node scripts\/build-record\.mjs --draft-counts/, 'build-record --draft-counts must run when edited or shared deps change'); // pin: 1
	assert.match(dry, /if edited scripts\/reliability-check\.mjs kit\.config\.json user\/kit-tools\/safe-spawn\.cjs;/, 'reliability-check dry-run must trigger on kit.config.json and safe-spawn'); // pin: 1
	for (const cmd of [
		/node project\/\.claude\/project-map\.mjs check/,
		/node scripts\/rule-map\.mjs check/,
		/node project\/\.claude\/link-scan\.cjs \./,
		/node scripts\/spawn-check\.mjs \./,
		/node user\/kit-tools\/model-table\.mjs check \./,
		/node user\/kit-tools\/hold-check\.mjs \./,
	]) {
		assert.match(dry, cmd, `M6 dry-run must include ${cmd}`);
	}
});

// why: guards rule:ci-gate (EVT-0421: all 4 CI test jobs normalize refs/heads/main on PRs with GITHUB_ACTIONS, KIT_PR_REF_PARITY=0 rollback, and 40-hex GITHUB_SHA==HEAD^{commit} guards)
test('EVT-0421 ci.yml adds guarded PR main ref parity across unit-tests, test-check, windows-tests, and slow-tests', async () => {
	const { spawnSync } = await import('node:child_process');
	const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';

	const scripts = [];
	for (const name of ['unit-tests', 'test-check', 'windows-tests', 'slow-tests']) {
		const j = job(ci, name);
		assert.ok(j.includes('- name: PR main ref parity\n'), `${name}: missing PR main ref parity step`);
		const s = step(j, 'PR main ref parity');
		assert.match(s, /if:\s*github\.event_name == 'pull_request'/, `${name}: step must be PR-only`);
		assert.match(s, /shell:\s*bash/, `${name}: step must specify shell: bash`);
		assert.match(s, /KIT_PR_REF_PARITY:\s*\$\{\{\s*vars\.KIT_PR_REF_PARITY\s*\}\}/, `${name}: must bind KIT_PR_REF_PARITY from vars`); // pin: 1 (CI workflow/contract check)
		assert.match(s, /GITHUB_ACTIONS/, `${name}: must guard on GITHUB_ACTIONS=='true'`);
		assert.match(s, /HEAD\^\{commit\}/, `${name}: must verify GITHUB_SHA==HEAD^{commit}`);
		assert.match(s, /git branch -f main "\$GITHUB_SHA"/, `${name}: must run git branch -f main "$GITHUB_SHA"`);
		const lines = s.split('\n');
		const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
		assert.ok(at >= 0, `${name}: run block missing`);
		const indent = lines[at].match(/^\s*/)[0].length + 2;
		const block = [];
		for (const l of lines.slice(at + 1)) {
			if (l.trim() === '') { block.push(''); continue; }
			if (l.length < indent || l.slice(0, indent).trim() !== '') break;
			block.push(l.slice(indent));
		}
		scripts.push(block.join('\n').trim());
	}
	for (const sc of scripts.slice(1)) assert.equal(sc, scripts[0], 'all 4 jobs must run the exact same PR ref parity script');

	// Behavioral proof of guards and rollback on a detached git repo with origin/main at base.
	const dir = kitTemp.makeTemp('evt0421-guards-');
	const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=.none', ...a], { cwd: dir, encoding: 'utf8' });
	assert.equal(g('init', '-q', '-b', 'main').status, 0);
	fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
	assert.equal(g('add', 'a.txt').status, 0);
	assert.equal(g('commit', '-q', '-m', 'base').status, 0);
	const baseSha = g('rev-parse', 'HEAD').stdout.trim();
	assert.equal(g('update-ref', 'refs/remotes/origin/main', baseSha).status, 0);
	fs.writeFileSync(path.join(dir, 'a.txt'), 'pr\n');
	assert.equal(g('add', 'a.txt').status, 0);
	assert.equal(g('commit', '-q', '-m', 'pr').status, 0);
	const headSha = g('rev-parse', 'HEAD').stdout.trim();
	assert.equal(g('checkout', '--quiet', '--detach', headSha).status, 0);
	assert.equal(g('branch', '-D', 'main').status, 0);

	const runGuard = (env) => spawnSync(bash, ['-c', scripts[0]], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
	const hasMain = () => g('rev-parse', '--verify', '--quiet', 'refs/heads/main').status === 0;

	// Non-CI skips cleanly with 0 refs created.
	assert.equal(runGuard({ GITHUB_ACTIONS: '', GITHUB_SHA: headSha, KIT_PR_REF_PARITY: '' }).status, 0);
	assert.equal(hasMain(), false, 'non-CI must not create refs/heads/main');

	// Instant rollback KIT_PR_REF_PARITY=0 skips cleanly with 0 refs created.
	assert.equal(runGuard({ GITHUB_ACTIONS: 'true', GITHUB_SHA: headSha, KIT_PR_REF_PARITY: '0' }).status, 0);
	assert.equal(hasMain(), false, 'KIT_PR_REF_PARITY=0 must not create refs/heads/main');

	// Malformed or mismatched GITHUB_SHA exits 1 with 0 refs created.
	assert.equal(runGuard({ GITHUB_ACTIONS: 'true', GITHUB_SHA: 'not-40-hex', KIT_PR_REF_PARITY: '' }).status, 1);
	assert.equal(hasMain(), false, 'malformed GITHUB_SHA must not create refs/heads/main');
	assert.equal(runGuard({ GITHUB_ACTIONS: 'true', GITHUB_SHA: '0'.repeat(40), KIT_PR_REF_PARITY: '' }).status, 1);
	assert.equal(hasMain(), false, 'mismatched GITHUB_SHA must not create refs/heads/main');

	// Valid GitHub Actions PR run creates refs/heads/main == headSha, stays detached, leaves origin/main at baseSha.
	const ok = runGuard({ GITHUB_ACTIONS: 'true', GITHUB_SHA: headSha, KIT_PR_REF_PARITY: '' });
	assert.equal(ok.status, 0, `valid PR ref parity failed: ${ok.stdout}${ok.stderr}`);
	assert.equal(g('rev-parse', '--verify', 'refs/heads/main').stdout.trim(), headSha);
	assert.equal(g('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), 'HEAD', 'runner must stay detached');
	assert.equal(g('rev-parse', '--verify', 'refs/remotes/origin/main').stdout.trim(), baseSha, 'origin/main must remain at base');
});

// why: guards rule:ci-gate (EVT-0401 L4 R2-2: CI unit-check backstop and RETRO-G7 --tag-parity PR+push wiring in ci.yml)
test('EVT-0401 and RETRO-G7 ci.yml wires unit-check backstop and --tag-parity on pull_request and push', () => {
	const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');

	// EVT-0401 L4 R2-2: CI unit-check backstop in static (base copy w/ grep fallback, 0 PR code) + PR-copy twin in test-check.
	const st = job(ci, 'static');
	const tc = job(ci, 'test-check');
	assert.ok(st.includes('- name: Unit check backstop\n'), 'static must include Unit check backstop step');
	assert.ok(st.indexOf("- name: The base commit's scripts\n") < st.indexOf('- name: Unit check backstop\n'), 'Unit check backstop must run after base scripts unpack');
	assert.ok(st.indexOf('- name: Unit check backstop\n') < st.indexOf('- name: Workflow lint\n'), 'Unit check backstop must run before Workflow lint');
	const uc = step(st, 'Unit check backstop');
	assert.match(uc, /id:\s*unitcheck/);
	assert.match(uc, /shell:\s*bash/);
	assert.match(uc, /if:\s*\$\{\{\s*!cancelled\(\)\s*&&\s*github\.event_name == 'pull_request'\s*\}\}/);
	assert.match(uc, /BASE_SHA:\s*\$\{\{\s*github\.event\.pull_request\.base\.sha\s*\}\}/); // pin: 1 (CI workflow/contract check)
	assert.match(uc, /PR_HEAD:\s*\$\{\{\s*github\.event\.pull_request\.head\.sha\s*\}\}/); // pin: 1 (CI workflow/contract check)
	assert.match(uc, /U="\$RUNNER_TEMP\/base\/user\/kit-tools\/unit-check\.mjs"/, 'Unit check backstop must load base copy first');
	assert.match(uc, /grep -qs -- 'ci-unit-check' "\$U"/, 'Unit check backstop must fall back when base lacks ci-unit-check mode');
	assert.match(uc, /node "\$U" "\$BASE_SHA\.\.\$PR_HEAD" --repo \. --mode ci-unit-check/); // pin: 1 (CI workflow/contract check)
	for (const line of uc.split('\n').filter((l) => /\bnode\s/.test(l))) {
		assert.doesNotMatch(line, /\|\|\s*(true|exit\s+0|:)/, 'Unit check backstop node line must not silently swallow failures');
		assert.match(line, /observe-only during shadow-evt-0401-warm-lane soak/, 'Unit check backstop documents shadow-evt-0401-warm-lane observe-only mode');
	}
	assert.doesNotMatch(uc, /set\s+\+e/, 'Unit check backstop must keep errexit enabled');
	assert.ok(tc.includes("- name: Unit check backstop, the PR's own copy\n"), 'test-check must include PR-copy twin for unit-check backstop'); // pin: 1 (CI workflow/contract check)
	const ucOwn = step(tc, "Unit check backstop, the PR's own copy");
	assert.match(ucOwn, /node user\/kit-tools\/unit-check\.mjs "\$BASE_SHA\.\.\$PR_HEAD" --repo \. --mode ci-unit-check/); // pin: 1 (CI workflow/contract check)

	// RETRO-G7: --tag-parity in static on both pull_request (base copy + grep -qs fallback) and push (--base HEAD~1).
	assert.ok(st.includes('- name: Tag parity\n'), 'static must include Tag parity step');
	const tp = step(st, 'Tag parity');
	assert.match(tp, /id:\s*tagparity/);
	assert.match(tp, /if:\s*\$\{\{\s*!cancelled\(\)\s*\}\}/);
	assert.match(tp, /B="\$RUNNER_TEMP\/base\/scripts\/build-record\.mjs"/);
	assert.match(tp, /grep -qs -- '--tag-parity' "\$B"/, 'Tag parity PR path must use grep -qs fallback when base lacks --tag-parity');
	assert.match(tp, /KIT_RECORD_ROOT=\. node "\$B" --tag-parity --base "\$PR_BASE"/, 'Tag parity PR path must run --tag-parity against PR_BASE'); // pin: 1 (CI workflow/contract check)
	assert.match(tp, /BEFORE_SHA:\s*\$\{\{\s*github\.event\.before\s*\}\}/, 'Tag parity push path must bind github.event.before'); // pin: 1 (CI workflow/contract check)
	assert.match(tp, /KIT_RECORD_ROOT=\. node scripts\/release-tag-verify\.mjs --mode push --before "\$BEFORE_SHA"/, 'Tag parity push path must run release-tag-verify.mjs --mode push --before $BEFORE_SHA'); // pin: 1 (CI workflow/contract check)
	for (const line of tp.split('\n').filter((l) => /\bnode\s/.test(l))) {
		assert.doesNotMatch(line, /\|\|\s*(true|exit\s+0|echo|:)/, 'Tag parity node line must not soften failures');
	}
	assert.doesNotMatch(tp, /set\s+\+e/, 'Tag parity must keep errexit enabled');
	assert.ok(st.indexOf('- name: Build is fresh\n') < st.indexOf('- name: Tag parity\n'), 'Tag parity runs after Build is fresh');
	assert.ok(st.indexOf('- name: Tag parity\n') < st.indexOf("- name: Scrub, the PR's own copy\n"), 'Tag parity runs before PR-copy steps');
	const faults = step(st, 'Base-copy faults');
	assert.match(faults, /steps\.tagparity\.outcome == 'failure'/, 'Base-copy faults must include tagparity');
	const dry = step(st, "Edited checks, the PR's own copy (dry-run)");
	assert.match(dry, /build-record\.mjs --tag-parity --base "\$PR_BASE"/, 'M6 dry-run must cover --tag-parity edits');
});

// why: guards rule:ci-gate (catches ci.yml missing ready_for_review trigger, exact DRAFT=="true" recall-owed branch, K198/behaviour-scenarios fail-closed guards, or order-lint wiring)
test('U5 EVT-0445 ci.yml adds ready_for_review trigger, exact DRAFT=="true" recall-owed branch, and order-lint wiring', async () => {
	const { spawnSync } = await import('node:child_process');
	const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');

	// 1. pull_request types must include ready_for_review alongside opened, synchronize, reopened.
	const prTypes = /^on:\n  pull_request:\n    branches: \[main\]\n    types: \[([^\]]+)\]$/m.exec(ci);
	assert.ok(prTypes, 'ci.yml pull_request types line must exist');
	const types = prTypes[1].split(',').map((s) => s.trim());
	for (const t of ['opened', 'synchronize', 'reopened', 'ready_for_review']) {
		assert.ok(types.includes(t), `ci.yml pull_request types must include ${t}`);
	}

	// 2. Recall step wires DRAFT and order-lint is wired in static before PR-copy steps + Base-copy faults + dry-run.
	const st = job(ci, 'static');
	const recall = step(st, 'Rule changes carry a passing recall score');
	assert.match(recall, /DRAFT:\s*\$\{\{\s*github\.event\.pull_request\.draft\s*\}\}/, 'recall step must bind DRAFT env'); // pin: 1
	assert.match(recall, /recall receipt owed \(draft\)/, 'recall step must print recall receipt owed (draft)');
	assert.match(recall, /owner-accepted/, 'recall step must never swallow K198 owner-accepted');
	assert.match(recall, /behaviour-scenarios\\?\.json/, 'recall step must never swallow missing behaviour-scenarios.json');

	assert.ok(st.includes('- name: Order lint\n'), 'static job must include Order lint step');
	assert.ok(st.indexOf('- name: Order lint\n') < st.indexOf("- name: Scrub, the PR's own copy\n"), 'Order lint must run before PR-copy steps');
	const ol = step(st, 'Order lint');
	assert.match(ol, /O="\$RUNNER_TEMP\/base\/scripts\/order-lint\.mjs"/, 'Order lint must run base copy first');
	assert.match(ol, /scripts\/order-lint\.mjs/, 'Order lint must fall back to PR copy when base lacks it');
	assert.doesNotMatch(ol, /\|\|\s*(true|exit\s+0|:)|continue-on-error/, 'Order lint must not soften failures');
	const faults = step(st, 'Base-copy faults');
	assert.match(faults, /steps\.orderlint\.outcome == 'failure'/, 'Base-copy faults must include orderlint');
	const dry = step(st, "Edited checks, the PR's own copy (dry-run)");
	assert.match(dry, /scripts\/order-lint\.mjs/, 'M6 dry-run must cover order-lint.mjs');

	// 3. Behavioral proof of recall step bash block under Git Bash / bash.
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const lines = recall.split('\n');
	const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
	assert.ok(at >= 0, 'recall step run block missing');
	const indent = lines[at].match(/^\s*/)[0].length + 2;
	const block = [];
	for (const l of lines.slice(at + 1)) {
		if (l.trim() === '') { block.push(''); continue; }
		if (l.length < indent || l.slice(0, indent).trim() !== '') break;
		block.push(l.slice(indent));
	}
	const script = block.join('\n');

	const runCase = ({ gateExit, gateOut, draft, deleteSuite = false }) => {
		const dir = kitTemp.makeTemp('evt0445-recall-');
		const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=.none', ...a], { cwd: dir, encoding: 'utf8' });
		assert.equal(g('init', '-q', '-b', 'main').status, 0);
		fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'scripts', 'recall.mjs'), `console.log(${JSON.stringify(gateOut)}); process.exit(${gateExit});\n`);
		fs.writeFileSync(path.join(dir, 'docs', 'evals', 'behaviour-scenarios.json'), '{"version":3,"pass":1,"scenarios":[]}\n');
		assert.equal(g('add', '-A').status, 0);
		assert.equal(g('commit', '-q', '-m', 'base').status, 0);
		const baseSha = g('rev-parse', 'HEAD').stdout.trim();
		assert.equal(g('update-ref', 'refs/remotes/origin/main', baseSha).status, 0);
		if (deleteSuite) {
			fs.rmSync(path.join(dir, 'docs', 'evals', 'behaviour-scenarios.json'));
			assert.equal(g('add', '-A').status, 0);
			assert.equal(g('commit', '-q', '-m', 'remove suite').status, 0);
		}
		const headSha = g('rev-parse', 'HEAD').stdout.trim();
		return spawnSync(bash, ['-euo', 'pipefail', '-c', script], {
			cwd: dir,
			env: { ...process.env, PR_BASE: 'origin/main', PR_HEAD: headSha, DRAFT: draft },
			encoding: 'utf8',
		});
	};

	// Exact DRAFT="true" on normal missing-receipt fail prints gate output first, then owed line, and exits 0.
	const draftOwed = runCase({ gateExit: 1, gateOut: 'Rule text or the ruler changed: record a recall run', draft: 'true' });
	assert.equal(draftOwed.status, 0, `DRAFT=true must exit 0 on owed receipt: ${draftOwed.stdout}${draftOwed.stderr}`);
	const idxGate = draftOwed.stdout.indexOf('Rule text or the ruler changed: record a recall run');
	const idxOwed = draftOwed.stdout.indexOf('recall receipt owed (draft)');
	assert.ok(idxGate >= 0 && idxOwed > idxGate, `gate output must print before owed message: ${draftOwed.stdout}`);

	// NG-R2 (v2.4.3): non-draft PRs warn asynchronously and exit 0 instead of blocking merges.
	for (const nonDraft of ['false', '', 'TRUE', '1']) {
		const r = runCase({ gateExit: 1, gateOut: 'Rule text or the ruler changed: record a recall run', draft: nonDraft });
		assert.equal(r.status, 0, `DRAFT=${JSON.stringify(nonDraft)} must exit 0 non-blocking (NG-R2): ${r.stdout}${r.stderr}`);
		assert.match(r.stdout, /NG-R2: recall is non-blocking\/async on PRs/);
	}

	// K198 owner-accepted is NEVER swallowed even when DRAFT="true".
	const k198 = runCase({ gateExit: 1, gateOut: 'the owner-accept override is gone (K198): no line may end in owner-accepted', draft: 'true' });
	assert.equal(k198.status, 1, 'K198 owner-accepted must never be swallowed on draft');

	// Missing behaviour-scenarios.json is NEVER swallowed even when DRAFT="true".
	const noSuiteOut = runCase({ gateExit: 1, gateOut: 'this PR removes docs/evals/behaviour-scenarios.json, the behaviour suite the gate reads', draft: 'true' });
	assert.equal(noSuiteOut.status, 1, 'missing behaviour-scenarios.json output must never be swallowed on draft');
	const noSuiteTree = runCase({ gateExit: 1, gateOut: 'generic failure', draft: 'true', deleteSuite: true });
	assert.equal(noSuiteTree.status, 1, 'deleted behaviour-scenarios.json at PR_HEAD must never be swallowed on draft');
});

// U0 (#197 Option c): Layer 3 static scanner for CI PR-copy trust boundary before each job's last base judge.
function parseWorkflowJobs(yamlText) {
	const text = yamlText.replace(/\r\n/g, '\n');
	const jobsIdx = text.search(/^jobs:[ \t]*$/m);
	if (jobsIdx < 0) return [];
	const parts = text.slice(jobsIdx).split(/^  ([A-Za-z0-9_-]+):[ \t]*$/m);
	const out = [];
	for (let i = 1; i < parts.length; i += 2) {
		const jobName = parts[i];
		const body = parts[i + 1];
		const jobIf = (/^    if:\s*(.+)$/m.exec(body)?.[1] || '').trim();
		const jobEnv = (/^    env:\n((?:      .+\n)+)/m.exec(body)?.[1] || '');
		const steps = body.split(/^      - /m).slice(1).map((s, idx) => {
			const lines = s.split('\n').filter((l) => !/^\s*#/.test(l));
			const joined = lines.join('\n');
			const name = (/^(?:name:\s*|\s+name:\s*)(.+)$/m.exec(joined)?.[1] || `step#${idx + 1}`).trim();
			const stepIf = (/^(?:if:\s*|\s+if:\s*)(.+)$/m.exec(joined)?.[1] || '').trim();
			const uses = (/^(?:uses:\s*|\s+uses:\s*)(.+)$/m.exec(joined)?.[1] || '').trim();
			const runLines = [];
			for (let k = 0; k < lines.length; k++) {
				const m = /^(?: {0,8})run:\s*(.*)$/.exec(lines[k]);
				if (!m) continue;
				if (!/^[|>][+-]?\d*[+-]?\s*$/.test(m[1])) { runLines.push(m[1]); continue; }
				const baseIndent = (lines[k].match(/^ */)?.[0].length || 0) + 2;
				for (let j = k + 1; j < lines.length; j++) {
					if (lines[j].trim() && (lines[j].match(/^ */)?.[0].length || 0) < baseIndent) break;
					runLines.push(lines[j].slice(baseIndent));
				}
			}
			return { idx, name, stepIf, uses, runLines, joined };
		});
		out.push({ jobName, jobIf, jobEnv, steps, body });
	}
	return out;
}

function scanWorkflowTrustBoundary(yamlText) {
	const findings = [];
	const BASE_JUDGE_RE = /\$\{?RUNNER_TEMP\}?\/(?:base|size-base|pr-scope\.mjs)|git show ["']?\$PR_BASE:scripts\/recall\.mjs/;
	const BASE_EXEC_RE = /\bnode\s+(?:["']?\$(?:\{?RUNNER_TEMP\}?\/(?:base|size-base|pr-scope\.mjs)|[A-Za-z_]\w*|\()|scripts\/recall-gate-base\.mjs)/;
	const BASE_UNPACK_RE = /\bgit\s+archive\s+["']?\$BASE_SHA["']?/;
	const SAFE_WIN_GIT_PATH = /"C:\\Program Files\\Git\\bin"\s*\|\s*Out-File\s+-FilePath\s+\$env:GITHUB_PATH/;
	const NON_PR_ONLY_IF = /^(?:\$\{\{\s*)?github\.event_name\s*!=\s*['"]pull_request['"](?:\s*\}\})?$/;
	const SAFE_BASE_FALLBACK_RE = /\|\|\s*\{\s*echo\s+"[^"]*";\s*[A-Za-z_]\w*=(?:scripts|project|user|\.)[^;]*;\s*\}/g;
	const wfHead = String(yamlText || '').replace(/\r\n/g, '\n').split(/^jobs:/m)[0] || '';
	if (/^\s+BASH_ENV:/m.test(wfHead)) findings.push('workflow / env: BASH_ENV before base judge');
	for (const { jobName, jobIf, jobEnv, steps } of parseWorkflowJobs(yamlText)) {
		if (NON_PR_ONLY_IF.test(jobIf.trim())) continue;
		let lastJudge = -1;
		for (let k = 0; k < steps.length; k++) {
			const s = steps[k];
			if (NON_PR_ONLY_IF.test(s.stepIf.trim())) continue;
			if (/the PR's own copy/i.test(s.name)) continue;
			if (BASE_JUDGE_RE.test(s.joined) && BASE_EXEC_RE.test(s.joined)) lastJudge = k;
		}
		if (lastJudge < 0) continue;
		if (/^\s+BASH_ENV:/m.test(jobEnv)) findings.push(`${jobName} / job-env: BASH_ENV before base judge`);
		for (let k = 0; k <= lastJudge; k++) {
			const s = steps[k];
			if (NON_PR_ONLY_IF.test(s.stepIf.trim())) continue;
			const isUnpack = BASE_UNPACK_RE.test(s.joined);
			const usesClean = s.uses.replace(/^['"]|['"]$/g, '');
			if (/^\.\//.test(usesClean)) findings.push(`${jobName} / ${s.name}: local action ${usesClean}`);
			if (/^\s+BASH_ENV:/m.test(s.joined)) findings.push(`${jobName} / ${s.name}: env BASH_ENV before base judge`);
			let depth = 0, prIfDepth = -1, nonPrElseDepth = -1, baseIfDepth = -1, baseMissElseDepth = -1;
			for (const rawLine of s.runLines) {
				const line = rawLine.trim();
				if (!line || line.startsWith('#')) continue;
				const opensIf = /^if\b/.test(line) && !/\bfi\b/.test(line);
				if (opensIf) {
					depth++;
					if (/\[\s*"\$EVENT"\s*=\s*"pull_request"\s*\]/.test(line)) prIfDepth = depth;
					if (/\[\s*-f\s*"\$[A-Za-z_]\w*"\s*\]/.test(line) && BASE_JUDGE_RE.test(s.joined)) baseIfDepth = depth;
				} else if (/^else\b/.test(line)) {
					if (depth === prIfDepth) nonPrElseDepth = depth;
					if (depth === baseIfDepth) baseMissElseDepth = depth;
					continue;
				} else if (/^fi\b/.test(line)) {
					if (depth === nonPrElseDepth) nonPrElseDepth = -1;
					if (depth === prIfDepth) prIfDepth = -1;
					if (depth === baseMissElseDepth) baseMissElseDepth = -1;
					if (depth === baseIfDepth) baseIfDepth = -1;
					depth = Math.max(0, depth - 1);
					continue;
				}
				if (nonPrElseDepth > 0) continue;
				if (/\bBASH_ENV\b/.test(line)) findings.push(`${jobName} / ${s.name}: BASH_ENV before base judge`);
				if (/(?:(?:>>?|tee\b[^\n]*|Add-Content\b[^\n]*|Set-Content\b[^\n]*|Out-File\b[^\n]*)\s*["']?\$?(?:env:|\{)?GITHUB_ENV\b)/.test(line)) findings.push(`${jobName} / ${s.name}: GITHUB_ENV write before base judge`);
				if (/(?:(?:>>?|tee\b[^\n]*|Add-Content\b[^\n]*|Set-Content\b[^\n]*|Out-File\b[^\n]*)\s*["']?\$?(?:env:|\{)?GITHUB_PATH\b)/.test(line) && !SAFE_WIN_GIT_PATH.test(line)) findings.push(`${jobName} / ${s.name}: GITHUB_PATH write before base judge`);
				if (!isUnpack && /(?:>>?\s*["']?\$\{?RUNNER_TEMP\}?\/base\b|\b(?:cp|mv|tee|tar|rm)\b[^\n]*\$\{?RUNNER_TEMP\}?\/base\b)/.test(line)) findings.push(`${jobName} / ${s.name}: $RUNNER_TEMP/base write before base judge`);
				if (baseMissElseDepth > 0) continue;
				const scrubbed = line.replace(SAFE_BASE_FALLBACK_RE, '');
				if (/\bnode\s+(?!--input-type|-e\b|-p\b)(?:["']?(?:\.\/)?(?:scripts|project|user|tests)\/[^\s"']+)/.test(scrubbed)
					&& !(scrubbed.includes('scripts/recall-gate-base.mjs') && s.joined.includes('git show "$PR_BASE:scripts/recall.mjs"'))) {
					findings.push(`${jobName} / ${s.name}: PR-copy node script (${line})`);
				}
				if (/\b(?:bash|sh)\s+(?:-[a-zA-Z]+\s+)*(?:["']?(?:\.\/)?(?:scripts|project|user|tests)\/[^\s"']+|\.\.?\/[^\s"']+)/.test(scrubbed)
					|| /(?:^|[;&|]\s*)(?:\.|source)\s+["']?(?:\.\/)?(?:scripts|project|user|tests|\.\.?)\//.test(scrubbed)) {
					findings.push(`${jobName} / ${s.name}: PR-copy shell script (${line})`);
				}
				if (/\bnpx\b/.test(scrubbed)) findings.push(`${jobName} / ${s.name}: npx before base judge (${line})`);
				if (/(?:^|[;&|]\s*)\.\/[^\s"']+/.test(scrubbed)) findings.push(`${jobName} / ${s.name}: ./script before base judge (${line})`);
			}
		}
	}
	return findings;
}

const U0_GATE_SCRIPTS = [
	'scripts/ci-map-resolve.mjs',
	'scripts/ci-install-check.mjs',
	'project/.claude/guard-outward-check.cjs',
	'project/.claude/guard-delete-check.cjs',
];

// why: guards rule:security-standards - each PR-path ci-map-resolve call runs the base copy (U0 S197)
test('ci-workflows: each PR-path ci-map-resolve call runs the base copy, red while ci.yml:125 runs the PR copy', () => {
	const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');
	const sites = [
		['unit-tests', 'Load the coverage map for the base commit', true],
		['windows-tests', 'Load the coverage map for the base commit', true],
		['lanes', 'Coverage map for the sizing', false],
		['minimal-code', 'Coverage map for the base commit', false],
		['kit-tests', 'Coverage map for the time budget', false],
	];
	const baseCallRe = /node "\$(?:RUNNER_TEMP\/base\/scripts\/ci-map-resolve\.mjs|[A-Za-z_]\w*(?:\/scripts\/ci-map-resolve\.mjs)?)"/;
	for (const [jName, sName, needsCancelGuard] of sites) {
		const s = step(job(ci, jName), sName);
		assert.match(s, /\$RUNNER_TEMP\/base/, `${jName} / ${sName}: must run ci-map-resolve.mjs from $RUNNER_TEMP/base`);
		const prPart = jName === 'kit-tests' ? s.split(/\belse\b/)[0] : s;
		assert.match(prPart, baseCallRe, `${jName} / ${sName}: PR path must invoke base-copy ci-map-resolve.mjs via quoted $RUNNER_TEMP/base path`);
		assert.doesNotMatch(prPart.replace(/\|\|\s*\{[^}]*\}/g, ''), /^\s*node scripts\/ci-map-resolve\.mjs\b/m, `${jName} / ${sName}: PR path must not run bare PR-copy scripts/ci-map-resolve.mjs`);
		if (needsCancelGuard) assert.match(s, /!cancelled\(\)/, `${jName} / ${sName}: base-copy step must include !cancelled() for base-report parity`);
	}
	const ktMap = step(job(ci, 'kit-tests'), 'Coverage map for the time budget');
	assert.match(ktMap.split(/\belse\b/)[1] || '', /node scripts\/ci-map-resolve\.mjs --run-id "\$RUN_ID"/, 'kit-tests non-PR else branch stays on scripts/ci-map-resolve.mjs');
});

// why: guards rule:security-standards - each git show step sets GIT_NO_REPLACE_OBJECTS 1 (U0 S197)
test('ci-workflows: each git show step sets GIT_NO_REPLACE_OBJECTS 1, red on ci.yml:137', () => {
	const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');
	const gitShowSteps = [];
	const missing = [];
	for (const { jobName, jobEnv, steps } of parseWorkflowJobs(ci)) {
		for (const s of steps) {
			if (!/\bgit\s+show\b/.test(s.runLines.join('\n'))) continue;
			gitShowSteps.push(`${jobName} / ${s.name}`);
			const hasEnv = /GIT_NO_REPLACE_OBJECTS:\s*['"]?1['"]?/.test(s.joined) || /GIT_NO_REPLACE_OBJECTS:\s*['"]?1['"]?/.test(jobEnv) || /\bGIT_NO_REPLACE_OBJECTS=1\b/.test(s.runLines.join('\n'));
			if (!hasEnv) missing.push(`${jobName} / ${s.name}`);
		}
	}
	assert.ok(gitShowSteps.length >= 4, `expected at least 4 git show steps, found ${gitShowSteps.length}`);
	assert.deepEqual(missing, [], `git show steps missing GIT_NO_REPLACE_OBJECTS: '1'`);
});

// why: guards rule:security-standards - Layer 3 scanner flags PR-copy script steps before the base judge, canaries RB1..RB5 (U0 S197)
test('ci-workflows: Layer 3 scanner flags a PR-copy node, bash, sh, npx or ./script step before the base judge, canaries RB1..RB5 each caught', () => {
	const wrap = (stepYaml) => `jobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n${stepYaml}\n      - name: Judge\n        run: node "$RUNNER_TEMP/base/scripts/test-check.mjs"\n`;
	const canaries = [
		['RB1', '      - name: RB1\n        run: node scripts/ci-map-resolve.mjs\n', /PR-copy node script/],
		['RB2', '      - name: RB2\n        run: bash scripts/prep.sh\n', /PR-copy shell script/],
		['RB3', '      - name: RB3\n        run: npx eslint .\n', /npx before base judge/],
		['RB4', '      - name: RB4\n        run: ./scripts/prep.sh\n', /\.\/script before base judge/],
		['RB5', '      - name: RB5\n        uses: ./.github/actions/prep\n', /local action/],
		['RB5-quoted', '      - name: RB5q\n        uses: "./.github/actions/prep"\n', /local action/],
		['RB-or-brace', '      - name: RB-brace\n        run: false || { node scripts/evil.mjs; }\n', /PR-copy node script/],
		['RB-if-bypass', "      - name: RB-if\n        if: github.event_name != 'pull_request' || true\n        run: node scripts/evil.mjs\n", /PR-copy node script/],
	];
	for (const [id, yaml, pattern] of canaries) {
		const hits = scanWorkflowTrustBoundary(wrap(yaml));
		assert.ok(hits.some((h) => pattern.test(h)), `${id} must be flagged by Layer 3 scanner, got: ${JSON.stringify(hits)}`);
	}
	const shHits = scanWorkflowTrustBoundary(wrap('      - name: RB2-sh\n        run: sh ./prep.sh\n'));
	assert.ok(shHits.some((h) => /PR-copy shell script/.test(h)), `sh ./prep.sh must be flagged: ${JSON.stringify(shHits)}`);
	const liveCi = read('.github/workflows/ci.yml');
	for (const judgeJob of ['unit-tests', 'minimal-code', 'test-integrity']) {
		assert.match(job(liveCi, judgeJob), /\$RUNNER_TEMP\/base/, `live ci.yml judge job ${judgeJob} must invoke base-copy runner`);
	}
	const liveFindings = scanWorkflowTrustBoundary(liveCi);
	assert.deepEqual(liveFindings, [], `live ci.yml has PR-copy execution before a base judge`);
});

// why: guards rule:security-standards - a step writing BASH_ENV, GITHUB_ENV or GITHUB_PATH before the base judge is flagged (U0 S197)
test('ci-workflows: a step writing BASH_ENV, GITHUB_ENV or GITHUB_PATH before the base judge is flagged', () => {
	const wrap = (stepYaml) => `jobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n${stepYaml}\n      - name: Judge\n        run: node "$RUNNER_TEMP/base/scripts/test-check.mjs"\n`;
	const poisonCanaries = [
		['BASH_ENV', '      - name: P1\n        env:\n          BASH_ENV: ./evil.sh\n        run: echo hi\n', /BASH_ENV/],
		['GITHUB_ENV', '      - name: P2\n        run: echo "NODE_OPTIONS=--require=./evil.cjs" >> "$GITHUB_ENV"\n', /GITHUB_ENV/],
		['GITHUB_PATH', '      - name: P3\n        run: echo "./bin" >> "$GITHUB_PATH"\n', /GITHUB_PATH/],
		['RUNNER_TEMP/base', '      - name: P4\n        run: cp evil.mjs "$RUNNER_TEMP/base/scripts/test-check.mjs"\n', /\$RUNNER_TEMP\/base/],
		['GITHUB_ENV-tee', '      - name: P5\n        run: echo "X=1" | tee -a "$GITHUB_ENV"\n', /GITHUB_ENV/],
		['RUNNER_TEMP-braced', '      - name: P6\n        run: cp evil.mjs "${RUNNER_TEMP}/base/scripts/test-check.mjs"\n', /\$RUNNER_TEMP\/base/],
	];
	const jobBashEnv = 'jobs:\n  check:\n    runs-on: ubuntu-latest\n    env:\n      BASH_ENV: ./evil.sh\n    steps:\n      - name: Judge\n        run: node "$RUNNER_TEMP/base/scripts/test-check.mjs"\n';
	assert.ok(scanWorkflowTrustBoundary(jobBashEnv).some((h) => /BASH_ENV/.test(h)), 'job-level BASH_ENV must be flagged');
	for (const [id, yaml, pattern] of poisonCanaries) {
		const hits = scanWorkflowTrustBoundary(wrap(yaml));
		assert.ok(hits.some((h) => pattern.test(h)), `${id} poison before base judge must be flagged, got: ${JSON.stringify(hits)}`);
	}
	const afterJudge = 'jobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Judge\n        run: node "$RUNNER_TEMP/base/scripts/test-check.mjs"\n      - name: Post\n        run: echo "X=1" >> "$GITHUB_ENV"\n';
	assert.deepEqual(scanWorkflowTrustBoundary(afterJudge), [], 'writing GITHUB_ENV after the last base judge is allowed');
	assert.deepEqual(scanWorkflowTrustBoundary(read('.github/workflows/ci.yml')), [], 'live ci.yml must pass Layer 3 trust-boundary scan');
});

// why: guards rule:security-standards - RISKY and workflow-guard.yml name the same 4 gate scripts (U0 S197)
test('ci-workflows: RISKY and workflow-guard.yml name the same 4 gate scripts, red while either lacks one', async () => {
	const { spawnSync } = await import('node:child_process');
	const { RISKY } = await import('../scripts/pr-scope.mjs');
	const g = read('.github/workflows/workflow-guard.yml').replace(/\r\n/g, '\n');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const lines = g.split('\n');
	const at = lines.findIndex((l) => l === '        run: |');
	const dir = kitTemp.makeTemp('guard-u0-parity-');
	fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/bash\ncase "$*" in\n *"/files"*) printf \'%s\\n\' "$STUB_ROWS" ;;\n *) printf \'%s\\n\' "$STUB_NOW" ;;\nesac\n', { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), lines.slice(at + 1).map((l) => l.slice(10)).join('\n'));
	const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'o/r', PR: '5', CHANGED: '1', ACTION: 'synchronize', LABEL: '', HEAD: 'aaa', SENDER: 'dev', OWNER: 'owner', STUB_NOW: 'aaa' };
	for (const scriptPath of U0_GATE_SCRIPTS) {
		assert.equal(RISKY.test(scriptPath), true, `pr-scope.mjs RISKY must match ${scriptPath}`);
		const r = spawnSync(bash, ['run.sh'], { cwd: dir, env: { ...env, STUB_ROWS: `F ${scriptPath}` }, encoding: 'utf8' });
		assert.equal(r.status, 1, `workflow-guard.yml must refuse unlabeled edit to ${scriptPath}: ${r.stdout}${r.stderr}`);
	}
});

// why: pin: kit-recall 539, minimal-code-job 41 and 59, mutation-job 245, pr-scope 43 follow the moved lines (U0 S197)
test('pins: kit-recall 539, minimal-code-job 41 and 59, mutation-job 245, pr-scope 43 follow the moved lines', async () => {
	const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');
	const { RISKY } = await import('../scripts/pr-scope.mjs');
	const baseMapRe = /\$RUNNER_TEMP\/base[\s\S]*node "\$(?:RUNNER_TEMP\/base\/scripts\/ci-map-resolve\.mjs|[A-Za-z_]\w*(?:\/scripts\/ci-map-resolve\.mjs)?)" --base "\$BASE_SHA" --mode selection/;
	assert.match(step(job(ci, 'unit-tests'), 'Load the coverage map for the base commit'), baseMapRe, 'kit-recall:539 pin follows moved base-copy ci-map-resolve');
	assert.match(step(job(ci, 'minimal-code'), 'Coverage map for the base commit'), baseMapRe, 'minimal-code-job:41,59 and mutation-job:245 pins follow moved base-copy ci-map-resolve');
	for (const f of U0_GATE_SCRIPTS) assert.equal(RISKY.test(f), true, `pr-scope:43 pin follows moved RISKY entry ${f}`);
});

// #225-C4: a same-repo push keeps owner-approved for the build's own record files, never for anything else. The stub gh below
// answers each endpoint from JSON env vars and refuses (exit 2) a jq filter that lacks the binding a case relies on, so a guard
// that drops the head_branch, head_repository, latest-run, ahead, 300-file or previous_filename check goes red here.
const GUARD_GH_STUB = String.raw`
const args = process.argv.slice(2);
let endpoint = '';
let expr = '';
for (let i = 0; i < args.length; i++) {
	if (args[i] === '--jq') expr = args[++i] || '';
	else if (!args[i].startsWith('-') && args[i] !== 'api' && !endpoint) endpoint = args[i];
}
const json = (k, d) => JSON.parse(process.env[k] || d);
const ctrl = (s) => /[\x00-\x1f\x7f]/.test(s);
const need = (...parts) => { for (const p of parts) if (!expr.includes(p)) { console.error('STUB_EXPR_MISSING ' + p + ' in ' + expr); process.exit(2); } };
if (endpoint.includes('/files')) {
	for (const f of json('STUB_FILES', '[]')) console.log('F ' + f);
} else if (endpoint.includes('/tarball/')) {
	const fs = require('node:fs');
	if (process.env.STUB_TARBALL && fs.existsSync(process.env.STUB_TARBALL)) {
		process.stdout.write(fs.readFileSync(process.env.STUB_TARBALL));
	} else {
		process.exit(1);
	}
} else if (endpoint.includes('/git/trees/')) {
	console.log('OK');
} else if (endpoint.includes('/contents/')) {
	const fs = require('node:fs');
	const path = require('node:path');
	const [rawRel, rawQuery = ''] = endpoint.split('/contents/')[1].split('?');
	const rel = decodeURIComponent(rawRel);
	const refMatch = /(?:^|&)ref=([^&]+)/.exec(rawQuery);
	const ref = refMatch ? decodeURIComponent(refMatch[1]) : '';
	const refContents = json('STUB_REF_CONTENTS', '{}');
	const refMap = (ref && refContents[ref]) || null;
	if (refMap && Object.prototype.hasOwnProperty.call(refMap, rel)) {
		const val = refMap[rel];
		if (val === null) console.log('REMOVED\t');
		else console.log('FILE\t' + Buffer.from(String(val), 'utf8').toString('base64'));
	} else {
		const p = path.join(process.env.STUB_REPO_ROOT || process.cwd(), rel);
		if (fs.existsSync(p) && fs.statSync(p).isFile()) {
			console.log('FILE\t' + fs.readFileSync(p).toString('base64'));
		} else {
			console.log('REMOVED\t');
		}
	}
} else if (endpoint.includes('/issues/') && endpoint.includes('/events')) {
	const evs = json('STUB_EVENTS', '[{"event":"labeled","label":{"name":"owner-approved"},"actor":{"login":"owner"}}]');
	if (!expr) console.log(JSON.stringify(evs));
	else {
		const filtered = evs.filter((e) => (e.event === 'labeled' || e.event === 'unlabeled') && e.label && e.label.name === 'owner-approved');
		const last = filtered[filtered.length - 1];
		console.log(last && last.event === 'labeled' ? (last.actor && last.actor.login) || '' : '');
	}
} else if (endpoint.includes('/actions/workflows/workflow-guard.yml/runs')) {
	need('head_sha ==', 'head_branch ==', 'head_repository.full_name', 'sort_by', 'last', '.conclusion == "success"');
	const sha = /head_sha == "([0-9a-f]{40})"/.exec(expr)[1];
	const branch = /head_branch == "([^"]+)"/.exec(expr)[1];
	const repo = /head_repository\.full_name \/\/ ""\) == "([^"]+)"/.exec(expr)[1];
	const hit = (json('STUB_RUNS', '[]')).filter((r) => r.head_sha === sha && r.head_branch === branch && ((r.head_repository || {}).full_name || '') === repo);
	hit.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id - b.id));
	const latest = hit[hit.length - 1];
	console.log(latest && latest.conclusion === 'success' ? 'true' : 'false');
} else if (endpoint.includes('/compare/')) {
	const seg = endpoint.split('/compare/')[1] || '';
	if (!seg.startsWith((process.env.BEFORE || '') + '...')) {
		for (const f of json('STUB_BEFORE_FILES', process.env.STUB_FILES || '[]')) console.log(f);
	} else {
		need('"ahead"', '"identical"', '300', 'previous_filename');
		const c = json('STUB_COMPARE', '{}');
		const files = c.files || [];
		if ((c.status !== 'ahead' && c.status !== 'identical') || files.length >= 300) console.log('BAD');
		else for (const f of files) {
			if (ctrl(f.filename + (f.previous_filename || ''))) console.log('BAD');
			else { console.log(f.filename); if (f.previous_filename) console.log(f.previous_filename); }
		}
	}
} else if (/\/pulls\?head=/.test(endpoint)) {
	const list = json('STUB_HEAD_PULLS', '[]');
	const prNum = Number(process.env.PR);
	console.log(list.length === 1 && list[0] && Number(list[0].number) === prNum ? 'true' : 'false');
} else if (/\/pulls\/\d+$/.test(endpoint)) {
	const p = json('STUB_PULL', '{}');
	if (expr.trim() === '.head.sha') console.log(p.head.sha);
	else { need('owner-approved', '.head.repo.full_name', '.head.ref'); console.log(((p.labels || []).includes('owner-approved') ? 'true' : 'false') + '\t' + ((p.head.repo || {}).full_name || '') + '\t' + (p.head.ref || '')); }
} else { console.error('STUB_UNKNOWN ' + endpoint); process.exit(2); }
`;

// why: guards rule:outward-acts (a push of a PR with protected paths keeps owner-approved only for the allowlisted record files, same repo, after a successful BEFORE run)
test('workflow-guard carries owner-approved over a same-repo push of record files only, and fails closed on every other push (#225-C4)', async () => {
	const { spawnSync } = await import('node:child_process');
	const g = read('.github/workflows/workflow-guard.yml').replace(/\r\n/g, '\n');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const lines = g.split('\n');
	const at = lines.findIndex((l) => l === '        run: |');
	const dir = kitTemp.makeTemp('guard-c4-');
	const posix = (p) => p.replace(/\\/g, '/');
	assert.equal(fs.existsSync(path.resolve('scripts/security-contract-verify.mjs')), true, 'scripts/security-contract-verify.mjs must exist');
	const tarball = path.join(dir, 'base.tgz');
	const tarRes = spawnSync('tar', ['-czf', tarball, '--transform', 's,^,repo/,', 'scripts/security-contract-verify.mjs', 'user/kit-tools'], { cwd: path.resolve('.'), encoding: 'utf8' });
	if (tarRes.status !== 0) {
		const stage = path.join(dir, 'stage', 'repo');
		fs.mkdirSync(path.join(stage, 'scripts'), { recursive: true });
		fs.copyFileSync(path.resolve('scripts/security-contract-verify.mjs'), path.join(stage, 'scripts/security-contract-verify.mjs'));
		fs.cpSync(path.resolve('user/kit-tools'), path.join(stage, 'user/kit-tools'), { recursive: true });
		const t2 = spawnSync('tar', ['-czf', tarball, '-C', path.join(dir, 'stage'), 'repo'], { encoding: 'utf8' });
		assert.equal(t2.status, 0, t2.stderr);
	}
	const tarballNoVerifier = path.join(dir, 'base-no-verifier.tgz');
	const stageNoVer = path.join(dir, 'stage-nover', 'repo');
	fs.mkdirSync(stageNoVer, { recursive: true });
	fs.cpSync(path.resolve('user/kit-tools'), path.join(stageNoVer, 'user/kit-tools'), { recursive: true });
	const tNoVer = spawnSync('tar', ['-czf', tarballNoVerifier, '-C', path.join(dir, 'stage-nover'), 'repo'], { encoding: 'utf8' });
	assert.equal(tNoVer.status, 0, tNoVer.stderr);
	fs.writeFileSync(path.join(dir, 'stub.cjs'), GUARD_GH_STUB);
	fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/bash\nexec "${posix(process.execPath)}" "${posix(path.join(dir, 'stub.cjs'))}" "$@"\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'jq'), `#!/bin/bash\nexec "${posix(process.execPath)}" -e 'const raw=require("fs").readFileSync(0,"utf8").trim(); if(process.argv.includes("-s")){const evs=raw?raw.split(/\\r?\\n/).flatMap((l)=>l.trim()?JSON.parse(l):[]):[]; const f=evs.filter((e)=>(e.event==="labeled"||e.event==="unlabeled")&&e.label&&e.label.name==="owner-approved"); const last=f[f.length-1]; process.stdout.write((last&&last.event==="labeled"&&last.actor&&last.actor.login?last.actor.login:"")+"\\n");} else {const d=JSON.parse(raw||"{}"); process.stdout.write(String(d.securityDiffHash||"")+"\\n");}' -- "$@"\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), lines.slice(at + 1).map((l) => l.slice(10)).join('\n'));
	const BEFORE = '1'.repeat(40);
	const HEAD = '2'.repeat(40);
	const run = (o = {}) => {
		const files = o.files || ['.github/workflows/ci.yml'];
		const env = {
			...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'o/r', PR: '5', CHANGED: String(files.length),
			ACTION: o.action || 'synchronize', LABEL: o.label || '', BEFORE: o.before ?? BEFORE, HEAD, SENDER: o.sender || 'dev', OWNER: 'owner',
			STUB_TARBALL: o.tarball || tarball,
			STUB_REPO_ROOT: path.resolve('.'),
			STUB_REF_CONTENTS: JSON.stringify(o.refContents || {}),
			STUB_BEFORE_FILES: JSON.stringify(o.beforeFiles || files),
			STUB_EVENTS: JSON.stringify(o.events || [{ event: 'labeled', label: { name: 'owner-approved' }, actor: { login: 'owner' } }]),
			STUB_FILES: JSON.stringify(files),
			STUB_PULL: JSON.stringify(o.pull || { head: { sha: HEAD, ref: 'feat/v260', repo: { full_name: 'o/r' } }, labels: ['owner-approved'] }),
			STUB_HEAD_PULLS: JSON.stringify(o.headPulls || [{ number: 5 }]),
			STUB_RUNS: JSON.stringify(o.runs || [{ id: 100, created_at: '2026-12-26T01:00:00Z', head_sha: BEFORE, head_branch: 'feat/v260', head_repository: { full_name: 'o/r' }, conclusion: 'success', pull_requests: [] }]),
			STUB_COMPARE: JSON.stringify(o.compare || { status: 'ahead', files: [{ filename: 'docs/evals/results/recall-scores.md' }, { filename: 'docs/builds/2.6.0.cifix.jsonl' }] }),
		};
		return spawnSync(bash, ['run.sh'], { cwd: dir, env, encoding: 'utf8' });
	};
	const refused = (r, why) => {
		assert.doesNotMatch(`${r.stdout}${r.stderr}`, /STUB_/, `${why}: the stub saw a filter it needs: ${r.stdout}${r.stderr}`);
		assert.equal(r.status, 1, `${why}: ${r.stdout}${r.stderr}`);
		assert.match(r.stdout + r.stderr, /this PR changes a protected path: only the owner applying owner-approved passes it \(event: (?:synchronize|reopened)\)/, why); // pin: 2
	};
	const ok = run();
	assert.equal(ok.status, 0, `record files after a successful BEFORE run pass: ${ok.stdout}${ok.stderr}`);
	assert.match(ok.stdout, /carried over from 1{40}/);
	const pulls = {
		fork: { head: { sha: HEAD, ref: 'feat/v260', repo: { full_name: 'fork/r' } }, labels: ['owner-approved'] },
		noLabel: { head: { sha: HEAD, ref: 'feat/v260', repo: { full_name: 'o/r' } }, labels: [] },
		oddRef: { head: { sha: HEAD, ref: 'feat/$(x)', repo: { full_name: 'o/r' } }, labels: ['owner-approved'] },
	};
	const runOf = (conclusion, over = {}) => ({ id: 100, created_at: '2026-12-26T01:00:00Z', head_sha: BEFORE, head_branch: 'feat/v260', head_repository: { full_name: 'o/r' }, conclusion, pull_requests: [], ...over });
	const cases = [
		['no BEFORE sha (the old behaviour)', { before: '' }],
		['a BEFORE that is not 40-hex', { before: 'abc' }],
		['a reopened event is no push', { action: 'reopened' }],
		['a fork PR', { pull: pulls.fork }],
		['no owner-approved label', { pull: pulls.noLabel }],
		['a head ref with shell syntax', { pull: pulls.oddRef }],
		['a second PR from the same branch', { headPulls: [{ number: 5 }, { number: 99 }] }],
		['a failing BEFORE run', { runs: [runOf('failure')] }],
		['a BEFORE run of another branch', { runs: [runOf('success', { head_branch: 'feat/other' })] }],
		['a BEFORE run of another repo', { runs: [runOf('success', { head_repository: { full_name: 'fork/r' } })] }],
		['a newer failed run at BEFORE after an older success', { runs: [runOf('success'), runOf('failure', { id: 101, created_at: '2026-12-26T02:00:00Z' })] }],
		['no BEFORE run at all', { runs: [] }],
		['a diverged compare', { compare: { status: 'diverged', files: [{ filename: 'docs/evals/results/recall-scores.md' }] } }],
		['an identical compare with no files', { compare: { status: 'identical', files: [] } }],
		['300 files', { compare: { status: 'ahead', files: Array.from({ length: 300 }, (_, i) => ({ filename: `docs/builds/2.6.${i}.json` })) } }],
		['a file outside the allowlist', { compare: { status: 'ahead', files: [{ filename: 'docs/evals/results/recall-scores.md' }, { filename: 'user/kit-hooks/agent-model.cjs' }] } }],
		['a protected path in the push', { compare: { status: 'ahead', files: [{ filename: '.github/workflows/ci.yml' }] } }],
		['a rename from a protected path into an allowlisted one', { compare: { status: 'ahead', files: [{ filename: 'docs/evals/results/recall-scores.md', previous_filename: '.github/workflows/ci.yml' }] } }],
		['a control character in a file name', { compare: { status: 'ahead', files: [{ filename: 'docs/evals/results/recall-scores.md\x07' }] } }],
		['untrusted label actor in Events API', { events: [{ event: 'labeled', label: { name: 'owner-approved' }, actor: { login: 'mallory' } }] }],
		['a build record of another shape', { compare: { status: 'ahead', files: [{ filename: 'docs/builds/2.6.0.cifix.jsonl.sh' }] } }],
		['BEFORE..HEAD transitive security helper change causes sec_hash mismatch', {
			files: ['.github/workflows/ci.yml', 'user/kit-tools/safe-read.mjs'],
			beforeFiles: ['.github/workflows/ci.yml'],
			compare: { status: 'ahead', files: [{ filename: 'user/kit-tools/safe-read.mjs' }] },
			refContents: { [HEAD]: { 'user/kit-tools/safe-read.mjs': `${read('user/kit-tools/safe-read.mjs')}\n// tampered in HEAD\n` } },
		}],
	];
	for (const [why, over] of cases) refused(run(over), why);

	// Bootstrap fail-closed: base tarball without scripts/security-contract-verify.mjs sets hit=$files and refuses unlabeled push.
	const noVer = run({
		files: ['scripts/spawn-check.mjs'],
		tarball: tarballNoVerifier,
		pull: pulls.noLabel,
	});
	assert.equal(noVer.status, 1, `missing base verifier must fail closed: ${noVer.stdout}${noVer.stderr}`);
	assert.match(noVer.stdout, /origin\/main lacks scripts\/security-contract-verify\.mjs: failing closed to owner-approved/); // pin: 2

	// Non-bypassable verifier violation: tampered ci.yml exits 1 even when owner applies owner-approved.
	const tamperedCi = read('.github/workflows/ci.yml').replace(/- name: Secret scan\r?\n/, '- name: Secret scan\n        continue-on-error: true\n');
	const secFail = run({
		action: 'labeled',
		label: 'owner-approved',
		sender: 'owner',
		files: ['.github/workflows/ci.yml'],
		refContents: { [HEAD]: { '.github/workflows/ci.yml': tamperedCi } },
	});
	assert.equal(secFail.status, 1, `verifier violation must exit 1 even with owner-approved: ${secFail.stdout}${secFail.stderr}`);
	assert.match(secFail.stdout + secFail.stderr, /security-contract-verify failed on PR security-surface blobs \(non-bypassable\)/);
});

// why: pin: the carry-over reads the runs list, so the guard asks for actions: read and binds the run to BEFORE, head_branch and head_repository (#225-C4)
test('workflow-guard.yml asks for actions: read and binds the BEFORE run by sha, head branch and head repository, never by pull_requests', () => {
	const g = read('.github/workflows/workflow-guard.yml').replace(/\r\n/g, '\n');
	assert.match(g, /^  actions: read$/m);
	assert.doesNotMatch(g, /^  [a-z-]+: write$/m, 'every scope stays read-only');
	assert.match(g, /BEFORE: \$\{\{ github\.event\.before \}\}/);
	assert.ok(g.includes('select(.head_sha == "\'"$BEFORE"\'" and .head_branch == "\'"$head_ref"\'" and (.head_repository.full_name // "") == "\'"$REPO"\'")'), 'the run is bound to BEFORE, the head branch and the head repo'); // pin: 1
	assert.ok(g.includes('sort_by([.created_at // "", .id // 0]) | last | (.conclusion == "success")'), 'the latest run decides'); // pin: 1
	assert.doesNotMatch(g, /\.pull_requests/, 'a pull_request_target run lists no pull_requests, so none is read');
});
