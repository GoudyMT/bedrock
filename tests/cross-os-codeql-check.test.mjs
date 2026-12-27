// The cross-OS and CodeQL parity check (#225-C3): the four rules, the hunk scoping that keeps old files quiet, the exit codes, and
// the way verify.mjs wires the check (shadow warns, enforce fails). Every repo here is a temp repo made with kitTemp.
import { test } from './harness.mjs';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { RULES, mask, parseDiff, scanSource } from '../scripts/cross-os-codeql-check.mjs';
import { crossOsCodeqlModeOf, crossOsCodeqlRow } from '../scripts/verify.mjs';

const SCRIPT = path.resolve('scripts/cross-os-codeql-check.mjs');
const every = (src) => new Set(src.split('\n').map((_, i) => i + 1));
const rulesOf = (rel, src, added = every(src)) => scanSource(rel, src, added).map((f) => `${f.line} ${f.rule}`);
const TEMPS = [];
const makeTrackedTemp = (prefix) => { const d = kitTemp.makeTemp(prefix); TEMPS.push(d); return d; };
after(() => { for (const d of TEMPS) kitTemp.removeTemp(d); });

function mkRepo(files = {}, config = null) {
	const repo = fs.realpathSync.native(makeTrackedTemp('xos-check-'));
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
	put('README.md', 'x\n');
	for (const [rel, text] of Object.entries(files)) put(rel, text);
	if (config) put('kit.config.json', config);
	const base = commit('base');
	git('checkout', '-q', '-b', 'feat');
	return { repo, git, put, commit, base };
}
const cli = (repo, args) => spawnSync(process.execPath, [SCRIPT, ...args, '--root', repo], { encoding: 'utf8' });

const JUNCTION_BAD = "test('j', () => {\n\tfs.symlinkSync(target, link, 'junction');\n\tfs.rmdirSync(link);\n});\n";
const MKDTEMP = 'mkd' + 'tempSync';
const TMP_BAD = `const d = os.tmpdir();\nconst e = fs.${MKDTEMP}(path.join(process.env.TEMP || process.env.TMPDIR || '.', 'q0-'));\n`;
const SANITIZE_BAD = "export const strip = (s) => s.replace(/<!--[\\s\\S]*?-->/g, '');\n";
const PLANT = (extra = '') => `// planted: {"file":"a.cjs","was":"const names = listed(dir) || listed(dir.replace(/^\\\\/([a-z])/i, '$1:'));","to":"const names = listed(dir);"${extra}}\n`;

// why: guards rule:ci-gate the line numbers every rule reports; a wrong hunk header read would flag an old line or miss a new one
test('parseDiff reads the added line numbers of each hunk, skips pure deletions and deleted files, handles spaces/octal escapes, and ignores forged ++ lines inside hunks', () => {
	const diff = [
		'diff --git a/x.mjs b/x.mjs', '--- a/x.mjs', '+++ b/x.mjs', '@@ -1,0 +2,3 @@', '+a', '+++ b/README.md', '+c', '@@ -5 +7 @@', '+d', '@@ -9,2 +8,0 @@', '-e', '-f',
		'diff --git a/gone.mjs b/gone.mjs', '--- a/gone.mjs', '+++ /dev/null', '@@ -1 +0,0 @@', '-g',
		'diff --git a/scripts/my tool.mjs b/scripts/my tool.mjs', '--- a/scripts/my tool.mjs', '+++ b/scripts/my tool.mjs\t', '@@ -1 +1 @@', '+h',
		'diff --git a/sp ace.mjs b/sp ace.mjs', '--- a/sp ace.mjs', '+++ "b/sp\\303\\251ce.mjs"', '@@ -1 +1 @@', '+i',
	].join('\n');
	const files = parseDiff(diff);
	assert.deepEqual([...files.get('x.mjs')], [2, 3, 4, 7]);
	assert.equal(files.has('README.md'), false, 'forged ++ b/README.md inside hunk must not start a new file');
	assert.equal(files.has('gone.mjs'), false);
	assert.deepEqual([...files.get('scripts/my tool.mjs')], [1]);
	assert.deepEqual([...files.get('sp\u00e9ce.mjs')], [1]);
});

