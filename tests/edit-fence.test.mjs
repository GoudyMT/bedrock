// edit-fence.cjs, the lead read-only rule (#202-E2E R1): the top-level Lead edits no tracked file of the worktree. It keeps its
// scratch and auto-memory folders and the three plan state files (lead-state.json, flow.jsonl, lead-checklist.jsonl). The mode is
// "shadow" (log a lead-ro-shadow row, let the write pass) until the base kit.config.json reads leadEditFence "enforce"; the env
// KIT_LEAD_EDIT_FENCE=enforce can only tighten it. A builder, tester or writer is judged by its unit list, as before.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const HOOK = path.resolve('user/kit-hooks/edit-fence.cjs');
const ID = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };

function envFor(home, extra = {}) {
	const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), KIT_CLAUDE_HOME: path.join(home, '.claude'), ...ID, ...extra };
	if (!Object.hasOwn(extra, 'KIT_LEAD_EDIT_FENCE')) delete env.KIT_LEAD_EDIT_FENCE;
	return env;
}
function git(cwd, args, home) {
	const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: envFor(home), encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}

// A repo with tracked files, plus an isolated home that holds the lead's two outside folders.
function mkRepo(config = null) {
	const home = kitTemp.makeTemp('edit-fence-home-');
	const root = kitTemp.makeTemp('edit-fence-repo-');
	git(root, ['init', '-q', '-b', 'main'], home);
	for (const [rel, text] of Object.entries({ 'src/a.mjs': '// a\n', 'docs/note.md': 'n\n', 'plans/B1/lead-state.json': '{}\n', 'plans/B1/flow.jsonl': '', 'plans/B1/lead-checklist.jsonl': '' })) {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), text);
	}
	git(root, ['add', '-A'], home);
	git(root, ['commit', '-q', '-m', 'base'], home);
	if (config !== null) {
		fs.writeFileSync(path.join(root, 'kit.config.json'), config);
		git(root, ['add', 'kit.config.json'], home);
		git(root, ['commit', '-q', '-m', 'config'], home);
		git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD'], home);
	}
	fs.mkdirSync(path.join(home, '.t3', 'scratch'), { recursive: true });
	fs.mkdirSync(path.join(home, '.claude', 'projects', 'p', 'memory'), { recursive: true });
	return { root, home, common: git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], home) };
}

// One hook call: exit code and stderr. extra is merged into the input (agent_id and agent_type for a subagent; none for the lead).
function run({ root, home }, tool_name, tool_input, { env = {}, extra = {} } = {}) {
	const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: root, ...extra }), cwd: root, env: envFor(home, env), encoding: 'utf8' });
	return { code: r.status, err: r.stderr };
}
const edit = (repo, rel) => run(repo, 'Edit', { file_path: path.join(repo.root, rel), old_string: 'a', new_string: 'b' });
const rows = (repo) => {
	const file = path.join(repo.common, 'kit-guard-open.log');
	return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.cause === 'lead-ro-shadow') : [];
};

// why: catches the lead editing a tracked file once leadEditFence reads enforce, or its plan state files being fenced with it
test('edit-fence enforce: the lead is refused a tracked file, and keeps its three plan files, scratch and auto-memory', () => {
	const repo = mkRepo('{"leadEditFence":"enforce"}\n');
	const refused = edit(repo, 'src/a.mjs');
	assert.equal(refused.code, 2, `a tracked source file is refused: ${refused.err}`);
	assert.match(refused.err, /the lead is read-only/);
	assert.match(refused.err, /Safe alt: hand it to a builder/);
	assert.ok(Buffer.byteLength(refused.err) <= 200, 'a short refusal');
	assert.equal(edit(repo, 'docs/note.md').code, 2, 'a doc is tracked work too');
	assert.equal(run(repo, 'Write', { file_path: path.join(repo.root, 'src/new.mjs'), content: 'x\n' }).code, 2, 'a new file is refused as well');

	for (const plan of ['plans/B1/lead-state.json', 'plans/B1/flow.jsonl', 'plans/B1/lead-checklist.jsonl']) {
		assert.equal(edit(repo, plan).code, 0, `${plan} stays writable`);
	}
	assert.equal(edit(repo, 'plans/B1/other.json').code, 2, 'only the three named plan files are open');
	assert.equal(edit(repo, 'plans/B1/sub/lead-state.json').code, 2, 'the name alone is not enough: it sits straight under plans/<build>/');

	const scratch = path.join(repo.home, '.t3', 'scratch', 'notes.md');
	const memory = path.join(repo.home, '.claude', 'projects', 'p', 'memory', 'm.md');
	assert.equal(run(repo, 'Write', { file_path: scratch, content: 'x\n' }).code, 0, 'scratch stays writable');
	assert.equal(run(repo, 'Write', { file_path: memory, content: 'x\n' }).code, 0, 'auto-memory stays writable');
	assert.equal(rows(repo).length, 0, 'enforce writes no shadow row');
});

