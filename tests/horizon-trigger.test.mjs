// NEW-6 (build 4, unit U5): horizon-trigger.mjs reads a branch's diff against a base and names which of six triggers it
// meets (a new source module, a public export or CLI, a contract or state file, a UI or visual file, a tier-0 guard or hook
// file, or three or more source files), so the plan check can require a Dual-Horizon section when one is met. The tool
// prints one JSON line { triggers, labelIgnored }; a bugfix label never switches a trigger off, it is only reported as
// ignored. loop.mjs horizon runs the same tool. Every case builds a throwaway git repo; nothing here touches this repo's
// history.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const TOOL_REL = 'user/kit-tools/horizon-trigger.mjs';
const LOOP = path.resolve('project/.claude/loop.mjs');
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };

function git(cwd, ...args) {
	const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}
function write(root, rel, text) {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
}

// One base commit that holds an ordinary file in each place a trigger looks at, none of them exporting anything.
const BASE_FILES = {
	'scripts/old.mjs': '// old\nconst a = 1;\n',
	'project/.claude/state.mjs': '// state\nconst d = 1;\n',
	'site/page.css': 'body { color: black; }\n',
	'user/kit-hooks/guard-thing.cjs': '// guard\nconst c = 1;\n',
	'project/.claude/a.mjs': '// a\nconst v = 1;\n',
	'project/.claude/b.mjs': '// b\nconst v = 1;\n',
	'project/.claude/c.mjs': '// c\nconst v = 1;\n',
	'docs/note.md': '# note\n',
	'tests/x.test.mjs': '// x\n',
};
function baseRepo() {
	const dir = kitTemp.makeTemp('horizon-');
	git(dir, 'init', '-q', '-b', 'main');
	for (const [rel, text] of Object.entries(BASE_FILES)) write(dir, rel, text);
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	return { dir, base: git(dir, 'rev-parse', 'HEAD') };
}
// A branch off the base holding one commit of the given file writes.
function branch(repo, name, edits) {
	git(repo.dir, 'checkout', '-q', '-b', name, repo.base);
	for (const [rel, text] of Object.entries(edits)) write(repo.dir, rel, text);
	git(repo.dir, 'add', '-A');
	git(repo.dir, 'commit', '-q', '-m', `change ${name}`);
}
const safeJson = (text) => {
	try {
		return JSON.parse(String(text).trim().split('\n').pop());
	} catch {
		return null;
	}
};
const horizon = (repo, ...args) => spawnSync(process.execPath, [path.resolve(TOOL_REL), '--base', repo.base, ...args], { cwd: repo.dir, encoding: 'utf8', env: GIT_ENV });

