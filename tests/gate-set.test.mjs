// The recall gate runner (scripts/recall-gate.mjs) and the two gate fixtures under docs/evals. Each runner test works in
// a git repo it makes itself, with a throwaway home. What runs there is the kit's own runner when the kit folder holds
// a .git entry, so the tests reach its lines. A bare copy of a commit holds no commit for the runner to compare its own
// files with, so there the runner is a copy that this file commits in another repo it makes. A missing script fails on an
// assertion, and every refusal also asks for the refusal line, so a bare exit 1 never passes.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { gateModel } from '../scripts/recall.mjs';

kitTemp.sessionRoot();
const KIT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GATE = path.join(KIT_ROOT, 'scripts', 'recall-gate.mjs');
const SCENARIOS = path.join(KIT_ROOT, 'docs', 'evals', 'ambition-scenarios.md');
const GATE_MAP = path.join(KIT_ROOT, 'docs', 'evals', 'gate-map.json');
const NO_GATE = 'scripts/recall-gate.mjs does not exist';
const REFUSED = 'recall-gate: refused: ';
const USAGE = 'usage: node scripts/recall-gate.mjs';
const LOCK_NAME = 'kit-gate-lock.json';
const SCORE_FILES = [
	'scripts/recall.mjs',
	'scripts/recall-score.mjs',
	'scripts/recall-behave.mjs',
	'docs/evals/recall-questions.md',
	'docs/evals/recall-scorer-brief.md',
	'docs/evals/behaviour-scenarios.json',
];
const SMOKE = ['lab', '--smoke', '--base', 'HEAD~1'];
const SMOKE_JSON = [...SMOKE, '--json'];
// Fixed, different and long past, so a stamp taken from the run or from the other commit never matches.
const FIRST_AT = '2001-02-03T04:05:06+02:00';
const SECOND_AT = '2002-03-04T05:06:07-03:00';
// A modified time a test can set on a file and set again after an edit.
// fs.utimesSync takes seconds since 1970; this is 2001-02-03T04:05:06Z.
const PAST = 981173106;

function childEnv(home, extra = {}) {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (/^GIT_/i.test(key) || /^KIT_GATE_MODEL$/i.test(key)) continue;
		env[key] = value;
	}
	return { ...env, HOME: home, USERPROFILE: home, ...extra };
}