// why: catches a shell write, which names no file, slipping past the lead fence that an Edit meets
test('edit-fence enforce: the lead\'s shell writes meet the same rule; reads, scratch and plan files pass', () => {
	const repo = mkRepo('{"leadEditFence":"enforce"}\n');
	const sh = (command) => run(repo, 'Bash', { command });
	assert.equal(sh('echo x > src/a.mjs').code, 2, 'a redirect into a tracked file is refused');
	assert.equal(sh('echo x >> docs/note.md').code, 2, 'an append is refused');
	assert.equal(sh('cat src/a.mjs').code, 0, 'a read passes');
	assert.equal(sh('git status').code, 0, 'a command that writes nothing passes');
	assert.equal(sh('echo x > plans/B1/flow.jsonl').code, 0, 'a plan state file passes');
	const scratchFile = path.join(repo.home, '.t3', 'scratch', 'n.txt').replace(/\\/g, '/');
	assert.equal(sh(`echo x > ${scratchFile}`).code, 0, 'the scratch folder passes');
});

// why: catches enforce turning on from a missing or misspelled key, or the env being able to loosen an enforced base
test('edit-fence shadow: the default lets the lead write and logs one lead-ro-shadow row; only the exact word or the env enforces', () => {
	const none = mkRepo();
	assert.equal(edit(none, 'src/a.mjs').code, 0, 'no origin/main reads shadow');
	const row = rows(none);
	assert.equal(row.length, 1, 'one row for the one would-be refusal');
	assert.equal(row[0].hook, 'edit-fence');
	assert.equal(row[0].wouldDeny, true);
	assert.equal(row[0].file.replace(/\\/g, '/'), 'src/a.mjs');
	assert.equal(edit(none, 'plans/B1/lead-state.json').code, 0);
	assert.equal(rows(none).length, 1, 'an allowed plan file writes no row');

	assert.equal(edit(mkRepo('{}\n'), 'src/a.mjs').code, 0, 'an absent key reads shadow');
	assert.equal(edit(mkRepo('{"leadEditFence":"Enforce"}\n'), 'src/a.mjs').code, 0, 'a misspelling reads shadow');
	assert.equal(edit(mkRepo('{"leadEditFence":"on"}\n'), 'src/a.mjs').code, 0, 'any other word reads shadow');
	assert.equal(edit(mkRepo('not json\n'), 'src/a.mjs').code, 0, 'an unreadable config reads shadow');

	const tight = mkRepo('{"leadEditFence":"shadow"}\n');
	assert.equal(run(tight, 'Edit', { file_path: path.join(tight.root, 'src/a.mjs'), old_string: 'a', new_string: 'b' }, { env: { KIT_LEAD_EDIT_FENCE: 'enforce' } }).code, 2, 'the env tightens a shadow base');
	const loose = mkRepo('{"leadEditFence":"enforce"}\n');
	assert.equal(run(loose, 'Edit', { file_path: path.join(loose.root, 'src/a.mjs'), old_string: 'a', new_string: 'b' }, { env: { KIT_LEAD_EDIT_FENCE: 'shadow' } }).code, 2, 'nothing in env loosens an enforced base');

	const shell = mkRepo();
	assert.equal(run(shell, 'Bash', { command: 'echo x > src/a.mjs' }).code, 0, 'a shell write passes under shadow');
	assert.ok(rows(shell).length >= 1, 'and is logged');
});

// why: guard proof: catches a builder or tester being judged by the lead rule, or a subagent being handed the lead's own-folder allowlist
// planted: {"file":"user/kit-hooks/edit-fence.cjs","was":"const isLead = !input.agent_id && !LISTED_ROLE.test(String(input.agent_type));","to":"const isLead = true;"}
test('edit-fence: a subagent is not the lead; its unit list still decides, under enforce or shadow', () => {
	const repo = mkRepo('{"leadEditFence":"enforce"}\n');
	const builder = { agent_id: 'b-1', agent_type: 'builder' };
	const noList = run(repo, 'Edit', { file_path: path.join(repo.root, 'src/a.mjs'), old_string: 'a', new_string: 'b' }, { extra: builder });
	assert.equal(noList.code, 2, 'a builder with no unit list is stopped by the list rule');
	assert.match(noList.err, /has no file list/, 'the list rule answers, not the lead rule');
	assert.doesNotMatch(noList.err, /lead is read-only/);

	fs.writeFileSync(path.join(repo.common, 'kit-unit-files.txt'), 'src/a.mjs\n');
	assert.equal(run(repo, 'Edit', { file_path: path.join(repo.root, 'src/a.mjs'), old_string: 'a', new_string: 'b' }, { extra: builder }).code, 0, 'a listed file passes for the builder');
	assert.equal(run(repo, 'Edit', { file_path: path.join(repo.root, 'docs/note.md'), old_string: 'n', new_string: 'm' }, { extra: builder }).code, 2, 'an unlisted file is still refused');

	const scratch = path.join(repo.home, '.t3', 'scratch', 'sub.md');
	const sub = run(repo, 'Write', { file_path: scratch, content: 'x\n' }, { extra: builder });
	assert.equal(sub.code, 2, 'a subagent never gets the lead\'s own folders: scratch is outside its worktree');
	assert.doesNotMatch(sub.err, /lead is read-only/);
	assert.equal(rows(repo).length, 0, 'no lead row for a subagent call');
});