// why: guards rule:ci-gate the shared masking the rules read; text inside a comment or a string must never count as code
test('mask blanks comments and the inside of strings but keeps code and offsets', () => {
	const src = "const a = '<!-- x -->'; // s.replace(/<!--/g, '')\nb.replace(/<!--/g, '');\n";
	const out = mask(src);
	assert.equal(out.length, src.length);
	assert.ok(!out.includes('<!--'), 'no marker text survives masking');
	assert.ok(out.includes('b.replace('), 'the call in code stays');
	assert.ok(!out.slice(0, out.indexOf('\n')).includes('replace'), 'a call named in a comment is blanked');
});

// why: catches the CodeQL js/incomplete-multi-character-sanitization class (v2.6.0 plan-preflight-core) before the push that CodeQL fails
test('CODEQL_SINGLE_PASS_SANITIZE flags a one-pass replace of a markup, script, ../ or block-comment pattern, in code only', () => {
	const bad = [
		"const t = s.replace(/<!--[\\s\\S]*?-->/g, '');",
		"const t = s.replace(/<script[\\s\\S]*?<\\/script>/gi, '');",
		"const t = s.replaceAll('../', '');",
		"const t = s.replace(/\\.\\.\\//g, '');",
		"const t = s.replace(/\\/\\*[\\s\\S]*?\\*\\//g, '');",
		"const t = s\n\t.trim()\n\t.replace(/<!--x-->/g, '');",
		"for (const x of arr) { out.push(x.replace(/<!--/g, '')); }",
		"for (let i = 0; i !== n; i++) { out.push(arr[i].replace(/<!--/g, '')); }",
	];
	for (const src of bad) assert.deepEqual(rulesOf('scripts/a.mjs', src).map((r) => r.split(' ')[1]), ['CODEQL_SINGLE_PASS_SANITIZE'], src);
	const good = [
		"const t = s.replace(/\\s+/g, ' ');",
		"const t = \"s.replace(/<!--x-->/g, '')\";",
		"// s.replace(/<!--x-->/g, '')",
		"const RE = /<!--x-->/g;\nconst t = s.replace(RE, '');",
		"let p;\ndo {\n\tp = s;\n\ts = s.replace(/<!--[\\s\\S]*?-->/g, '');\n} while (s !== p);",
		"while (prev !== (prev = prev.replace(/<script/gi, ''))) { /* converged */ }",
		"let s = x;\nwhile (/<!--/.test(s)) {\n\ts = s.replace(/<!--[\\s\\S]*?-->/g, '');\n}",
		"for (const _ of passes) {\n\tif (!out.includes('../')) break;\n\tout = out.replaceAll('../', '');\n}",
	];
	for (const src of good) assert.deepEqual(rulesOf('scripts/a.mjs', src), [], src);
});

// why: catches the v2.6.0 kit-retention failure, where rmdirSync on a junction threw ENOTDIR on Linux
test('CROSS_OS_JUNCTION_UNLINK flags rmdirSync in a junction test with no win32 guard, and nothing else', () => {
	assert.deepEqual(rulesOf('tests/a.test.mjs', JUNCTION_BAD), ['3 CROSS_OS_JUNCTION_UNLINK']);
	assert.deepEqual(rulesOf('tests/a.test.mjs', "import { rmdirSync } from 'node:fs';\ntest('j', () => {\n\tfs.symlinkSync(t, l, 'junction');\n\trmdirSync(l);\n});"), ['4 CROSS_OS_JUNCTION_UNLINK'], 'a destructured rmdirSync counts');
	const guarded = "test('j', () => {\n\tfs.symlinkSync(t, l, 'junction');\n\t(process.platform === 'win32' ? fs.rmdirSync : fs.unlinkSync)(l);\n});";
	assert.deepEqual(rulesOf('tests/a.test.mjs', guarded), []);
	assert.deepEqual(rulesOf('tests/a.test.mjs', "test('plain', () => {\n\tfs.rmdirSync(dir);\n});"), [], 'no junction in the test, no finding');
	assert.deepEqual(rulesOf('tests/a.test.mjs', `${JUNCTION_BAD}test('other', () => {\n\tfs.rmdirSync(dir);\n});\n`).length, 1, 'only the junction test is flagged');
	assert.deepEqual(rulesOf('scripts/a.mjs', JUNCTION_BAD), [], 'a rule for tests does not read a script');
});

