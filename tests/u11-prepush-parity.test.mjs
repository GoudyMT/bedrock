// U9 (#225-C2 Part 1, U11 pre-push parity): the trusted base, static A5, --parity-static and --sync-tests of build-record.mjs,
// and the two local pre-push checks verify.mjs adds. Every repo here is a temp repo with a planted origin/main.
import { test } from './harness.mjs';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { resolveTrustedParityBase, staticParity } from '../scripts/build-record.mjs';

const SCRIPT = path.resolve('scripts/build-record.mjs');
const VERIFY = fs.readFileSync(path.resolve('scripts/verify.mjs'), 'utf8');
const NO_TEST = 'no test: no real input';
const META = 'none: metadata-only';
const TEMPS = [];
const makeTrackedTemp = (prefix) => { const d = kitTemp.makeTemp(prefix); TEMPS.push(d); return d; };
after(() => { for (const d of TEMPS) kitTemp.removeTemp(d); });

function mkRepo() {
	const repo = makeTrackedTemp('u11-parity-');
	const git = (...a) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: repo, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const put = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
		fs.writeFileSync(path.join(repo, rel), text);
	};
	const commit = (msg) => { git('add', '.'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
	git('init', '-q', '-b', 'main');
	put('tests/x.test.mjs', "test('old test', () => {});\n");
	put('tests/untouched.test.mjs', "test('same', () => {});\n");
	const base = commit('base');
	git('update-ref', 'refs/remotes/origin/main', base);
	return { repo, git, put, commit, base };
}
const record = (extra) => JSON.stringify({ items: [{ id: 'T1', tests: ['tests/x.test.mjs::old test'] }], sweep: { fixes: [] }, ...extra }, null, 2);
const cli = (repo, args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: repo } });
const faultsOf = (repo, base) => staticParity(repo, { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' }, base);

// why: guards rule:ci-gate a pre-push base that a local ref, HEAD or an attacker SHA could move; only origin/main or its SHA is trusted
test('U9 resolveTrustedParityBase accepts origin/main and its SHA, and refuses HEAD, a bare main, and a SHA that is not origin/main', () => {
	const { repo, git, put, commit, base } = mkRepo();
	put('tests/y.test.mjs', "test('y', () => {});\n");
	const head = commit('later');
	assert.deepEqual(resolveTrustedParityBase(repo, { offline: true }), { ok: true, sha: base });
	assert.deepEqual(resolveTrustedParityBase(repo, { base: 'origin/main', offline: true }), { ok: true, sha: base });
	assert.deepEqual(resolveTrustedParityBase(repo, { base, offline: true }), { ok: true, sha: base });
	for (const bad of ['HEAD', 'main', head, 'refs/heads/main', '--help']) {
		const r = resolveTrustedParityBase(repo, { base: bad, offline: true });
		assert.equal(r.ok, false, `base ${bad} must be refused`);
		assert.match(r.problem, /not origin\/main/);
	}
	git('update-ref', '-d', 'refs/remotes/origin/main');
	assert.equal(resolveTrustedParityBase(repo, { offline: true }).ok, false, 'no origin/main and offline: nothing to trust');
});

// why: guards rule:ci-gate the remote's own refs/heads/main SHA is the second trusted base, and --offline never asks the remote
test('U9 resolveTrustedParityBase takes the ls-remote SHA when online, and asks no remote when offline', () => {
	const { repo, git, base } = mkRepo();
	const remote = makeTrackedTemp('u11-remote-');
	spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
	git('remote', 'add', 'origin', remote);
	git('push', '-q', 'origin', 'main');
	git('update-ref', '-d', 'refs/remotes/origin/main');
	assert.deepEqual(resolveTrustedParityBase(repo, {}), { ok: true, sha: base });
	assert.deepEqual(resolveTrustedParityBase(repo, { base, offline: false }), { ok: true, sha: base });
	const off = resolveTrustedParityBase(repo, { offline: true });
	assert.equal(off.ok, false);
	assert.match(off.problem, /no trusted base/);
});

// why: guards rule:ci-gate static A5 that CI's test check holds: a fix row naming a skipped, todo or missing test fails before the push
test('U9 staticParity A5 refuses a fix test that is skipped, missing or unchanged, and keeps NO_TEST and metadata-only rows', () => {
	const { repo, put, commit, base } = mkRepo();
	put('tests/x.test.mjs', ["test('old test', () => {});", "test('runs fine', () => {});", "test('skipped one', { skip: true }, () => {});", "test('todo one', { todo: 'later' }, () => {});", ''].join('\n'));
	commit('tests');
	const fixes = [
		{ id: 'fix-F1', test: 'tests/x.test.mjs::runs fine' },
		{ id: 'fix-F2', test: 'tests/x.test.mjs::skipped one' },
		{ id: 'fix-F3', test: 'tests/x.test.mjs::todo one' },
		{ id: 'fix-F4', test: 'tests/x.test.mjs::no such test' },
		{ id: 'fix-F5', test: NO_TEST },
		{ id: 'fix-F6', test: META },
		{ id: 'fix-F7', test: 'tests/untouched.test.mjs::same' },
	];
	put('VERSION', '1.2.0\n');
	put('docs/builds/1.2.0.json', record({ items: [{ id: 'T1', tests: ['tests/x.test.mjs::old test'] }], sweep: { fixes } }));
	commit('record');
	const a5 = faultsOf(repo, base).filter((l) => l.startsWith('A5 '));
	assert.equal(a5.length, 4, a5.join('\n'));
	assert.ok(a5.some((l) => l.startsWith('A5 fix-F2') && /skipped, todo/.test(l)));
	assert.ok(a5.some((l) => l.startsWith('A5 fix-F3') && /skipped, todo/.test(l)));
	assert.ok(a5.some((l) => l.startsWith('A5 fix-F4') && /names no test at HEAD/.test(l)));
	assert.ok(a5.some((l) => l.startsWith('A5 fix-F7') && /not added or changed here/.test(l)));
	assert.ok(!a5.some((l) => /fix-F1|fix-F5|fix-F6/.test(l)), 'a running test, NO_TEST and metadata-only rows are kept');
});

// why: guards rule:ci-gate the 0-tar --parity-static mode: exit 0 when whole, 1 on a finding, 2 on an untrusted base
test('U9 --parity-static exits 0 when whole, 1 on an A5 fault, and 2 on an untrusted or malformed base', () => {
	const { repo, put, commit, base } = mkRepo();
	put('tests/x.test.mjs', "test('old test', () => {});\ntest('fix test', () => {});\n");
	put('VERSION', '1.2.0\n');
	put('docs/builds/1.2.0.json', record({ items: [{ id: 'T1', tests: ['tests/x.test.mjs::old test', 'tests/x.test.mjs::fix test'] }], sweep: { fixes: [{ id: 'fix-F1', test: 'tests/x.test.mjs::fix test' }] } }));
	commit('good');
	const ok = cli(repo, ['--parity-static', '--offline']);
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.match(ok.stdout, /A5, A7 and E-4 hold/);
	assert.equal(cli(repo, ['--parity-static', '--base', base, '--offline']).status, 0);
	put('tests/x.test.mjs', "test('old test', () => {});\ntest('fix test', { skip: true }, () => {});\n");
	commit('skip it');
	const bad = cli(repo, ['--parity-static', '--offline']);
	assert.equal(bad.status, 1, bad.stdout + bad.stderr);
	assert.match(bad.stderr, /A5 fix-F1/);
	assert.equal(cli(repo, ['--parity-static', '--base', 'HEAD', '--offline']).status, 2);
	assert.equal(cli(repo, ['--parity-static', '--bogus']).status, 2);
});

// why: guards rule:ci-gate --sync-tests naming: F1 never takes F10's test, and a valid, NO_TEST or metadata-only row is never rewritten
test('U9 --sync-tests matches fix ids on whole tokens, keeps valid rows, and writes only with --write', () => {
	const { repo, put, commit, base } = mkRepo();
	put('tests/x.test.mjs', ["test('old test', () => {});", "test('F10 regression stays closed', () => {});", "test('fix-F1 regression stays closed', () => {});", "test('kept test', () => {});", ''].join('\n'));
	put('VERSION', '1.2.0\n');
	const rec = record({ sweep: { fixes: [
		{ id: 'fix-F1', finding: 'F1', test: '' },
		{ id: 'fix-F10', finding: 'F10', severity: 'high' },
		{ id: 'fix-F2', finding: 'F2', test: NO_TEST },
		{ id: 'fix-F3', finding: 'F3', test: 'tests/x.test.mjs::kept test' },
		{ id: 'fix-F4', finding: 'F4', test: META },
	] } });
	put('docs/builds/1.2.0.json', rec);
	commit('record');
	const dry = cli(repo, ['--sync-tests', '--offline']);
	assert.equal(dry.status, 0, dry.stdout + dry.stderr);
	const report = JSON.parse(dry.stdout);
	assert.deepEqual(report.fixes, [
		{ id: 'fix-F1', test: 'tests/x.test.mjs::fix-F1 regression stays closed' },
		{ id: 'fix-F10', test: 'tests/x.test.mjs::F10 regression stays closed' },
	]);
	assert.equal(report.written, false);
	assert.equal(fs.readFileSync(path.join(repo, 'docs/builds/1.2.0.json'), 'utf8'), rec, 'a dry run changes nothing');
	const wrote = cli(repo, ['--sync-tests', '--base', base, '--offline', '--write']);
	assert.equal(wrote.status, 0, wrote.stdout + wrote.stderr);
	const after = JSON.parse(fs.readFileSync(path.join(repo, 'docs/builds/1.2.0.json'), 'utf8'));
	const byId = Object.fromEntries(after.sweep.fixes.map((f) => [f.id, f.test]));
	assert.equal(byId['fix-F1'], 'tests/x.test.mjs::fix-F1 regression stays closed');
	assert.equal(byId['fix-F10'], 'tests/x.test.mjs::F10 regression stays closed');
	assert.equal(byId['fix-F2'], NO_TEST);
	assert.equal(byId['fix-F3'], 'tests/x.test.mjs::kept test');
	assert.equal(byId['fix-F4'], META);
});

// why: guards rule:ci-gate A7 post-sweep faults: a test added after sweep.commit is reported, never put in items[].tests
test('U9 --sync-tests partitions on sweep.commit: a pre-sweep test joins its item, a post-sweep test is only reported', () => {
	const { repo, put, commit } = mkRepo();
	put('tests/x.test.mjs', "test('old test', () => {});\ntest('pre sweep test', () => {});\n");
	const sweep = commit('pre sweep');
	put('tests/x.test.mjs', "test('old test', () => {});\ntest('pre sweep test', () => {});\ntest('post sweep test', () => {});\n");
	put('VERSION', '1.2.0\n');
	put('docs/builds/1.2.0.json', record({ sweep: { commit: sweep, fixes: [] } }));
	commit('post sweep');
	const r = cli(repo, ['--sync-tests', '--offline', '--write']);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const report = JSON.parse(r.stdout);
	assert.deepEqual(report.items, [{ id: 'T1', test: 'tests/x.test.mjs::pre sweep test' }]);
	assert.deepEqual(report.skippedPostSweep, ['tests/x.test.mjs::post sweep test']);
	const after = JSON.parse(fs.readFileSync(path.join(repo, 'docs/builds/1.2.0.json'), 'utf8'));
	assert.deepEqual(after.items[0].tests, ['tests/x.test.mjs::old test', 'tests/x.test.mjs::pre sweep test']);
	assert.equal(faultsOf(repo, spawnSync('git', ['rev-parse', 'origin/main'], { cwd: repo, encoding: 'utf8' }).stdout.trim()).filter((l) => /after the sweep/.test(l)).length, 0, 'the synced record has no post-sweep A7 fault');
});

// why: guards rule:ci-gate --sync-tests writes a record only against a trusted base, and refuses a link in the record's place
test('U9 --sync-tests refuses an untrusted base with exit 2 and writes nothing', () => {
	const { repo, put, commit } = mkRepo();
	put('VERSION', '1.2.0\n');
	const rec = record({});
	put('docs/builds/1.2.0.json', rec);
	commit('record');
	const r = cli(repo, ['--sync-tests', '--base', 'HEAD', '--offline', '--write']);
	assert.equal(r.status, 2, r.stdout + r.stderr);
	assert.match(r.stderr, /not origin\/main/);
	assert.equal(fs.readFileSync(path.join(repo, 'docs/builds/1.2.0.json'), 'utf8'), rec);
});

// why: guards rule:ci-gate verify.mjs wiring: build-record check stays, the static parity pre-check asks no network, a body is rendered
test('U9 verify.mjs keeps build-record check, adds build-record-parity with no network, and renders a pr-body-audit body from the record', () => {
	assert.match(VERIFY, /check\('build-record', 'scripts\/build-record\.mjs'/);
	assert.match(VERIFY, /id: 'build-record-parity'/);
	assert.match(VERIFY, /'--parity-static', '--base', baseSha, '--offline'/);
	assert.match(VERIFY, /baseSha !== tracking/, 'an older or stacked base is skipped with a warning');
	assert.ok(!/ls-remote/.test(VERIFY), 'the local pre-check does no network I/O');
	assert.match(VERIFY, /kit-pr-body-/);
	assert.match(VERIFY, /node\(\[brScript, 'pr'\]/);
	assert.match(VERIFY, /check\('pr-body-audit'/);
});