// why: catches a horizon tool that misses one of the six triggers, skips the label flag, takes a flag as its base, or is not the one loop.mjs horizon runs
test('NEW-6 horizon-trigger.mjs evaluates all 6 triggers, sets labelIgnored on bugfix overlap, rejects leading-dash --base, and wires loop.mjs horizon', () => {
	// The tool must exist before anything runs it, so a missing file fails here as an assertion, never as a load error.
	assert.ok(fs.existsSync(path.resolve(TOOL_REL)), `${TOOL_REL} is not built yet`);
	const repo = baseRepo();
	const cases = [
		['new-source-module', { 'scripts/newthing.mjs': '// new\nconst n = 1;\n' }],
		['public-export-or-cli', { 'scripts/old.mjs': '// old\nexport const A = 2;\n' }],
		['contract-or-state', { 'project/.claude/state.mjs': '// state, changed\nconst d = 2;\n' }],
		['ui-or-visual', { 'site/page.css': 'body { color: white; }\n' }],
		['tier0-guard-or-hook', { 'user/kit-hooks/guard-thing.cjs': '// guard, changed\nconst c = 2;\n' }],
		['multi-file-or-component', { 'project/.claude/a.mjs': '// a\nconst v = 2;\n', 'project/.claude/b.mjs': '// b\nconst v = 2;\n', 'project/.claude/c.mjs': '// c\nconst v = 2;\n' }],
	];
	for (const [id, edits] of cases) {
		branch(repo, `t-${id}`, edits);
		const r = horizon(repo);
		const out = safeJson(r.stdout);
		assert.equal(r.status, 0, `${id}: ${r.stderr}`);
		assert.ok(out, `${id}: no JSON line on stdout: ${r.stdout}`);
		assert.deepEqual(out.triggers, [id], `${id}: the one trigger the change meets`);
		assert.equal(out.labelIgnored, false, `${id}: no label was given`);
	}
	// Controls: two source files, or a note and a test, meet no trigger.
	branch(repo, 't-two', { 'project/.claude/a.mjs': '// a\nconst v = 3;\n', 'project/.claude/b.mjs': '// b\nconst v = 3;\n' });
	assert.deepEqual(safeJson(horizon(repo).stdout)?.triggers, [], 'two source files are no component change');
	branch(repo, 't-none', { 'docs/note.md': '# note, changed\n', 'tests/x.test.mjs': '// x, changed\n' });
	assert.deepEqual(safeJson(horizon(repo).stdout)?.triggers, [], 'a note and a test meet no trigger');

	// A bugfix label beside a met trigger is reported as ignored and the trigger still stands; beside no trigger, or with
	// another label, nothing is ignored.
	branch(repo, 't-label', { 'scripts/newthing.mjs': '// new\nconst n = 1;\n' });
	for (const label of ['bugfix', 'fix:']) {
		const out = safeJson(horizon(repo, '--label', label).stdout);
		assert.ok(out, `--label ${label} printed no JSON`);
		assert.deepEqual(out.triggers, ['new-source-module'], `--label ${label} does not switch a trigger off`);
		assert.equal(out.labelIgnored, true, `--label ${label} beside a met trigger`);
	}
	assert.equal(safeJson(horizon(repo, '--label', 'feature').stdout)?.labelIgnored, false, 'a feature label ignores nothing');
	git(repo.dir, 'checkout', '-q', 't-none');
	assert.equal(safeJson(horizon(repo, '--label', 'bugfix').stdout)?.labelIgnored, false, 'a bugfix label beside no trigger ignores nothing');

	// A base that starts with a dash is a git option, never a ref: refused, and the option it carries is never run.
	const evil = path.join(repo.dir, 'injected.txt');
	for (const bad of ['-x', `--output=${evil}`]) {
		const r = spawnSync(process.execPath, [path.resolve(TOOL_REL), '--base', bad], { cwd: repo.dir, encoding: 'utf8', env: GIT_ENV });
		assert.notEqual(r.status, 0, `--base ${bad} was accepted`);
		assert.match(r.stderr, /--base/, `the refusal of ${bad} does not name --base`);
		assert.ok(!fs.existsSync(evil), `--base ${bad} ran as a git option`);
	}

	// loop.mjs horizon is the same tool: an empty diff (HEAD against HEAD) meets nothing, and a dash base is refused there too.
	const wired = spawnSync(process.execPath, [LOOP, 'horizon', '--base', 'HEAD'], { cwd: path.resolve('.'), encoding: 'utf8', env: GIT_ENV });
	const wiredOut = safeJson(wired.stdout);
	assert.ok(wiredOut, `loop.mjs horizon printed no JSON line: ${wired.stdout}${wired.stderr}`);
	assert.deepEqual(wiredOut.triggers, [], 'HEAD against HEAD meets no trigger');
	const wiredBad = spawnSync(process.execPath, [LOOP, 'horizon', '--base', `--output=${evil}`], { cwd: path.resolve('.'), encoding: 'utf8', env: GIT_ENV });
	assert.notEqual(wiredBad.status, 0, 'loop.mjs horizon took a dash base');
	assert.ok(!fs.existsSync(evil), 'loop.mjs horizon ran a dash base as a git option');

	// The wired tool, run from the throwaway repo with a bugfix label beside a met trigger, prints the very line the tool prints
	// itself, reports the label as ignored, and exits 0.
	git(repo.dir, 'checkout', '-q', 't-label');
	const direct = horizon(repo, '--label', 'bugfix');
	const viaLoop = spawnSync(process.execPath, [LOOP, 'horizon', '--base', repo.base, '--label', 'bugfix'], { cwd: repo.dir, encoding: 'utf8', env: GIT_ENV });
	assert.equal(viaLoop.status, 0, `loop.mjs horizon on a met trigger: ${viaLoop.stderr}`);
	assert.equal(viaLoop.stdout, direct.stdout, 'loop.mjs horizon prints the tool\'s own line');
	assert.deepEqual(safeJson(viaLoop.stdout), { triggers: ['new-source-module'], labelIgnored: true }, 'the trigger stands and the label is reported ignored');

	// Every spelling a trigger's pattern accepts: a new file of each kind meets the triggers its name says, and no other.
	const kinds = [
		['project/.claude/contracts.mjs', ['new-source-module', 'contract-or-state']],
		['project/.claude/event-log.mjs', ['new-source-module', 'contract-or-state']],
		['project/.claude/list-data.mjs', ['new-source-module', 'contract-or-state']],
		['project/.claude/state.cjs', ['new-source-module', 'contract-or-state']],
		['.githooks/pre-push', ['tier0-guard-or-hook']],
		['project/.githooks/commit-msg', ['tier0-guard-or-hook']],
		['scripts/guard-extra.mjs', ['new-source-module', 'tier0-guard-or-hook']],
		['site/index.html', ['ui-or-visual']],
		['site/icon.svg', ['ui-or-visual']],
		['site/view.tsx', ['new-source-module', 'ui-or-visual']],
	];
	kinds.forEach(([rel, want], i) => {
		branch(repo, `t-kind-${i}`, { [rel]: '// new\nconst k = 1;\n' });
		assert.deepEqual(safeJson(horizon(repo).stdout)?.triggers, want, `${rel} meets ${want.join(' and ')}`);
	});
	// A source file deleted is no trigger; a guard file deleted is one.
	git(repo.dir, 'checkout', '-q', '-b', 't-del-source', repo.base);
	git(repo.dir, 'rm', '-q', 'scripts/old.mjs');
	git(repo.dir, 'commit', '-q', '-m', 'delete a source file');
	assert.deepEqual(safeJson(horizon(repo).stdout)?.triggers, [], 'a deleted ordinary source file meets nothing');
	git(repo.dir, 'checkout', '-q', '-b', 't-del-guard-2', repo.base);
	git(repo.dir, 'rm', '-q', 'user/kit-hooks/guard-thing.cjs');
	git(repo.dir, 'commit', '-q', '-m', 'delete a guard');
	assert.deepEqual(safeJson(horizon(repo).stdout)?.triggers, ['tier0-guard-or-hook'], 'a deleted guard file still meets the guard trigger');
	// A base git cannot resolve is a read failure: exit 1, nothing on stdout.
	const unknown = horizon({ ...repo, base: 'no-such-ref' });
	assert.equal(unknown.status, 1, `an unknown --base ref: ${unknown.stdout}${unknown.stderr}`);
	assert.equal(unknown.stdout, '', 'no trigger line is printed for an unreadable diff');
	assert.match(unknown.stderr, /horizon-trigger:/, 'the failure is the tool\'s own');

	// Notes, docs and tests are not source, whatever they export or however many there are.
	branch(repo, 't-notes', {
		'tests/a.test.mjs': 'export const a = 1;\n',
		'tests/b.test.mjs': 'export const b = 1;\n',
		'tests/c.test.mjs': 'export const c = 1;\n',
		'docs/tool.mjs': 'export const d = 1;\n',
	});
	assert.deepEqual(safeJson(horizon(repo).stdout)?.triggers, [], 'three new tests and a docs module meet no trigger');

	// The other public-export spellings, and a command-line entry point, in a source file that exported nothing before.
	const exportCases = [
		['t-module-exports', '// old\nmodule.exports = { a: 1 };\n'],
		['t-exports-x', '// old\nexports.x = 1;\n'],
		['t-shebang', '#!/usr/bin/env node\n// old\n'],
	];
	for (const [name, text] of exportCases) {
		branch(repo, name, { 'scripts/old.mjs': text });
		assert.deepEqual(safeJson(horizon(repo).stdout)?.triggers, ['public-export-or-cli'], `${name} is a public export or a command`);
	}
	// A base that is a git option is refused for every spelling, and no option runs: no file appears, the tree stays clean.
	for (const bad of ['--output=injected-two.txt', `--output=${path.join(repo.dir, 'injected-three.txt')}`, '-x']) {
		const refused = spawnSync(process.execPath, [path.resolve(TOOL_REL), '--base', bad], { cwd: repo.dir, encoding: 'utf8', env: GIT_ENV });
		assert.equal(refused.status, 2, `--base ${bad} is a usage error`);
		assert.deepEqual(fs.readdirSync(repo.dir).filter((n) => /^(?:injected|--)/.test(n)), [], `--base ${bad} created a file`);
		assert.equal(git(repo.dir, 'status', '--porcelain'), '', `--base ${bad} left the tree changed`);
	}
});