// why: catches the v2.6.0 q0-stickiness failure, a temp folder made outside kitTemp.makeTemp
test('CROSS_OS_RAW_TMPDIR flags tmpdir() and a mkdtempSync built on TEMP, TMP or TMPDIR in tests, and exempts kit-temp.test.mjs', () => {
	assert.deepEqual(rulesOf('tests/a.test.mjs', TMP_BAD), ['1 CROSS_OS_RAW_TMPDIR', '2 CROSS_OS_RAW_TMPDIR']);
	assert.deepEqual(rulesOf('tests/a.test.mjs', "import { tmpdir } from 'node:os';\nconst d = tmpdir();"), ['2 CROSS_OS_RAW_TMPDIR'], 'a destructured tmpdir() counts, its import does not');
	assert.deepEqual(rulesOf('tests/a.test.mjs', `const d = fs.${MKDTEMP}(path.join(root, 'x-'));\nconst e = kitTemp.makeTemp('x-');`), []);
	assert.deepEqual(rulesOf('tests/kit-temp.test.mjs', TMP_BAD), []);
	assert.deepEqual(rulesOf('scripts/a.mjs', TMP_BAD), [], 'scripts own their temp folders; only tests are held');
	assert.deepEqual(rulesOf('tests/a.test.mjs', "const t = 'os.tmpdir()'; // os.tmpdir()"), []);
});

// why: catches the v2.6.0 guards-hold failure, a planted bug on a Windows-only fallback that Linux CI could not make fail
test('CROSS_OS_PLANTED_WIN32_UNTAGGED flags a planted bug that drops only a path || fallback unless it is tagged for win32 or the test is windows-only', () => {
	const body = "test('x', () => {});\n";
	assert.deepEqual(rulesOf('tests/a.test.mjs', PLANT() + body), ['1 CROSS_OS_PLANTED_WIN32_UNTAGGED']);
	assert.deepEqual(rulesOf('tests/a.test.mjs', PLANT(',"os":"win32"') + body), [], 'tagged for win32');
	assert.deepEqual(rulesOf('tests/a.test.mjs', PLANT() + "test('x', { windows: true }, () => {});\n"), [], 'a windows-only test');
	assert.deepEqual(rulesOf('tests/a.test.mjs', PLANT().replace('"to":"const names = listed(dir);"', '"to":"const names = null;"') + body), [], 'the fixed form drops the left side too');
	assert.deepEqual(rulesOf('tests/a.test.mjs', PLANT().replace('"to":"const names = listed(dir);"', '"to":"const names = listed(dir) || [];"') + body), [], 'a fallback kept');
	assert.deepEqual(rulesOf('tests/a.test.mjs', '// planted: {"file":"a.cjs","was":"x = a || b","to":"x = a"}\n' + body), [], 'an ordinary || is not a path fallback');
	assert.deepEqual(rulesOf('tests/a.test.mjs', '// planted: not json\n' + body), []);
	assert.deepEqual(rulesOf('tests/a.test.mjs', `const FIXTURE = \`\n${PLANT()}\`;\n${body}`), [], 'the same line inside a template is a fixture, not a tag');
	assert.deepEqual(rulesOf('tests/a.test.mjs', `${body.replace('{});', '{\n' + PLANT() + '});')}`), ['2 CROSS_OS_PLANTED_WIN32_UNTAGGED'], 'a tag inside the test head counts');
});

// why: guards rule:ci-gate the 0-false-positive claim; an old line the change does not add must never be reported, however bad
test('scanSource reports only calls that touch an added line, including one line of a call that spans several', () => {
	const src = `${SANITIZE_BAD}${JUNCTION_BAD}`;
	assert.deepEqual(rulesOf('tests/a.test.mjs', src, new Set()), []);
	assert.deepEqual(rulesOf('tests/a.test.mjs', src, new Set([2])), [], 'an unrelated added line');
	assert.deepEqual(rulesOf('tests/a.test.mjs', src, new Set([1])), ['1 CODEQL_SINGLE_PASS_SANITIZE']);
	assert.deepEqual(rulesOf('tests/a.test.mjs', src, new Set([4])), ['4 CROSS_OS_JUNCTION_UNLINK']);
	assert.deepEqual(rulesOf('scripts/a.mjs', "const t = s\n\t.replace(\n\t\t/<!--x-->/g,\n\t\t'',\n\t);", new Set([4])), ['2 CODEQL_SINGLE_PASS_SANITIZE'], 'an added line inside the call');
	assert.deepEqual(rulesOf('README.md', SANITIZE_BAD), [], 'a file that is not JavaScript is not read');
	assert.deepEqual(RULES, ['CODEQL_SINGLE_PASS_SANITIZE', 'CROSS_OS_JUNCTION_UNLINK', 'CROSS_OS_RAW_TMPDIR', 'CROSS_OS_PLANTED_WIN32_UNTAGGED']);
});