function git(ctx, args, extra = {}) {
	const r = spawnSync('git', args, { cwd: ctx.repo, env: childEnv(ctx.home, extra), encoding: 'utf8', timeout: 60000 });
	assert.equal(r.status, 0, `fixture git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}

function put(dir, rel, text) {
	const file = path.join(dir, ...rel.split('/'));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

function commitAll(ctx, subject, committedAt) {
	git(ctx, ['add', '-A']);
	git(ctx, ['commit', '-q', '-m', subject], { GIT_COMMITTER_DATE: committedAt });
}

// The commit's own stamp, spelled as git prints it.
const committedStamp = (ctx, ref) => git(ctx, ['show', '-s', '--format=%cI', ref]);

// The runner and the local files it loads. Copies committed in a fixture make that fixture the runner's own kit.
const KIT_COPY = ['scripts/recall-gate.mjs', 'scripts/recall.mjs', 'scripts/script-util-core.mjs', 'user/kit-tools/safe-spawn.cjs'].filter((rel) => fs.existsSync(path.join(KIT_ROOT, rel)));
// The two index marks that make git status pass over an edit: how to set each one, and how to take it off.
const HIDING_MARKS = [
	['--assume-unchanged', '--no-assume-unchanged'],
	['--skip-worktree', '--no-skip-worktree'],
];

// Two commits on main, so HEAD~1 and HEAD differ. `tracked` names more files for the first commit, and `copied` names
// kit files that go into it with the bytes they have in the kit's working tree.
function fixture(tracked = [], copied = []) {
	const root = kitTemp.makeTemp('gate-set-');
	const ctx = { root, repo: path.join(root, 'repo'), home: path.join(root, 'home') };
	const hooks = path.join(root, 'no-hooks');
	for (const dir of [ctx.repo, ctx.home, hooks]) fs.mkdirSync(dir);
	git(ctx, ['init', '-q', '-b', 'main']);
	for (const [key, value] of [
		['user.name', 'Fixture'],
		['user.email', 'fixture@example.invalid'],
		['core.hooksPath', hooks],
		['core.autocrlf', 'false'],
		['commit.gpgsign', 'false'],
		['tag.gpgsign', 'false'],
		['gc.auto', '0'],
		['maintenance.auto', 'false'],
	]) git(ctx, ['config', key, value]);
	put(ctx.repo, 'README.md', 'fixture\n');
	put(ctx.repo, 'notes/plain.txt', 'an unrelated file that a rename moves\n');
	for (const rel of tracked) put(ctx.repo, rel, `score file ${rel}\n`);
	// Git holds these files with LF; a Windows checkout may have turned them into CRLF, so they go in as git holds them.
	for (const rel of copied) put(ctx.repo, rel, Buffer.from(fs.readFileSync(path.join(KIT_ROOT, rel)).toString('latin1').replace(/\r\n/g, '\n'), 'latin1'));
	commitAll(ctx, 'first', FIRST_AT);
	put(ctx.repo, 'README.md', 'fixture, second\n');
	commitAll(ctx, 'second', SECOND_AT);
	ctx.lock = path.join(ctx.repo, '.git', LOCK_NAME);
	return ctx;
}

// The runner a test runs unless it names another: the kit's own when the kit folder holds a .git entry (a folder or a
// file), else a copy committed in a repo made on first use and shared, since a bare copy of a commit has no commit for
// the runner to compare scripts/recall.mjs with. It is never the repo under test.
let kitRepo = null;
function committedRunner() {
	if (fs.existsSync(path.join(KIT_ROOT, '.git'))) return GATE;
	kitRepo ??= fixture([], KIT_COPY);
	return path.join(kitRepo.repo, 'scripts', 'recall-gate.mjs');
}

function runGate(ctx, args, { cwd = ctx.repo, env = {}, gate = committedRunner() } = {}) {
	const r = spawnSync(process.execPath, [gate, ...args],{ cwd, env: childEnv(ctx.home, env), encoding: 'utf8', timeout: 60000 });
	return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const shown = (r) => `status ${r.status}; stdout ${JSON.stringify(r.stdout)}; stderr ${JSON.stringify(r.stderr)}`;

function assertPasses(r, what) {
	assert.equal(r.status, 0, `${what}: expected exit 0; ${shown(r)}`);
}

// A refusal: exit 1, nothing on stdout, and one stderr line that names what was refused.
function assertRefused(r, named, what) {
	assert.equal(r.status, 1, `${what}: expected exit 1; ${shown(r)}`);
	assert.equal(r.stdout, '', `${what}: stdout not empty; ${shown(r)}`);
	const lines = r.stderr.split(/\r?\n/).filter(Boolean);
	assert.equal(lines.length, 1, `${what}: expected one stderr line; ${shown(r)}`);
	assert.ok(lines[0].startsWith(REFUSED), `${what}: no refusal prefix; ${shown(r)}`);
	const rest = lines[0].slice(REFUSED.length).toLowerCase();
	assert.ok(rest.includes(named.toLowerCase()), `${what}: line must name ${named}; ${shown(r)}`);
}

function assertUsage(r, what) {
	assert.equal(r.status, 2, `${what}: expected exit 2; ${shown(r)}`);
	assert.ok(r.stderr.split(/\r?\n/).some((line) => line.startsWith(USAGE)), `${what}: no usage line; ${shown(r)}`);
}

function tupleFrom(r, what) {
	assertPasses(r, what);
	let value = null;
	try {
		value = JSON.parse(r.stdout);
	} catch (e) {
		assert.fail(`${what}: stdout is not one JSON value (${e.message}); ${shown(r)}`);
	}
	assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), `${what}: not a JSON object; ${shown(r)}`);
	return value;
}

// Every file in the fixture repo with its bytes. git status may rewrite its own index, so that one file is left out.
function snapshot(repo) {
	const seen = {};
	const walk = (dir, rel) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const name = rel ? `${rel}/${entry.name}` : entry.name;
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				seen[`${name}/`] = '';
				walk(abs, name);
			} else if (name !== '.git/index') seen[name] = fs.readFileSync(abs).toString('base64');
		}
	};
	walk(repo, '');
	return seen;
}

// why: catches recall-gate --base given an option-like ref (U3 refused)
test('recall-gate --base given an option-like ref', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	assertPasses(runGate(ctx, SMOKE), 'control, plain base');
	assertPasses(runGate(ctx, ['lab', '--smoke', '--base=HEAD~1', '--cand', 'HEAD']), 'control, both refs given');

	const leaks = () => fs.readdirSync(ctx.repo).filter((name) => name.startsWith('leak'));
	const output = `--output=${path.join(ctx.repo, 'leak.txt')}`;
	for (const value of [output, '--all', '-p', '-']) {
		for (const [what, args] of [
			['--base spaced', ['lab', '--smoke', '--base', value]],
			['--base joined', ['lab', '--smoke', `--base=${value}`]],
			['--cand spaced', ['lab', '--smoke', '--base', 'HEAD~1', '--cand', value]],
			['--cand joined', ['lab', '--smoke', '--base', 'HEAD~1', `--cand=${value}`]],
		]) {
			assertRefused(runGate(ctx, args), value, `${what} ${value}`);
			assert.deepEqual(leaks(), [], `${what}: git wrote a file`);
		}
	}

	const blob = git(ctx, ['rev-parse', 'HEAD:README.md']);
	for (const value of ['no-such-ref', blob, 'HEAD:README.md', 'HEAD^{tree}']) {
		assertRefused(runGate(ctx, ['lab', '--smoke', '--base', value]), value, `base ${value}`);
		assertRefused(runGate(ctx, ['lab', '--smoke', '--base', 'HEAD~1', '--cand', value]), value, `cand ${value}`);
	}

	for (const [what, args] of [
		['unknown flag', [...SMOKE, '--nope']],
		['no label', ['--smoke', '--base', 'HEAD~1']],
		['no --base', ['lab', '--smoke']],
		['bare --base', ['lab', '--smoke', '--base']],
		['bare --cand', [...SMOKE, '--cand']],
		['bare --probe', [...SMOKE, '--probe']],
	]) assertUsage(runGate(ctx, args), what);
});

// why: catches recall-gate with a rename whose new side matches RULER (U3 refused)
test('recall-gate with a rename whose new side matches RULER', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	put(ctx.repo, 'docs/plans/x.md', 'an untracked plan\n');
	put(ctx.repo, 'README.md', 'fixture, changed\n');
	assertPasses(runGate(ctx, SMOKE), 'control, other dirty files');

	const move = (at, from, to) => {
		fs.mkdirSync(path.dirname(path.join(at.repo, to)), { recursive: true });
		git(at, ['mv', from, to]);
	};
	const stagedRename = (at, from, to) => {
		move(at, from, to);
		const status = git(at, ['status', '--porcelain', '-uall']);
		assert.ok(status.includes(`${from} -> ${to}`), `fixture: no staged rename in ${status}`);
	};
	stagedRename(ctx, 'notes/plain.txt', 'notes/moved.txt');
	assertPasses(runGate(ctx, SMOKE), 'control, unrelated rename');
	move(ctx, 'notes/moved.txt', 'notes/plain.txt');

	for (const file of SCORE_FILES) {
		stagedRename(ctx, 'notes/plain.txt', file);
		assertRefused(runGate(ctx, SMOKE), file, `rename onto ${file}`);
		move(ctx, file, 'notes/plain.txt');
		assertPasses(runGate(ctx, SMOKE), `control, ${file} undone`);
	}

	const held = fixture(SCORE_FILES);
	assertPasses(runGate(held, SMOKE), 'control, committed score files');
	for (const file of SCORE_FILES) {
		stagedRename(held, file, 'notes/away.txt');
		assertRefused(runGate(held, SMOKE), file, `rename away from ${file}`);
		move(held, 'notes/away.txt', file);
		assertPasses(runGate(held, SMOKE), `control, ${file} back`);
	}

	// A marked file can be edited while git status says nothing, from the repo top and from a folder under it.
	const marked = fixture(SCORE_FILES);
	const places = [['repo top', marked.repo], ['subfolder', path.join(marked.repo, 'notes')]];
	const hide = (mark, file) => {
		git(marked, ['update-index', mark, file]);
		put(marked.repo, file, 'hidden edit\n');
		assert.equal(git(marked, ['status', '--porcelain', '-uall']), '', `fixture: ${mark} did not hide ${file}`);
	};
	const unhide = (unmark, file, text) => {
		git(marked, ['update-index', unmark, file]);
		put(marked.repo, file, text);
		assert.equal(git(marked, ['status', '--porcelain', '-uall']), '', `fixture: ${file} not restored`);
	};
	for (const [mark, unmark] of HIDING_MARKS) {
		hide(mark, 'notes/plain.txt');
		for (const [where, cwd] of places) {
			assertPasses(runGate(marked, SMOKE, { cwd }), `control, ${mark} on a file that is no score file, ${where}`);
		}
		unhide(unmark, 'notes/plain.txt', 'an unrelated file that a rename moves\n');
	}
	for (const [mark, unmark] of HIDING_MARKS) {
		for (const file of ['scripts/recall-score.mjs', 'docs/evals/recall-questions.md']) {
			hide(mark, file);
			for (const [where, cwd] of places) {
				assertRefused(runGate(marked, SMOKE, { cwd }), file, `${mark} on ${file}, ${where}`);
			}
			unhide(unmark, file, `score file ${file}\n`);
			for (const [where, cwd] of places) {
				assertPasses(runGate(marked, SMOKE, { cwd }), `control, ${mark} off ${file}, ${where}`);
			}
		}
	}
	// A sparse checkout leaves a marked file off the disk and git status says nothing, so a file that cannot be read
	// must not count as unchanged.
	for (const file of ['scripts/recall-score.mjs', 'docs/evals/recall-questions.md']) {
		git(marked, ['update-index', '--skip-worktree', file]);
		const onDisk = path.join(marked.repo, ...file.split('/'));
		fs.rmSync(onDisk);
		assert.ok(!fs.existsSync(onDisk), `fixture: ${file} is still on disk`);
		assert.equal(git(marked, ['status', '--porcelain', '-uall']), '', `fixture: git status sees that ${file} is gone`);
		for (const [where, cwd] of places) {
			assertRefused(runGate(marked, SMOKE, { cwd }), file, `skip-worktree and absent ${file}, ${where}`);
		}
		unhide('--no-skip-worktree', file, `score file ${file}\n`);
		for (const [where, cwd] of places) {
			assertPasses(runGate(marked, SMOKE, { cwd }), `control, ${file} back on disk, ${where}`);
		}
	}

	// git status trusts a file's size and times, so an edit that keeps both shows nothing. Without core.trustctime the
	// change time, which no test can set back, is left out of that comparison on every platform.
	const still = fixture(SCORE_FILES);
	git(still, ['config', 'core.trustctime', 'false']);
	const status = () => git(still, ['status', '--porcelain', '-uall']);
	const dated = (file, text) => {
		put(still.repo, file, text);
		fs.utimesSync(path.join(still.repo, ...file.split('/')), PAST, PAST);
	};
	const keptStat = ['docs/evals/recall-questions.md', 'scripts/recall-score.mjs'].map((file) => {
		const original = `score file ${file}\n`;
		const edited = `S${original.slice(1)}`;
		dated(file, original);
		git(still, ['add', '--', file]);
		assert.equal(status(), '', `fixture: ${file} not clean with a past time`);
		return { file, original, edited };
	});
	assertPasses(runGate(still, SMOKE), 'control, score files with a past time');
	const heldId = (file) => git(still, ['rev-parse', `HEAD:${file}`]);
	const assertHidden = (file, original, edited) => {
		const disk = fs.readFileSync(path.join(still.repo, ...file.split('/')));
		assert.equal(disk.length, Buffer.byteLength(original), `fixture: ${file} changed size`);
		assert.notEqual(git(still, ['hash-object', '--', file]), heldId(file), `fixture: ${file} still holds the committed bytes`);
		assert.equal(disk.toString('utf8'), edited, `fixture: ${file} does not hold the edit`);
		assert.equal(status(), '', `fixture: git status sees the edit of ${file}`);
	};
	for (const { file, original, edited } of keptStat) {
		dated(file, edited);
		assertHidden(file, original, edited);
		for (const [where, cwd] of [['repo top', still.repo], ['subfolder', path.join(still.repo, 'notes')]]) {
			assertRefused(runGate(still, SMOKE, { cwd }), file, `same size and time edit of ${file}, ${where}`);
		}
		dated(file, original);
		assert.equal(status(), '', `fixture: ${file} not restored`);
		assertPasses(runGate(still, SMOKE), `control, ${file} restored`);
	}

	// git replace hands out other content for a committed object, so a read of the committed file can show the edit.
	const replaced = (file, original, edited, hidden) => {
		const what = `replaced blob of ${file}, ${hidden ? 'edit hidden' : 'edit shown'}`;
		const id = heldId(file);
		dated(file, edited);
		const other = git(still, ['hash-object', '-w', '--', file]);
		assert.notEqual(other, id, `fixture: ${what}: both blobs are one`);
		git(still, ['replace', id, other]);
		assert.equal(git(still, ['cat-file', 'blob', `HEAD:${file}`]), edited.trim(), `fixture: ${what}: the replace ref is not in force`);
		assert.equal(git(still, ['--no-replace-objects', 'cat-file', 'blob', `HEAD:${file}`]), original.trim(), `fixture: ${what}: the commit changed`);
		if (hidden) assertHidden(file, original, edited);
		else assert.ok(status().endsWith(file), `fixture: ${what}: git status does not list it`);
		assertRefused(runGate(still, SMOKE), file, what);
		git(still, ['replace', '-d', id]);
		dated(file, original);
		assert.equal(status(), '', `fixture: ${what}: not restored`);
		assertPasses(runGate(still, SMOKE), `control, ${what}, undone`);
	};
	for (const { file, original, edited } of keptStat) {
		replaced(file, original, `${original}one more line\n`, false);
		replaced(file, original, edited, true);
	}
});

// why: catches recall-gate with a corrupt gate lock or a lock for another branch (U3 refused)
test('recall-gate with a corrupt gate lock or a lock for another branch', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	assertPasses(runGate(ctx, SMOKE), 'control, no lock');
	for (const text of ['{}', '{"owner":"x"}', '{"branch":"main"}']) {
		fs.writeFileSync(ctx.lock, text);
		assertPasses(runGate(ctx, SMOKE), `control, lock ${text}`);
	}
	for (const text of ['{"branch":', 'not json', '', '[]', '[{"branch":"main"}]', 'null', '"main"', '7', '{"branch":"other"}', '{"branch":"MAIN-2"}']) {
		fs.writeFileSync(ctx.lock, text);
		assertRefused(runGate(ctx, SMOKE), LOCK_NAME, `lock ${JSON.stringify(text)}`);
	}

	git(ctx, ['checkout', '-q', '--detach']);
	fs.writeFileSync(ctx.lock, '{}');
	assertPasses(runGate(ctx, SMOKE), 'control, detached with no branch field');
	fs.writeFileSync(ctx.lock, '{"branch":"main"}');
	assertRefused(runGate(ctx, SMOKE), LOCK_NAME, 'detached HEAD with a branch field');
	git(ctx, ['checkout', '-q', 'main']);

	const linked = path.join(ctx.root, 'linked');
	git(ctx, ['worktree', 'add', '-q', '-b', 'side', linked]);
	fs.writeFileSync(ctx.lock, '{"branch":"side"}');
	assertPasses(runGate(ctx, SMOKE, { cwd: linked }), 'control, linked worktree on its own branch');
	for (const text of ['{"branch":"main"}', '{broken']) {
		fs.writeFileSync(ctx.lock, text);
		assertRefused(runGate(ctx, SMOKE, { cwd: linked }), LOCK_NAME, `linked worktree, lock ${text}`);
	}
});

// why: catches recall-gate passing a lock for another branch kept in the repo's .kit folder, where the hooks also read it
test('recall-gate refuses a lock for another branch at each .kit lock path the hooks read', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	fs.mkdirSync(path.join(ctx.repo, '.kit'));
	for (const name of ['gate-lock.json', 'kit-gate-lock.json']) {
		const file = path.join(ctx.repo, '.kit', name);
		fs.writeFileSync(file, '{"plan":"none","branch":"other-branch"}');
		assertRefused(runGate(ctx, SMOKE), 'the gate lock is for another branch', `.kit/${name}, a lock for another branch`);
		fs.writeFileSync(file, '{"plan":"none","branch":"main"}');
		assertPasses(runGate(ctx, SMOKE), `control, .kit/${name} names the current branch`);
		fs.writeFileSync(file, '{"plan":"none"}');
		assertPasses(runGate(ctx, SMOKE), `control, .kit/${name} with no branch field`);
		fs.rmSync(file);
	}
});

// why: catches recall-gate without --smoke and a missing --probe folder or fixtures (U3 exit)
test('recall-gate without --smoke and a missing --probe folder or fixtures', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	const full = ['lab', '--base', 'HEAD~1'];
	const probe = (name, files) => {
		const dir = path.join(ctx.root, name);
		fs.mkdirSync(dir);
		for (const file of files) put(dir, file, file.endsWith('.json') ? '{}\n' : 'fixture\n');
		return dir;
	};
	assertRefused(runGate(ctx, full), 'probe', 'no --probe flag');
	const asFile = path.join(ctx.root, 'probe-file.md');
	fs.writeFileSync(asFile, 'a file, not a folder\n');
	for (const [what, dir] of [
		['absent folder', path.join(ctx.root, 'probe-absent')],
		['a plain file', asFile],
		['empty folder', probe('probe-empty', [])],
		['only markdown', probe('probe-md', ['one.md'])],
		['only behaviour fixtures', probe('probe-behave', ['one.behave.json'])],
		['plain json beside markdown', probe('probe-json', ['one.md', 'behave.json', 'one.json'])],
	]) {
		assertRefused(runGate(ctx, [...full, '--probe', dir]), dir, what);
		assertRefused(runGate(ctx, [...full, `--probe=${dir}`]), dir, `${what}, joined`);
	}

	const ready = probe('probe-ready', ['one.md', 'one.behave.json']);
	for (const args of [[...full, '--probe', ready], [...full, `--probe=${ready}`]]) {
		const r = runGate(ctx, args);
		assertPasses(r, 'control, complete probe');
		assert.ok(r.stdout.includes('no sessions ran'), `plain output: missing session note; ${shown(r)}`);
	}
	const whole = tupleFrom(runGate(ctx, [...full, '--probe', ready, '--json']), 'full run as JSON');
	assert.equal(whole.smoke, false, 'full run: smoke must be false');
	assert.equal(whole.timestamp, committedStamp(ctx, 'HEAD'), 'full run: HEAD commit stamp');
	assertPasses(runGate(ctx, SMOKE), 'control, smoke with no probe');
});

// why: catches recall-gate run with --smoke and --json flags (U3 a)
test('recall-gate run with --smoke and --json flags', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	const first = git(ctx, ['rev-parse', 'HEAD~1']);
	const second = git(ctx, ['rev-parse', 'HEAD']);
	git(ctx, ['tag', '-a', '-m', 'tagged', 'v-first', first]);
	const before = snapshot(ctx.repo);
	const seat = tupleFrom(runGate(ctx, SMOKE_JSON), 'default model');

	assert.equal(seat.label, 'lab', 'label field');
	assert.equal(seat.smoke, true, 'smoke field');
	assert.equal(seat.base, first, 'base: full base commit');
	assert.equal(seat.commitSha, second, 'commitSha: default is HEAD');
	assert.match(String(seat.seatHash), /^[0-9a-f]{64}$/, 'seatHash: 64 hex');
	assert.equal(seat.provider, 'anthropic', 'provider field');
	assert.equal(seat.modelFamily, 'anthropic', 'modelFamily field');
	assert.equal(seat.model, gateModel({}), 'model: the pinned gate model');
	assert.equal(seat.reasoningOption, 'medium', 'reasoningOption field');
	assert.match(String(seat.timestamp), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/, 'timestamp: ISO 8601');
	assert.notEqual(committedStamp(ctx, first), committedStamp(ctx, second), 'fixture: both commits share a stamp');
	assert.equal(seat.timestamp, committedStamp(ctx, second), 'timestamp: HEAD commit stamp');
	assert.equal(seat.control, 0, 'control field');
	assert.equal(seat.sessions, 0, 'sessions field');

	const older = tupleFrom(runGate(ctx, ['other', '--smoke', '--json', '--base', 'v-first', '--cand', 'HEAD~1']), 'given cand');
	assert.equal(older.label, 'other', 'label follows the argument');
	assert.equal(older.base, first, 'annotated tag: expected its commit');
	assert.equal(older.commitSha, first, 'commitSha follows --cand');
	assert.equal(older.timestamp, committedStamp(ctx, first), 'timestamp follows --cand');

	const other = 'claude-fable-5-2';
	const swapped = tupleFrom(runGate(ctx, SMOKE_JSON, { env: { KIT_GATE_MODEL: other } }), 'named model');
	assert.equal(swapped.model, gateModel({ KIT_GATE_MODEL: other }), 'model follows KIT_GATE_MODEL');
	assert.match(String(swapped.seatHash), /^[0-9a-f]{64}$/, 'named model seatHash: 64 hex');
	assert.notEqual(swapped.seatHash, seat.seatHash, 'two models: seatHash must differ');
	const unknown = 'claude-unknown-9';
	assertRefused(runGate(ctx, SMOKE_JSON, { env: { KIT_GATE_MODEL: unknown } }), unknown, 'unknown model');
	assert.deepEqual(snapshot(ctx.repo), before, 'fixture repo changed');
});

// why: catches bypass: recall-gate given `--base=<ref>` and a mixed-case RULER path (U3 still)
test('bypass: recall-gate given `--base=<ref>` and a mixed-case RULER path', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	const joined = ['lab', '--smoke', '--base=HEAD~1', '--cand=HEAD'];
	// Near names are not score files: a longer name, and the same tail under another folder.
	put(ctx.repo, 'scripts-old/recall.mjs', 'near name\n');
	put(ctx.repo, 'old/docs/evals/recall-questions.md', 'near name\n');
	put(ctx.repo, 'notes/recall.mjs.bak', 'near name\n');
	assertPasses(runGate(ctx, joined), 'control, near names only');

	// Each file sits in a folder git does not track yet, which a plain status lists by the folder alone.
	for (const file of [
		'Scripts/Recall.MJS',
		'SCRIPTS/recall-score.mjs',
		'scripts/Recall-Behave.Mjs',
		'Docs/Evals/Recall-Questions.MD',
		'docs/EVALS/recall-scorer-brief.md',
		'DOCS/evals/Behaviour-Scenarios.JSON',
	]) {
		const top = path.join(ctx.repo, file.split('/')[0]);
		assert.ok(!fs.existsSync(top), `fixture: ${file} needs a new top folder`);
		put(ctx.repo, file, 'changed score file\n');
		assertRefused(runGate(ctx, joined), file, `untracked ${file}`);
		fs.rmSync(top, { recursive: true, force: true });
		assertPasses(runGate(ctx, joined), `control, ${file} removed`);
	}

	const held = fixture(['Scripts/Recall.mjs']);
	assertPasses(runGate(held, joined), 'control, committed mixed case');
	put(held.repo, 'Scripts/Recall.mjs', 'edited\n');
	assertRefused(runGate(held, joined), 'Scripts/Recall.mjs', 'edited mixed case');

	// This fixture's runner is its own committed copy, so the score pattern it reads lives in a file the test can edit.
	const own = fixture([], KIT_COPY);
	const gate = path.join(own.repo, 'scripts', 'recall-gate.mjs');
	const ownRun = (cwd = own.repo) => runGate(own, joined, { cwd, gate });
	assertPasses(ownRun(), 'control, own copy, clean tree');

	const scoreScript = path.join(own.repo, 'scripts', 'recall.mjs');
	const committed = fs.readFileSync(scoreScript, 'utf8');
	const narrowed = committed.replace(/^(const RULER = .*?)\brecall\|/m, '$1');
	const matchesItself = (text) => {
		const line = /^const RULER = \/(.+)\/([a-z]*);/m.exec(text);
		assert.ok(line, 'fixture: no RULER line in recall.mjs');
		return new RegExp(line[1], line[2]).test('scripts/recall.mjs');
	};
	assert.equal(matchesItself(committed), true, 'fixture: the committed RULER line must match recall.mjs');
	assert.equal(matchesItself(narrowed), false, 'fixture: the edited RULER line still matches recall.mjs');

	fs.writeFileSync(scoreScript, narrowed);
	assertRefused(ownRun(), 'scripts/recall.mjs', 'uncommitted edit that narrows the RULER line');
	fs.writeFileSync(scoreScript, committed);
	assertPasses(ownRun(), 'control, own copy restored');

	// The same edit behind an index mark, so git status shows nothing for it.
	for (const [mark, unmark] of HIDING_MARKS) {
		git(own, ['update-index', mark, 'scripts/recall.mjs']);
		fs.writeFileSync(scoreScript, narrowed);
		assert.equal(git(own, ['status', '--porcelain', '-uall']), '', `fixture: ${mark} did not hide recall.mjs`);
		for (const [where, cwd] of [['repo top', own.repo], ['subfolder', path.join(own.repo, 'notes')]]) {
			assertRefused(ownRun(cwd), 'scripts/recall.mjs', `${mark} hiding a narrowed RULER line, ${where}`);
		}
		git(own, ['update-index', unmark, 'scripts/recall.mjs']);
		fs.writeFileSync(scoreScript, committed);
		assertPasses(ownRun(), `control, ${mark} off recall.mjs`);
	}

	// A checkout that git converts to Windows line endings holds no edit, so the runner must not refuse it.
	git(own, ['config', 'core.autocrlf', 'true']);
	assert.ok(!committed.includes('\r'), 'fixture: the committed recall.mjs holds CR characters, so a CRLF rewrite changes nothing');
	fs.writeFileSync(scoreScript, committed.replace(/\r?\n/g, '\r\n'));
	assert.ok(fs.readFileSync(scoreScript).includes('\r\n'), 'fixture: recall.mjs on disk holds no CR bytes');
	// The index still holds the size of the LF file, and git status goes by that size. Adding the file records the new one,
	// as a converting checkout would, and stores the same blob.
	const heldBlob = git(own, ['rev-parse', 'HEAD:scripts/recall.mjs']);
	git(own, ['add', '--', 'scripts/recall.mjs']);
	assert.ok(git(own, ['ls-files', '-s', '--', 'scripts/recall.mjs']).includes(heldBlob), 'fixture: the index blob of recall.mjs changed');
	assert.equal(git(own, ['status', '--porcelain', '-uall', '--', 'scripts/recall.mjs']), '', 'fixture: git reports the CRLF recall.mjs as changed');
	assertPasses(ownRun(), 'unedited recall.mjs with CRLF line endings');
	git(own, ['config', 'core.autocrlf', 'false']);
	fs.writeFileSync(scoreScript, committed);
	git(own, ['add', '--', 'scripts/recall.mjs']);
	assert.equal(git(own, ['status', '--porcelain', '-uall']), '', 'fixture: own copy not restored');
	assertPasses(ownRun(), 'control, own copy back to its committed line endings');

	// The same narrowing edit, with git told to hand out the edited blob wherever the committed one is asked for.
	fs.writeFileSync(scoreScript, narrowed);
	const edited = git(own, ['hash-object', '-w', '--', 'scripts/recall.mjs']);
	assert.notEqual(edited, heldBlob, 'fixture: the edit left the blob unchanged');
	git(own, ['replace', heldBlob, edited]);
	assert.equal(git(own, ['cat-file', 'blob', 'HEAD:scripts/recall.mjs']), narrowed.trim(), 'fixture: the replace ref is not in force');
	assertRefused(ownRun(), 'scripts/recall.mjs', 'narrowed RULER line behind a replace ref');
	git(own, ['replace', '-d', heldBlob]);
	fs.writeFileSync(scoreScript, committed);
	assert.equal(git(own, ['status', '--porcelain', '-uall']), '', 'fixture: own copy not restored after the replace ref');
	assertPasses(ownRun(), 'control, replace ref removed');
});

// why: catches repeat: recall-gate run with --smoke twice in a row (U3 same)
test('repeat: recall-gate run with --smoke twice in a row', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	const before = snapshot(ctx.repo);
	const [one, two] = [1, 2].map((n) => tupleFrom(runGate(ctx, SMOKE_JSON), `run ${n}`));
	assert.match(String(one.seatHash), /^[0-9a-f]{64}$/, 'seatHash: 64 hex');
	assert.equal(typeof one.timestamp, 'string', 'first run: no timestamp');
	assert.deepEqual(two, one, 'two runs: tuples differ');
	assert.deepEqual(snapshot(ctx.repo), before, 'fixture repo changed');

	put(ctx.repo, SCORE_FILES[0], 'changed score file\n');
	const [first, again] = [runGate(ctx, SMOKE_JSON), runGate(ctx, SMOKE_JSON)];
	assertRefused(first, SCORE_FILES[0], 'first refused run');
	assert.deepEqual(again, first, 'two refused runs: results differ');
});

// why: catches fail-closed: recall-gate given an unreadable gate lock refuses and it is logged (U3 B3-5)
test('fail-closed: recall-gate given an unreadable gate lock refuses and it is logged', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	assertPasses(runGate(ctx, SMOKE_JSON), 'control, no lock');
	// A folder under the lock's name exists and cannot be read as a file.
	fs.mkdirSync(ctx.lock);
	assertRefused(runGate(ctx, SMOKE), LOCK_NAME, 'unreadable lock');
	assertRefused(runGate(ctx, SMOKE_JSON), LOCK_NAME, 'unreadable lock as JSON');
	const probe = path.join(ctx.root, 'probe');
	put(probe, 'one.md', 'fixture\n');
	put(probe, 'one.behave.json', '{}\n');
	assertRefused(runGate(ctx, ['lab', '--base', 'HEAD~1', '--probe', probe]), LOCK_NAME, 'unreadable lock, full run');
	fs.rmdirSync(ctx.lock);
	assertPasses(runGate(ctx, SMOKE_JSON), 'control, lock removed');
	// A link at the lock path that leads to nothing is still a lock: the gate reads the link itself (lstat), so it refuses
	// rather than taking the path for absent. A junction is the link a Windows account can make without a privilege.
	let linked = true;
	try {
		fs.symlinkSync(path.join(ctx.root, 'no-such-lock-target'), ctx.lock, process.platform === 'win32' ? 'junction' : 'file');
	} catch (e) {
		if (e.code !== 'EPERM') throw e;
		linked = false;
		process.stdout.write('skipped: dangling link at the lock path, this Windows account cannot make a link (EPERM)\n');
	}
	if (linked) assertRefused(runGate(ctx, SMOKE_JSON), LOCK_NAME, 'a dangling link at the lock path');
});

// why: pin: each scenario from S1 to H3 heads exactly one section
test('the scenario headings in ambition-scenarios.md read', () => {
	assert.ok(fs.existsSync(SCENARIOS), 'docs/evals/ambition-scenarios.md does not exist');
	const counts = { S1: 0, S2: 0, S3: 0, S4: 0, H1: 0, H2: 0, H3: 0 };
	let fenced = false;
	for (const line of fs.readFileSync(SCENARIOS, 'utf8').split(/\r?\n/)) {
		if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
		if (fenced) continue;
		const found = /^#{2,3}[ \t]+(S[1-4]|H[1-3])(?!\w)/.exec(line);
		if (found) counts[found[1]] += 1;
	}
	assert.deepEqual(counts, { S1: 1, S2: 1, S3: 1, S4: 1, H1: 1, H2: 1, H3: 1 }, 'headings per scenario id');
});

// why: pin: every listed gate has its own id and a script in the repo
test('each gate entry in docs/evals/gate-map.json read', () => {
	assert.ok(fs.existsSync(GATE_MAP), 'docs/evals/gate-map.json does not exist');
	let map = null;
	try {
		map = JSON.parse(fs.readFileSync(GATE_MAP, 'utf8'));
	} catch (e) {
		assert.fail(`gate-map.json is not JSON: ${e.message}`);
	}
	assert.ok(Array.isArray(map?.gates) && map.gates.length > 0, 'gates: expected a filled array');
	const ids = new Set();
	for (const gate of map.gates) {
		const entry = JSON.stringify(gate);
		assert.ok(typeof gate?.id === 'string' && gate.id.trim() !== '', `no id: ${entry}`);
		assert.ok(!ids.has(gate.id), `repeated id: ${entry}`);
		ids.add(gate.id);
		assert.ok(typeof gate.script === 'string' && gate.script !== '', `no script: ${entry}`);
		const inside = !path.posix.isAbsolute(gate.script) && !path.win32.isAbsolute(gate.script) && !/^[A-Za-z]:/.test(gate.script) && !gate.script.split(/[\\/]/).includes('..');
		assert.ok(inside, `script path leaves the repo: ${entry}`);
		const file = path.join(KIT_ROOT, gate.script);
		assert.ok(fs.existsSync(file) && fs.statSync(file).isFile(), `script missing: ${entry}`);
	}
	assert.ok(map.gates.some((gate) => gate.script === 'scripts/recall-gate.mjs'), 'recall-gate.mjs is not listed');
});

// why: guards rule:ci-gate by keeping fixture repos and test-run child envs free of Git auto-maintenance
test('fixture repo disables Git auto-maintenance locally', async () => {
	const ctx = fixture();
	assert.equal(git(ctx, ['config', '--local', '--get', 'gc.auto']), '0');
	assert.equal(git(ctx, ['config', '--local', '--get', 'maintenance.auto']), 'false');
	const { withGitNoMaintenance } = await import('../scripts/test-run.mjs');
	assert.equal(typeof withGitNoMaintenance, 'function', 'test-run.mjs must export withGitNoMaintenance');
	const env = withGitNoMaintenance({});
	assert.equal(env.GIT_CONFIG_COUNT, '2');
});

// why: guards rule:instruments-and-evals - EVT-0288 + SPOF-01 v2 Arm 3a (U5) with SPOF-22: recall-gate.mjs names a seat by the canonical four-family pool, prints the contracts.mjs seat tuple Shift Catcher reads, and stops with a hook fault when the shared quota ledger or the rollback latch is not a plain file
// planted: {"file":"scripts/recall-gate.mjs","was":"const got = resolveGateSeat({ env: process.env, rollbackPath });","to":"const got = resolveLegacySeat({ env: process.env, rollbackPath });"}
test('U5 recall-gate.mjs: SPOF-22 canonical 4-family seats, contracts.mjs --json seatTuple, and hookFault exit 2 on the quota and latch files', async (t) => {
	assert.match(fs.readFileSync(path.resolve('scripts/recall-gate.mjs'), 'utf8'), /const got = resolveGateSeat\(\{ env: process\.env, rollbackPath \}\);/);
const U5_SEAT_KEYS = ['provider', 'modelFamily', 'model', 'reasoningOption'];
const u5Sha = async (text) => (await import('node:crypto')).createHash('sha256').update(text).digest('hex');
const u5Contracts = async () => import(new URL('../user/kit-tools/contracts.mjs', import.meta.url).href);
const u5Core = async () => (await import(new URL('../user/kit-tools/spof22-core.cjs', import.meta.url).href)).default;
const u5Out = (r) => `${r.stdout}${r.stderr}`;
function u5Link(target, link) {
	try { fs.symlinkSync(target, link, 'file'); return true; } catch { /* no file links without privilege */ }
	try { const dir = `${target}-dir`; fs.mkdirSync(dir, { recursive: true }); fs.symlinkSync(dir, link, 'junction'); return true; } catch { return false; }
}

// why: catches recall-gate still printing the hardcoded modelFamily 'claude' (SPOF-22), a seat for a non-Claude gate model at the wrong effort, a sub-floor or mixed-vendor seat that passes, and a --json record without the contracts.mjs seatTuple
await t.test('U5 recall-gate --json names each seat by its canonical family (anthropic/google/openai/xai) and carries the contracts.mjs seatTuple', async () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const { buildSeatTuple } = await u5Contracts();
	const core = await u5Core();
	const ctx = fixture();
	const seat = tupleFrom(runGate(ctx, SMOKE_JSON), 'default seat');
	assert.equal(seat.provider, 'anthropic');
	assert.equal(seat.modelFamily, 'anthropic', 'the canonical family, never the legacy claude');
	assert.equal(seat.modelFamily, core.modelFamilyOf(seat.model), 'the family is spof22-core.cjs modelFamilyOf');
	assert.equal(seat.seatHash, await u5Sha(JSON.stringify(U5_SEAT_KEYS.map((k) => seat[k]))), 'seatHash is sha256 of [provider, modelFamily, model, reasoningOption]');
	assert.ok(seat.seatTuple && typeof seat.seatTuple === 'object', 'the --json record carries seatTuple');
	assert.deepEqual(seat.seatTuple, buildSeatTuple({ provider: seat.provider, model: seat.model, reasoningOption: seat.reasoningOption, commitSha: seat.commitSha, timestamp: seat.timestamp }), 'seatTuple is contracts.mjs buildSeatTuple of the seat');
	const hashes = new Set([seat.seatHash]);
	for (const [model, provider, effort] of [['gemini-4-neon', 'google', 'high'], ['gpt-5.4', 'openai', 'high'], ['grok-4.7', 'xai', 'xhigh']]) {
		const got = tupleFrom(runGate(ctx, SMOKE_JSON, { env: { KIT_GATE_MODEL: model } }), model);
		assert.deepEqual(U5_SEAT_KEYS.map((k) => got[k]), [provider, provider, model, effort], `${model}: provider, canonical family and gate effort`);
		assert.equal(got.seatTuple.modelFamily, provider, `${model}: the seat tuple's family`);
		hashes.add(got.seatHash);
	}
	assert.equal(hashes.size, 4, 'four seats, four seatHashes');
	assert.equal(runGate(ctx, SMOKE_JSON, { env: { KIT_GATE_MODEL: 'gpt-5.4-mini' } }).status, 1, 'a sub-floor model is refused');
	const mixed = runGate(ctx, SMOKE_JSON, { env: { KIT_GATE_PROVIDER: 'google', KIT_GATE_MODEL: 'claude-opus-5-5' } });
	assert.notEqual(mixed.status, 0, 'a provider with another vendor\'s model is refused');
	assert.equal(mixed.stdout.trim().startsWith('{"label"'), false, 'no seat record is printed for a mixed seat');
	const legacy = tupleFrom(runGate(ctx, SMOKE_JSON, { env: { KIT_GATE_PROVIDER: 'claude' } }), 'legacy claude provider');
	assert.deepEqual([legacy.provider, legacy.modelFamily], ['anthropic', 'anthropic'], 'the legacy claude spelling folds to anthropic for an anthropic model');
	assert.notEqual(runGate(ctx, SMOKE_JSON, { env: { KIT_GATE_PROVIDER: 'claude', KIT_GATE_MODEL: 'gpt-5.4' } }).status, 0, 'the legacy claude spelling never folds a non-anthropic model');
	assert.doesNotMatch(fs.readFileSync(GATE, 'utf8'), /MODEL_FAMILY = 'claude'/, 'no hardcoded claude family');
});