// why: catches a horizon tool that misses a hidden export, a deleted guard or state file, a quoted or tab-ended path, a diff line posing as a file header, or a base that moved on (F4.2)
test('F4.2 horizon-trigger.mjs reads three-dot diffs, unquoted names and real file headers only, sees export{ and export*, and a deleted guard or state file still triggers', () => {
	const repo = baseRepo();
	const triggersOn = (name, edits, remove = []) => {
		git(repo.dir, 'checkout', '-q', '-b', name, repo.base);
		for (const [rel, text] of Object.entries(edits)) write(repo.dir, rel, text);
		for (const rel of remove) git(repo.dir, 'rm', '-q', rel);
		git(repo.dir, 'add', '-A');
		git(repo.dir, 'commit', '-q', '-m', `change ${name}`);
		const r = horizon(repo);
		assert.equal(r.status, 0, `${name}: ${r.stderr}`);
		return safeJson(r.stdout)?.triggers;
	};
	// A hidden export has no space after the keyword.
	assert.deepEqual(triggersOn('t-brace', { 'scripts/old.mjs': '// old\nconst hidden = 1;\nexport{hidden};\n' }), ['public-export-or-cli'], 'export{ is a public export');
	assert.deepEqual(triggersOn('t-star', { 'scripts/old.mjs': "// old\nexport*from './x.mjs';\n" }), ['public-export-or-cli'], 'export* is a public export');
	// A deleted guard or state file is a change to a guard or a contract, never a quiet one.
	assert.deepEqual(triggersOn('t-del-guard', {}, ['user/kit-hooks/guard-thing.cjs']), ['tier0-guard-or-hook'], 'a deleted guard still triggers');
	assert.deepEqual(triggersOn('t-del-state', {}, ['project/.claude/state.mjs']), ['contract-or-state'], 'a deleted state file still triggers');
	// A name with a non-ASCII letter or a space is read whole, so its added export is seen.
	assert.deepEqual(triggersOn('t-unicode', { 'scripts/caf\u00e9.mjs': 'export const A = 1;\n' }), ['new-source-module', 'public-export-or-cli'], 'a non-ASCII file name keeps its added lines');
	assert.deepEqual(triggersOn('t-space', { 'scripts/my file.mjs': 'export const A = 1;\n' }), ['new-source-module', 'public-export-or-cli'], 'a file name with a space keeps its added lines');
	// A note that carries a line shaped like a file header, and an export line after it, does not move its lines to another file.
	assert.deepEqual(triggersOn('t-spoof', { 'docs/note.md': '# note\n++ b/scripts/old.mjs\nexport const X = 1;\n', 'scripts/old.mjs': '// old\nconst a = 2;\n' }), [], 'a header-shaped line in a note moves nothing');
	// A base that moved on with a guard edit is no trigger of a branch that never touched it.
	git(repo.dir, 'checkout', '-q', '-b', 't-div', repo.base);
	write(repo.dir, 'docs/note.md', '# note, changed\n');
	git(repo.dir, 'add', '-A');
	git(repo.dir, 'commit', '-q', '-m', 'branch work');
	git(repo.dir, 'checkout', '-q', 'main');
	write(repo.dir, 'user/kit-hooks/guard-thing.cjs', '// guard, changed on main\nconst c = 9;\n');
	git(repo.dir, 'add', '-A');
	git(repo.dir, 'commit', '-q', '-m', 'main moves on');
	git(repo.dir, 'checkout', '-q', 't-div');
	const diverged = horizon({ ...repo, base: 'main' });
	assert.equal(diverged.status, 0, diverged.stderr);
	assert.deepEqual(safeJson(diverged.stdout)?.triggers, [], 'a guard edit on the moved base is not the branch\'s');
	// A name git must quote (a double quote in it) is unescaped to the listed name, so its added export is still seen. The commit
	// is built with plumbing: a name like this cannot be written to a Windows folder, and only the commit is read.
	const plumb = (args, env = {}, input) => {
		const r = spawnSync('git', args, { cwd: repo.dir, env: { ...GIT_ENV, ...env }, encoding: 'utf8', input });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const idx = { GIT_INDEX_FILE: path.join(repo.dir, '.git', 'quote-index') };
	const blob = plumb(['hash-object', '-w', '--stdin'], {}, 'export const A = 1;\n');
	plumb(['read-tree', repo.base], idx);
	plumb(['-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},scripts/q"x.mjs`], idx);
	const commit = plumb(['commit-tree', plumb(['write-tree'], idx), '-p', repo.base, '-m', 'quoted name']);
	plumb(['update-ref', 'refs/heads/t-quote', commit]);
	plumb(['symbolic-ref', 'HEAD', 'refs/heads/t-quote']);
	const quoted = horizon(repo);
	assert.equal(quoted.status, 0, quoted.stderr);
	assert.deepEqual(safeJson(quoted.stdout)?.triggers, ['new-source-module', 'public-export-or-cli'], 'a quoted file name keeps its added lines');
});

// why: guards rule:dual-horizon (Weekly #1 O-0: a rewrite, a port or a *-core split must meet the rewrite-or-port trigger)
test('U4 horizon-trigger.mjs meets rewrite-or-port on a port, a -core split and a whole-file rewrite, and not on a small edit', async (t) => {
	assert.match(fs.readFileSync(path.resolve('user/kit-tools/horizon-trigger.mjs'), 'utf8'), /rewrite-or-port/);
	// A base with one 40-line source file beside the usual ones, so a whole-file rewrite is measurable.
	const BIG = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
	const u4Repo = () => {
		const dir = kitTemp.makeTemp('horizon-u4-');
		git(dir, 'init', '-q', '-b', 'main');
		for (const [rel, text] of Object.entries({ ...BASE_FILES, 'scripts/big.mjs': BIG })) write(dir, rel, text);
		git(dir, 'add', '-A');
		git(dir, 'commit', '-q', '-m', 'base');
		return { dir, base: git(dir, 'rev-parse', 'HEAD') };
	};
	const on = (repo, name, edits, remove = []) => {
		git(repo.dir, 'checkout', '-q', '-b', name, repo.base);
		for (const [rel, text] of Object.entries(edits)) write(repo.dir, rel, text);
		for (const rel of remove) git(repo.dir, 'rm', '-q', rel);
		git(repo.dir, 'add', '-A');
		git(repo.dir, 'commit', '-q', '-m', `change ${name}`);
		const r = horizon(repo);
		assert.equal(r.status, 0, `${name}: ${r.stderr}`);
		return safeJson(r.stdout)?.triggers;
	};

	// why: catches a port (a source file deleted and re-added under a new extension) that passes as one new module only
	await t.test('a port to a new extension meets rewrite-or-port', () => {
		const repo = u4Repo();
		assert.deepEqual(on(repo, 'u4-port', { 'scripts/old.cjs': '// old\nconst a = 1;\n' }, ['scripts/old.mjs']), ['new-source-module', 'rewrite-or-port']);
	});

	// why: catches a new *-core split (21 of them are planned) that skips the differential shadow its split owes
	await t.test('a new -core split meets rewrite-or-port', () => {
		const repo = u4Repo();
		assert.deepEqual(on(repo, 'u4-split', { 'project/.claude/loop-core.mjs': '// core\nconst k = 1;\n' }), ['new-source-module', 'rewrite-or-port']);
		assert.deepEqual(on(repo, 'u4-split-cjs', { 'user/kit-tools/spof-core.cjs': '// core\nconst k = 1;\n' }), ['new-source-module', 'rewrite-or-port']);
	});

	// why: catches a whole-file rewrite read as an ordinary edit, and a one-line edit read as a rewrite (a false trigger)
	await t.test('a whole-file rewrite meets rewrite-or-port and a one-line edit of the same file does not', () => {
		const repo = u4Repo();
		const rewritten = Array.from({ length: 40 }, (_, i) => `let w${i} = ${i} * 2;`).join('\n') + '\n';
		assert.deepEqual(on(repo, 'u4-rewrite', { 'scripts/big.mjs': rewritten }), ['rewrite-or-port']);
		const oneLine = BIG.replace('const v7 = 7;', 'const v7 = 8;');
		assert.deepEqual(on(repo, 'u4-small', { 'scripts/big.mjs': oneLine }), [], 'a one-line edit is no rewrite');
		assert.deepEqual(on(repo, 'u4-note', { 'docs/big-core.md': '# not code\n' }), [], 'a -core note is no split');
	});

	// why: catches plan-check reading a planned -core file without the new trigger, since it calls triggersOf with plan paths
	await t.test('triggersOf meets rewrite-or-port for a new -core file from a plan, last in the trigger order', async () => {
		const { pathToFileURL } = await import('node:url');
		const m = await import(pathToFileURL(path.resolve(TOOL_REL)).href);
		assert.deepEqual(m.triggersOf([{ status: 'A', file: 'user/kit-tools/plan-core.mjs', added: [] }]), ['new-source-module', 'rewrite-or-port']);
		assert.deepEqual(m.triggersOf([{ status: 'M', file: 'user/kit-tools/plan-check.mjs', added: [] }]), [], 'a planned edit of a plain file meets nothing');
	});
}); // U4