// why: guards rule:ci-gate the CLI that verify.mjs and the pre-push door run; exit 1 for added bad lines, exit 0 for a legacy file touched elsewhere
test('the CLI exits 1 on added findings in all four rules and 0 when the only touches are unrelated lines of old files', () => {
	const legacy = `${SANITIZE_BAD}${JUNCTION_BAD}${TMP_BAD}export const keep = 1;\n`;
	const { repo, put, commit, base } = mkRepo({ 'scripts/old.mjs': legacy, 'tests/old.test.mjs': legacy });
	put('scripts/old.mjs', legacy.replace('keep = 1', 'keep = 2'));
	put('tests/old.test.mjs', legacy.replace('keep = 1', 'keep = 2'));
	commit('touch legacy');
	const clean = cli(repo, [base]);
	assert.equal(clean.status, 0, clean.stdout + clean.stderr);
	assert.match(clean.stdout, /0 cross-OS or CodeQL findings/);
	put('tests/new.test.mjs', `${SANITIZE_BAD}${JUNCTION_BAD}${TMP_BAD}${PLANT()}test('p', () => {});\n`);
	commit('add bad');
	const bad = cli(repo, [base]);
	assert.equal(bad.status, 1, bad.stdout + bad.stderr);
	for (const rule of RULES) assert.ok(bad.stdout.includes(` ${rule}\n`), `${rule} named in:\n${bad.stdout}`);
	assert.ok(bad.stdout.includes('tests/new.test.mjs:1 CODEQL_SINGLE_PASS_SANITIZE')); // pin: 1
	assert.ok(!bad.stdout.includes('old.'), 'the legacy files stay out of the report');
	const json = JSON.parse(cli(repo, [base, '--json']).stdout);
	assert.equal(json.ok, false);
	assert.deepEqual([...new Set(json.findings.map((f) => f.file))], ['tests/new.test.mjs']);
});

// why: guards rule:ci-gate the exit-2 contract; a check that cannot read its input must say so and never pass quietly
test('the CLI exits 2 for a base that does not resolve, an option-shaped base, a folder that is not a repo and a bad flag', () => {
	const { repo } = mkRepo();
	assert.equal(cli(repo, ['no-such-ref']).status, 2);
	assert.match(cli(repo, ['no-such-ref']).stderr, /does not resolve/);
	assert.equal(cli(repo, ['--output=x']).status, 2);
	assert.equal(cli(repo, ['main', 'extra']).status, 2);
	const bare = fs.realpathSync.native(makeTrackedTemp('xos-bare-'));
	assert.equal(cli(bare, ['main']).status, 2);
	assert.equal(spawnSync(process.execPath, [SCRIPT, 'main', '--root'], { encoding: 'utf8' }).status, 2);
});

// why: guards rule:ci-gate the dirty-tree and diff-config claims; HEAD:<path> decides, whatever the working tree or the user's git config says
test('the CLI reads the committed file, not the working tree, and survives color.diff=always and diff.noprefix=true', () => {
	const { repo, git, put, commit, base } = mkRepo({ 'tests/a.test.mjs': 'export const a = 1;\n' });
	git('config', 'color.diff', 'always');
	git('config', 'diff.noprefix', 'true');
	git('config', 'core.quotepath', 'true');
	put('tests/a.test.mjs', `export const a = 1;\n${TMP_BAD}`);
	put('tests/caf\u00e9.test.mjs', TMP_BAD);
	commit('add temp use');
	put('tests/a.test.mjs', 'export const a = 1;\n');
	const flagged = cli(repo, [base]);
	assert.equal(flagged.status, 1, 'a fix left uncommitted does not hide the committed finding');
	assert.ok(flagged.stdout.includes('tests/a.test.mjs:2 CROSS_OS_RAW_TMPDIR'), flagged.stdout);
	assert.ok(flagged.stdout.includes('tests/caf\u00e9.test.mjs:1'), 'a non-ASCII name is read');
	git('checkout', '-q', '--', 'tests/a.test.mjs');
	const { repo: r2, put: put2, commit: commit2, base: base2 } = mkRepo({ 'tests/a.test.mjs': 'export const a = 1;\n' });
	put2('tests/a.test.mjs', 'export const a = 2;\n');
	commit2('clean change');
	put2('tests/a.test.mjs', `export const a = 2;\n${TMP_BAD}`);
	assert.equal(cli(r2, [base2]).status, 0, 'an uncommitted bad line is not in HEAD, so not in this check');
});