// why: catches a gate that reads a linked or non-file <git-common>/kit-recall-quota.json or spof01-recall-neutral-rollback.json (a planted pointer to another ledger) instead of stopping with exit 2 and hookFault, or that runs a non-anthropic seat while the rollback latch is tripped
await t.test('U5 a folder or link at <git-common>/kit-recall-quota.json or spof01-recall-neutral-rollback.json exits 2 with hookFault: true, and a tripped latch holds the gate to anthropic', () => {
	assert.ok(fs.existsSync(GATE), NO_GATE);
	const ctx = fixture();
	const common = path.join(ctx.repo, '.git');
	assertPasses(runGate(ctx, SMOKE_JSON), 'control: no ledger and no latch');
	for (const name of ['kit-recall-quota.json', 'spof01-recall-neutral-rollback.json']) {
		const at = path.join(common, name);
		fs.mkdirSync(at);
		const asDir = runGate(ctx, SMOKE_JSON);
		assert.equal(asDir.status, 2, `a folder at ${name}: ${shown(asDir)}`);
		assert.match(u5Out(asDir), /"hookFault":\s*true/, `a folder at ${name} is a hook fault: ${shown(asDir)}`);
		fs.rmSync(at, { recursive: true, force: true });
		const real = path.join(ctx.root, `${name}.real`);
		fs.writeFileSync(real, name.startsWith('kit-') ? JSON.stringify({ calls: [], failedHeads: [] }) : JSON.stringify({ tripped: false }));
		if (u5Link(real, at)) {
			const asLink = runGate(ctx, SMOKE_JSON);
			assert.equal(asLink.status, 2, `a link at ${name}: ${shown(asLink)}`);
			assert.match(u5Out(asLink), /"hookFault":\s*true/, `a link at ${name} is a hook fault: ${shown(asLink)}`);
			fs.rmSync(at, { recursive: true, force: true });
		}
	}
	assertPasses(runGate(ctx, SMOKE_JSON), 'control: the files gone again');
	fs.writeFileSync(path.join(common, 'spof01-recall-neutral-rollback.json'), JSON.stringify({ tripped: true, reason: 'soak fail' }));
	assertPasses(runGate(ctx, SMOKE_JSON), 'a tripped latch keeps the anthropic seat');
	const held = runGate(ctx, SMOKE_JSON, { env: { KIT_GATE_MODEL: 'gemini-4-neon' } });
	assert.notEqual(held.status, 0, `a tripped latch refuses a google seat: ${shown(held)}`);
});
});