// why: guards rule:ci-gate the mode read; only the exact word enforce turns the check into a failure
test('crossOsCodeqlModeOf is enforce only for the exact word and shadow for everything else', () => {
	const cfg = (v) => JSON.stringify({ crossOsCodeqlParity: v });
	assert.equal(crossOsCodeqlModeOf(cfg({ mode: 'enforce' })), 'enforce');
	for (const t of [cfg({ mode: 'shadow' }), cfg({ mode: 'Enforce' }), cfg({ mode: true }), cfg('enforce'), cfg(null), '{}', 'not json', '', JSON.stringify({ laneEnforcement: 'enforce' })]) {
		assert.equal(crossOsCodeqlModeOf(t), 'shadow', t);
	}
	const shipped = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8'));
	assert.deepEqual(shipped.crossOsCodeqlParity, { mode: 'shadow', soakGate: 'shadow-intake-225-c3-cross-os-codeql', rollbackLatchPath: null });
});

// why: guards rule:ci-gate the shadow-to-enforce wiring in verify.mjs; shadow must warn at exit 1 and enforce must fail, and exit 2 must never fail either way
test('crossOsCodeqlRow warns under shadow, fails under enforce, passes when clean and warns when the check cannot run', () => {
	const cfg = (mode) => JSON.stringify({ crossOsCodeqlParity: { mode } });
	for (const [mode, want] of [['shadow', 'warn'], ['enforce', 'fail'], [null, 'warn']]) {
		const { repo, put, commit, base } = mkRepo({}, mode ? cfg(mode) : '{}');
		put('tests/new.test.mjs', TMP_BAD);
		commit('add bad');
		const row = crossOsCodeqlRow(repo, null, base);
		assert.equal(row.id, 'cross-os-codeql');
		assert.equal(row.status, want, `${mode}: ${row.output}`);
		assert.match(row.output, /CROSS_OS_RAW_TMPDIR/);
		assert.match(row.output, /WHY:[\s\S]*FIX:[\s\S]*SCOPE:/);
		const lost = crossOsCodeqlRow(repo, null, 'no-such-ref');
		assert.equal(lost.status, 'warn', `${mode}: exit 2 is a warning, not a failure`);
		assert.match(lost.output, /could not run/);
	}
	const { repo, put, commit, base } = mkRepo({}, cfg('enforce'));
	put('tests/ok.test.mjs', "test('ok', () => {});\n");
	commit('clean');
	assert.deepEqual(crossOsCodeqlRow(repo, null, base), { id: 'cross-os-codeql', status: 'pass', output: '' });
});

// why: guards rule:ci-gate trust; the mode comes from the base's config, so a branch that flips its own config to shadow cannot soften the check
test('crossOsCodeqlRow reads the mode from the base commit, not the branch, and prefers the base copy of the script', () => {
	const { repo, put, commit, base } = mkRepo({}, JSON.stringify({ crossOsCodeqlParity: { mode: 'enforce' } }));
	put('kit.config.json', JSON.stringify({ crossOsCodeqlParity: { mode: 'shadow' } }));
	put('tests/new.test.mjs', TMP_BAD);
	commit('soften and add bad');
	assert.equal(crossOsCodeqlRow(repo, null, base).status, 'fail');
	const stub = fs.realpathSync.native(makeTrackedTemp('xos-base-'));
	fs.mkdirSync(path.join(stub, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(stub, 'scripts', 'cross-os-codeql-check.mjs'), 'process.exitCode = 0;\n');
	assert.equal(crossOsCodeqlRow(repo, stub, base).status, 'pass', 'the base copy ran, not this kit copy');
});
