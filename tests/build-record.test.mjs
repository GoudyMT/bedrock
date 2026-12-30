// T15 D5 (the owner's lock, 2026-11-12): one build record writes the changelog entry and the PR body, so the two never
// tell different stories, and a record that is not whole cannot write either.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { problems, changelog, prBody, notes, checkRepo, releaseTitle } from '../scripts/build-record.mjs';

kitTemp.sessionRoot();
const record = () => ({
	version: '1.2.0', date: '2026-11-12', level: 'minor', area: 'Test value', title: 'feat: tests say why they are kept',
	headline: 'Every test names what it guards.',
	items: [
		{ id: 'T1', kind: 'changed', text: 'Each test carries a why line.', evidence: 'tests/x.test.mjs', where: 'tests', before: 'no reason', after: 'a why line' },
		{ id: 'S1', kind: 'security', text: 'A PR cannot choose its own map.', evidence: 'commit abc1234' },
		{ id: 'T2', kind: 'added', text: 'A test check.', evidence: 'scripts/test-check.mjs' },
	],
	decisions: [{ decision: 'One record', why: 'the changelog and the body never differ' }],
	verification: ['Every test passed in CI.'],
	sweep: { tier: 'Feature', commit: 'abc1234', dimensions: ['Privacy', 'Supply chain', 'Legal', 'Code security', 'Gaps, scaling, test value', 'Alignment'].map((name) => ({ name, result: 'clean' })), findings: { critical: 0, high: 1, medium: 2, low: 0 },
		fixes: [{ id: 'F1', severity: 'high', text: 'one high, fixed here', commit: 'abc1234', test: 'tests/x.test.mjs::a' }, { id: 'F2', severity: 'low', text: 'one low, a parser edge', commit: 'abc1235', test: 'no test: no real input' }] },
	tests: { before: 10, after: 8 },
});

// why: guards rule:post-merge-check (outward text is ASCII, its title is type: subject within 72 characters, and every item
// shows its evidence): a record that breaks one cannot write the changelog or the body.
test('a build record that is not whole names each gap, and an ASCII-clean whole one has none', () => {
	assert.deepEqual(problems(record()), []);
	const bad = record();
	bad.items[0].kind = 'tweaked';
	delete bad.items[1].evidence;
	bad.title = 'Tests say why';
	bad.headline = `Every test ${String.fromCharCode(0x2014)} names it.`;
	delete bad.sweep.findings.low;
	const found = problems(bad).join('\n');
	for (const gap of [/item 1 kind "tweaked"/, /item 2 \(S1\) has no evidence/, /title is not "type: subject"/, /non-ASCII character \(code 8212\)/, /no low count/]) assert.match(found, gap);
});

// why: catches a record whose item tests field is a bare string or holds a non-key, so CI counts a test no key names
test('a record item names many tests as a list of test keys, and a tests value that is not such a list is refused', () => {
	const good = record();
	good.items[0].tests = ['tests/x.test.mjs::a', 'tests/x.test.mjs::b check'];
	assert.deepEqual(problems(good), []);
	const bare = record();
	bare.items[0].tests = 'tests/x.test.mjs::a';
	assert.match(problems(bare).join('\n'), /item 1 \(T1\)[^\n]*tests/);
	const nonKey = record();
	nonKey.items[0].tests = ['tests/x.test.mjs::a', 'not a test key'];
	assert.match(problems(nonKey).join('\n'), /item 1 \(T1\)[^\n]*tests/);
	const keyShaped = record();
	keyShaped.items[0].tests = ['tests/x.test.mjs::a', 'src/x.mjs::a'];
	assert.match(problems(keyShaped).join('\n'), /item 1 \(T1\)[^\n]*tests/, 'a key-shaped entry outside tests/ was accepted');
	// An entry that is not a string, or whose String() is odd, must be refused by name, never read as a key.
	const arrayEntry = record();
	arrayEntry.items[0].tests = [['tests/x.test.mjs::a']];
	assert.match(problems(arrayEntry).join('\n'), /item 1 \(T1\)[^\n]*tests/, 'an array entry was read as a test key');
	// A JSON object whose toString is a string makes String() throw, so it is read in a try: a throw is a failed assertion here.
	const objectEntry = record();
	objectEntry.items[0].tests = JSON.parse('[{"toString":"tests/x.test.mjs::a"}]');
	let objectFound = '';
	try { objectFound = problems(objectEntry).join('\n'); } catch (e) { objectFound = `crash: ${e.message}`; }
	assert.match(objectFound, /item 1 \(T1\)[^\n]*tests/, 'an object entry crashed the check or was read as a key');
	const trailing = record();
	trailing.items[0].tests = ['tests/x.test.mjs::a '];
	assert.match(problems(trailing).join('\n'), /item 1 \(T1\)[^\n]*tests/, 'a key with a trailing space was accepted');
	const star = record();
	star.items[0].tests = ['tests/*.test.mjs::a'];
	assert.match(problems(star).join('\n'), /item 1 \(T1\)[^\n]*tests/, 'a key with a * in its path was accepted');
	const single = record();
	single.items[0].test = 'not a test key';
	assert.match(problems(single).join('\n'), /item 1 \(T1\)[^\n]*test/, 'a bad singular test value was accepted');
});

// why: catches a changelog and a PR body that drift from the record they are written from.
test('the record writes the changelog in kind order and the PR body with its summary row and review', () => {
	const log = changelog(record());
	assert.equal(log.split('\n')[0], '## 1.2.0 - 2026-11-12');
	assert.ok(log.indexOf('### Added') < log.indexOf('### Changed') && log.indexOf('### Changed') < log.indexOf('### Security'), log);
	const body = prBody(record());
	// pin: 1 (the H1 the PR-body audit reads as <Area>: <title subject>)
	assert.equal(body.split('\n')[0], '## Test value: tests say why they are kept');
	assert.ok(body.includes('| tests | no reason | a why line |'), body);
	assert.ok(!body.includes('| A PR cannot'), 'an item with no where got a summary row');
	assert.match(body, /\*\*High and critical findings:\*\* 1, each fixed here[\s\S]*one high, fixed here/);
	assert.match(body, /Tests: 10 before, 8 after/);
});

// why: guards rule:post-merge-check: CI holds a PR that moves VERSION to its record. pin: 1 (GitHub reads these lines)
test('CI checks the build record on every PR that moves VERSION', () => {
	const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
	const step = ci.split('- name: Build record\n')[1].split('- name:')[0];
	// The build 17 sweep: the base commit's copy of the record check runs, reading this PR's tree.
	assert.match(step, /if git diff --quiet "\$PR_BASE" HEAD -- VERSION; then .*; else KIT_RECORD_ROOT=\. node "\$B" check; fi/); // pin: 1
	assert.match(step, /B="\$RUNNER_TEMP\/base\/scripts\/build-record\.mjs"/);
	// v2.6.5 U6: hotfix/patch PRs with unchanged VERSION are decoupled from build-record owed bumps; moved VERSION still checks.
	assert.match(step, /VERSION unchanged: hotfix\/patch PR - no build record owed/);
	assert.doesNotMatch(step, /pr-scope\.mjs/);
	// K105: the same PR's fix ledger is read by the test check, which states each named test's verdict.
	const check = ci.split('- name: Test check\n')[1].split('- name:')[0];
	assert.match(check, /if ! git diff --quiet "\$BASE_SHA" HEAD -- VERSION; then record=\(--record "docs\/builds\/\$\(tr -d '\\r\\n' < VERSION\)\.json"\); fi/); // pin: 1
	// K128 (build 17): the base commit's copy of the check runs.
	assert.match(check, /test-check\.mjs" "\$BASE_SHA" [^\n]*"\$\{record\[@\]\}"/);
	// K24 (the owner, 2026-11-17): the check is a gate, so a finding fails the job.
	assert.match(check, /test-check\.mjs" "\$BASE_SHA" --strict /);
});

// why: guards rule:post-merge-check (the changelog a release ships is the one its record writes, for the version it names).
test('the repo check fails when VERSION, the record and the top changelog entry disagree', () => {
	const dir = kitTemp.makeTemp('record-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(record()));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(record())}\n## 1.1.0 - 2026-11-01\n\nOld.\n`);
	assert.deepEqual(checkRepo(dir).problems, []);
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(record()).replace('A test check.', 'A check.')}`);
	assert.match(checkRepo(dir).problems.join('\n'), /top CHANGELOG\.md entry.*record writes/);
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.3.0\n');
	assert.match(checkRepo(dir).problems.join('\n'), /cannot read docs[\\/]builds[\\/]1\.3\.0\.json/);
});

// why: guards rule:post-merge-check. K15, the 1.27.0 build: the body the record wrote failed the PR body audit (line length,
// AI words, too many verification bullets, a dimension missing), so it was fitted by hand. Now a record either names
// what the audit would fail, or writes a body that passes it.
test('a whole record writes a PR body that passes the audit, and one that would fail names why', () => {
	const real = problems(JSON.parse(fs.readFileSync(path.resolve('docs/builds/1.27.0.json'), 'utf8'))).join('\n');
	for (const gap of [/mechanism or AI word/, /spaced dash/, /over 240 characters/, /verification has more than 3/]) assert.match(real, gap);
	const rec = record();
	rec.headline = `${'Every kit test now names the rule it guards, and the ones that guarded nothing new are gone. '.repeat(3)}`.trim();
	rec.items[0].text = 'Each test carries a why line naming the rule it guards, read by a script that holds new tests to the same bar. '.repeat(2).trim();
	rec.verification = ['Every test passed in CI on Linux and Windows, and the install check passed on both.', 'The mutation check ran.', 'The planted cases held.'];
	// One row is a Fix review's shape; a Feature review names all six from build 20.
	rec.sweep.dimensions = [{ name: 'Code security', result: 'clean' }];
	rec.sweep.tier = 'Fix';
	assert.deepEqual(problems(rec), []);
	const dir = kitTemp.makeTemp('recbody-');
	const f = path.join(dir, 'body.md');
	fs.writeFileSync(f, prBody(rec));
	const r = spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), f, rec.title, '31'], { encoding: 'utf8', cwd: dir });
	assert.equal(r.status, 0, r.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('\n'));
});
// why: guards the owner's pick of E14, 2026-11-15; catches release notes drafted by hand that drift from the record (E14, 1.35.0): the notes are written from the
// same record, split by reach, and pass the release-notes audit as written.
test('the record writes release notes that split what projects get from what stays in the kit, and pass the audit', () => {
	const rec = record();
	rec.alignment = 'v1.2.0 is the test value step.';
	rec.items[2].reach = 'kit';
	rec.upgrading = 'Run install user first, then install project in each project.';
	rec.limits = 'A test with no why line still runs.';
	const text = notes(rec);
	const lines = text.split('\n');
	assert.equal(lines[0], '# Methodology Kit v1.2.0');
	assert.ok(text.indexOf('## What changed for projects') < text.indexOf('- Each test carries a why line.'), text);
	assert.ok(text.indexOf('## What changed in the kit itself') < text.indexOf('- A test check.'), text);
	assert.ok(text.indexOf('- A test check.') > text.indexOf('- A PR cannot choose its own map.'), 'a kit-only item is not listed for projects');
	assert.match(text, /^A minor release\. v1\.2\.0 is the test value step\.$/m);
	assert.match(text, /^## Upgrading\n\nRun install user first/m);
	assert.match(text, /^Known limits: .*no why line/m);
	const file = path.join(kitTemp.makeTemp('notes-'), 'notes.md');
	fs.writeFileSync(file, text);
	const audit = spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), file, '1.2.0'], { encoding: 'utf8', cwd: path.dirname(file) });
	assert.equal(audit.status, 0, audit.stdout + audit.stderr);
	const kitOnly = record();
	kitOnly.items.forEach((it) => { it.reach = 'kit'; });
	assert.doesNotMatch(notes(kitOnly), /What changed for projects/);
	const bad = record();
	bad.items[0].reach = 'everyone';
	assert.match(problems(bad).join('\n'), /reach "everyone"/);
});

// K109 (1.40.0 verify): an item with no reach was filed under projects, so the kit-only why-line format reached the
// 1.40.0 notes as a project change. From 1.41.0 each item says its reach; older records need not (1.40.0's why-line row was set by hand).
// why: catches a build record item filed under projects by a missing reach (K109)
test('from 1.41.0 every record item states its reach, projects or kit', () => {
	const rec = record();
	rec.version = '1.41.0';
	rec.items.forEach((it) => { it.reach = 'projects'; });
	assert.deepEqual(problems(rec), []);
	delete rec.items[2].reach;
	assert.match(problems(rec).join('\n'), /item 3 \(T2\) names no reach/);
	assert.deepEqual(problems(record()), [], 'a record before 1.41.0 may leave reach out');
	rec.version = '2.0.0';
	assert.match(problems(rec).join('\n'), /names no reach/, 'the series to 2.0.0 keeps the rule');
});

// K139 (build 18, seen on PR 53): a record with no item naming a where wrote a Summary of a header and no rows, and
// both the record check and the PR body audit passed it.
// why: catches a PR body whose Summary table is empty passing the record check and the PR body audit
test('from 1.44.0 a record needs a Where row, and the PR body audit refuses a Summary with no rows', () => {
	const rec = record();
	rec.version = '1.44.0';
	rec.items.forEach((it) => { it.reach = 'kit'; });
	assert.deepEqual(problems(rec), []);
	delete rec.items[0].where;
	assert.match(problems(rec).join('\n'), /no item names a where/);
	const old = record();
	delete old.items[0].where;
	assert.deepEqual(problems(old), [], 'a record before 1.44.0 keeps its old rule');
	const dir = kitTemp.makeTemp('recsummary-');
	const f = path.join(dir, 'body.md');
	fs.writeFileSync(f, prBody(old));
	for (const audit of ['project/.claude/pr-body-audit.mjs', 'user/kit-tools/audits/pr-body-audit.mjs']) {
		const r = spawnSync(process.execPath, [path.resolve(audit), f, old.title, '31'], { encoding: 'utf8', cwd: dir });
		assert.match(r.stdout, /FAIL\s+Summary is a before \/ after table/, audit);
	}
	// The build 18 sweep: a body with CRLF line ends and a space after a row's last bar still has its rows.
	fs.writeFileSync(f, prBody(rec.version ? record() : old).replace(/\|\n/g, '| \n').replace(/\n/g, '\r\n'));
	for (const audit of ['project/.claude/pr-body-audit.mjs', 'user/kit-tools/audits/pr-body-audit.mjs']) {
		const r = spawnSync(process.execPath, [path.resolve(audit), f, old.title, '31'], { encoding: 'utf8', cwd: dir });
		assert.match(r.stdout, /PASS\s+Summary is a before \/ after table/, audit);
	}
});

// K96 (build 12, reproduced on the 1.37.0 draft): the record check reads a dash only in prose, outside code spans, so
// it passed a line quoting `approve.mjs --tap "<act>"`, and the notes audit then failed that draft on its double
// hyphen; the live line was reworded by hand. A flag in code is code, in the notes as in the record; prose is still held.
// why: catches release notes the record writes that the notes audit then refuses
test('a record line that quotes a command with a --flag writes notes the audit passes; a prose double hyphen still fails', () => {
	const rec = record();
	rec.items[0].text = 'A tap check, `approve.mjs --tap "<act>"`, reads a Yes before the owner is handed a command.';
	assert.deepEqual(problems(rec), []);
	const dir = kitTemp.makeTemp('notes-');
	const audit = (text) => { const f = path.join(dir, 'notes.md'); fs.writeFileSync(f, text); return spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), f, '1.2.0'], { encoding: 'utf8', cwd: dir }); };
	const r = audit(notes(rec));
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.equal(audit(`${notes(rec)}\n\n\`\`\`bash\nnode scripts/kit.mjs install project --dry-run\n\`\`\`\n`).status, 0, 'a flag in a code block failed');
	assert.match(audit(`${notes(rec)}\nUpgrading is quick -- run install.\n`).stdout, /double hyphen/);
	assert.match(audit(`${notes(rec)}\nRun \`install\` -- then check.\n`).stdout, /double hyphen/);
	// The sweep: read as CommonMark reads fences and spans, so no line turns the rest of the notes into code.
	const dashes = (tail) => (audit(`${notes(rec)}\n${tail}`).stdout.match(/double hyphen/g) || []).length;
	assert.equal(dashes('```x``` names the key -- in prose.\n\nLater prose -- another dash.\n'), 2, 'an inline span read as a fence');
	assert.equal(dashes('~~~md\n```js\n~~~\n\nLater prose -- a dash.\n'), 1, 'a backtick line closed a tilde fence');
	assert.equal(dashes('````md\n```js\n````\n\nLater prose -- a dash.\n'), 1, 'a shorter fence closed a longer one');
	assert.equal(dashes('Text.\n\n    ```\n\nLater prose -- a dash.\n'), 1, 'an indented block read as a fence');
	assert.equal(dashes('Press the ` key -- then the `` key.\n'), 1, 'runs of two lengths read as a span');
	assert.equal(dashes('~~~\nnode x --flag\n~~~\n'), 0, 'a flag in a tilde fence');
});

// K102 (build 13, reproduced on the installed 1.38.0 audit): the record check reads its tool words outside code
// spans, but the notes audit read them everywhere, so a line naming `.claude/loop-state.json` passed the record and
// failed the notes as "AI or tool reference"; the 1.38.0 line was reworded by hand. Same class as K96.
// why: catches release notes the record writes that the notes audit then refuses on a path in code
test('a record line that names a .claude path in code writes notes the audit passes; a tool word in prose still fails', () => {
	const rec = record();
	rec.items[0].text = 'The loop keeps its state in `.claude/loop-state.json`, beside the bounds file.';
	assert.deepEqual(problems(rec), []);
	const dir = kitTemp.makeTemp('notes-');
	const audit = (text) => { const f = path.join(dir, 'notes.md'); fs.writeFileSync(f, text); return spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), f, '1.2.0'], { encoding: 'utf8', cwd: dir }); };
	const r = audit(notes(rec));
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.equal(audit(`${notes(rec)}\n\n\`\`\`bash\nnode ~/.claude/kit-tools/use-check.mjs\n\`\`\`\n`).status, 0, 'a .claude path in a code block failed');
	const tools = (tail) => (audit(`${notes(rec)}\n${tail}`).stdout.match(/AI or tool reference/g) || []).length;
	assert.equal(tools('Claude wrote the loop.\n'), 1, 'a tool word in prose passed');
	assert.equal(tools('Run `install` with Claude beside it.\n'), 1, 'a tool word beside a span passed');
	assert.equal(tools('This was drafted by an agent.\n'), 1, 'how-it-was-made phrasing passed');
	assert.equal(tools('```x``` names it; Claude helped.\n'), 1, 'an inline span read as a fence hid prose');
	// The build 13 sweep: K102 lets a path through, not a tool name: the page shows code too, so a tool named in a span or
	// a fence still fails, and a span wrapped onto the next line hides no prose.
	assert.equal(tools('This release was made with `Claude Code`.\n'), 1, 'a tool name in a span');
	assert.equal(tools('Every change here was `generated by AI`.\n'), 1, 'how it was made, in a span');
	assert.equal(tools('```\nGenerated with Claude Code\n```\n'), 1, 'a tool name in a fence');
	assert.equal(tools('Paths read as code, such as `docs/builds/x.json\nand .kit/y.json`; Claude wrote it, see `kit.mjs`.\n'), 1, 'prose after a wrapped span');
	assert.equal(tools('Run `node ~/.claude/kit-tools/use-check.mjs` or open .claude/bounds.json.\n'), 0, 'paths, in code and in prose');
	assert.equal(tools('Status flags a `claude` command older than 2.1.325.\n'), 0, 'a program name in code (the 1.36.0 notes)');
	assert.equal(tools('Status flags a claude command older than 2.1.325.\n'), 1, 'the same word in prose');
	const dashes = (tail) => (audit(`${notes(rec)}\n${tail}`).stdout.match(/double hyphen/g) || []).length;
	assert.equal(dashes('See `docs/builds/x.json\nand y.json` -- then `kit.mjs`.\n'), 1, 'a dash after a wrapped span');
});

// The build 13 sweep: the PR body audit now reads the tier at the start of the review line, and a record could write a
// tier it fails ("Deep sweep"), against the record's promise that it cannot write a body the audit fails.
// why: catches a build record whose PR body the audit would refuse on its sweep tier
test('a record names a sweep tier the PR body audit reads, with modifiers only in a parenthesis', () => {
	for (const tier of ['Feature', 'Fix (security-sensitive)', 'Triage']) {
		const rec = record();
		rec.sweep.tier = tier;
		assert.deepEqual(problems(rec), [], tier);
	}
	for (const tier of ['Deep sweep', 'Light check', 'Feature, security-sensitive']) {
		const rec = record();
		rec.sweep.tier = tier;
		assert.match(problems(rec).join('\n'), /sweep tier/, tier);
	}
	// Build 20 (the 1.45.0 record named four dimensions, and PR 58 lost two rows): a Feature, First push or Launch gate
	// review names all six; a Fix or Triage names what it touched.
	const four = record();
	four.sweep.dimensions = four.sweep.dimensions.filter((d) => !/^(Supply chain|Legal)$/.test(d.name));
	assert.match(problems(four).join('\n'), /Feature[^\n]*six dimensions: missing Supply chain, Legal/);
	// First push and Launch gate are held the same (the build 20 sweep).
	for (const tier of ['First push', 'Launch gate']) {
		four.sweep.tier = tier;
		assert.match(problems(four).join('\n'), new RegExp(`a ${tier} review names all six dimensions`), tier);
	}
	four.sweep.tier = 'Fix (security-sensitive)';
	assert.deepEqual(problems(four), []);
});

// why: guards the owner's pick of E14, 2026-11-15: the notes command prints the draft, and its upgrading and limits
// lines are held to the same prose rules as the rest of the record.
test('build-record notes prints the draft, and the upgrading and limits lines are audited as prose', () => {
	const bad = record();
	bad.limits = 'Written with Claude -- fast.';
	assert.match(problems(bad).join('\n'), /mechanism or AI word|spaced dash/);
	const dir = kitTemp.makeTemp('notes-cli-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	const rec = record();
	fs.writeFileSync(path.join(dir, 'docs', 'builds', 'r.json'), JSON.stringify(rec));
	const r = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'notes', path.join(dir, 'docs', 'builds', 'r.json')], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, notes(rec));
	assert.match(r.stdout, /^## Upgrading\n\nRun `install user` first/m, 'the default upgrading line');
	// Build 20 (five of eleven release titles were a bare tag; v1.45.0 went out with the changelog entry as its notes):
	// one command writes the notes file and prints the one publish line, title included.
	const out = path.join(dir, 'notes.md');
	const rel = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'release', path.join(dir, 'docs', 'builds', 'r.json'), out], { encoding: 'utf8' });
	assert.equal(rel.status, 0, rel.stderr);
	assert.equal(fs.readFileSync(out, 'utf8'), notes(rec));
	assert.equal(rel.stdout.trim(), `gh release create v1.2.0 --title "Methodology Kit v1.2.0" --notes-file "${out}"`);
});

// H5: a published release carries either brand in its title until the title flips; the record still writes the old brand.
// why: guards rule:post-merge-check - release title is accepted under either brand and under no other name (H5)
test('the release title is accepted under either brand and under no other name (H5)', async () => {
	const br = await import('../scripts/build-record.mjs');
	assert.equal(br.barOf, undefined, 'barOf removed in EVT-0452');
	assert.equal(typeof br.releaseTitleAccepted, 'function', 'releaseTitleAccepted exported');
	assert.deepEqual(br.RELEASE_BRANDS, ['Methodology Kit', 'Bedrock']);
	assert.deepEqual(br.releaseTitles('1.2.0'), ['Methodology Kit v1.2.0', 'Bedrock v1.2.0']);
	assert.equal(releaseTitle(record()), 'Methodology Kit v1.2.0', 'the record writes the old brand until the title flips');
	for (const name of ['Methodology Kit v1.2.0', 'Bedrock v1.2.0']) assert.equal(br.releaseTitleAccepted(name, '1.2.0'), true, name);
	for (const name of ['v1.2.0', 'Bedrock v1.2.1', 'bedrock v1.2.0', 'Methodology Kit 1.2.0', 'Bedrock v1.2.0 ', 'Kit v1.2.0', '', undefined]) assert.equal(br.releaseTitleAccepted(name, '1.2.0'), false, String(name));
});

// K105 (build 13, PR 49): the PR said each finding had a test that fails first, and nothing checked it; six low or
// medium parser edges got tests only because every fix needed one. The fix ledger is now rows in the record: a high,
// critical, security or owner-rule fix names its test, a low or medium may say no real input shows it, and the body's
// fix line is written from the rows, never typed.
// why: guards rule:test-value
test('the fix ledger needs a test for a high, critical, security or owner fix, and the body counts it from the rows', () => {
	assert.deepEqual(problems(record()), []);
	const body = prBody(record());
	assert.match(body, /one high, fixed here\..*abc1234, with a named test\./);
	const gap = (edit) => { const r = record(); edit(r); return problems(r).join('\n'); };
	assert.match(gap((r) => { r.sweep.fixes[0].test = 'no test: no real input'; }), /fix F1 \(high\) names no test/);
	assert.match(gap((r) => { r.sweep.fixes[1].security = true; }), /fix F2 \(low, security\) names no test/);
	assert.match(gap((r) => { r.sweep.fixes[1].test = 'none'; }), /fix F2 test "none".*not a test key.*"no test: no real input"/);
	assert.match(gap((r) => { r.verification = ['Each sweep finding has a test that fails first.']; }), /fix-test claim.*written from sweep\.fixes/);
	assert.match(gap((r) => { delete r.sweep.fixes; }), /sweep has no fixes list/);
	assert.match(gap((r) => { r.sweep.fixes = []; }), /1 high or critical finding\(s\).*0 high or critical fix row/);
});

// The build 14 sweep: an accepted line of any severity hid a high fix row, a flag typed as a string read as false, a
// guard-file fix could be typed medium with no test, the body named test keys the PR body audit then failed, and a
// line about the auto-fix push read as a typed fix-test claim.
// why: guards rule:test-value
test('the fix ledger counts only accepted highs, takes flags as booleans, and writes body lines the audit passes', () => {
	const gap = (edit) => { const r = record(); edit(r); return problems(r).join('\n'); };
	assert.match(gap((r) => { r.sweep.fixes[0].severity = 'medium'; r.sweep.fixes[0].test = 'no test: no real input'; r.sweep.accepted = ['A low wording nit, accepted by the owner']; }), /1 high or critical finding\(s\).*0 high or critical fix row/);
	assert.equal(gap((r) => { r.sweep.fixes.shift(); r.sweep.accepted = ['High: the probe log keeps a path; accepted by the owner']; }), '');
	assert.match(gap((r) => { r.sweep.fixes[1].security = 'true'; }), /fix F2 security is not true or false/);
	assert.match(gap((r) => { r.sweep.fixes[0].text = 'x'.repeat(220); }), /fix F1 writes a body line over 240 characters/);
	assert.match(gap((r) => { r.sweep.fixes[1].text = 'the checker brief was wrong'; }), /mechanism or AI word/);
	assert.equal(gap((r) => { r.verification = ['CI is green; the auto-fix run re-ran the covering tests and pushed once.']; }), '');
	const body = prBody(record());
	assert.doesNotMatch(body, /tests\/x\.test\.mjs::a/, 'the body names a test key the audit reads as prose');
	assert.match(body, /Fix tests:\*\* 1 names? a test.*CI's test check.*1 with no test: no real input/);
});

// why: guards rule:test-value (the build 14 sweep: a fix row's commit was never read, so a guard fix typed as medium
// shipped with no test).
test('the repo check reads each fix commit and names a guard file fixed with no test', () => {
	const dir = kitTemp.makeTemp('record-git-');
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
	git('init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'project', '.claude'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'project', '.claude', 'guard.cjs'), 'x\n');
	git('add', '.'); git('commit', '-qm', 'guard');
	const sha = git('rev-parse', 'HEAD').stdout.trim();
	const rec = record();
	rec.sweep.fixes[1].commit = sha.slice(0, 7);
	rec.sweep.fixes[0].commit = 'deadbee';
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(rec));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}`);
	const found = checkRepo(dir).problems.join('\n');
	assert.match(found, /fix F2 changes project\/\.claude\/guard\.cjs.*a guard or gate file.*mark it security and name its test/);
	assert.match(found, /fix F1 commit deadbee is not a commit here/);
});

// The build 14 sweep: the body's fix lines were written from the record, but a hand edit after that was read by no
// check. CI's body job now holds them to the record when VERSION moves.
// why: guards rule:post-merge-check
test('the body check holds the fix lines of a published body to the record', () => {
	const dir = kitTemp.makeTemp('record-body-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(record()));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(record())}`);
	const body = path.join(dir, 'body.md');
	const run = () => spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'body', body], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir } });
	fs.writeFileSync(body, prBody(record()).replace(/\n/g, '\r\n'));
	assert.equal(run().status, 0, run().stdout + run().stderr);
	fs.writeFileSync(body, prBody(record()).replace('1 with no test', '0 with no test'));
	const r = run();
	assert.equal(r.status, 1);
	assert.match(r.stderr, /fix lines differ.*build record/);
	// pin: 1 (GitHub runs these lines)
	const job = fs.readFileSync(path.resolve('.github/workflows/pr-body.yml'), 'utf8');
	assert.match(job, /fetch-depth: 0/);
	// K128 (build 17): the base commit's copy matches the body, reading this PR's record.
	assert.match(job, /if git diff --quiet "origin\/\$BASE_REF" HEAD -- VERSION; then [^\n]*; else B="\$RUNNER_TEMP\/base\/scripts\/build-record\.mjs"; [^\n]*KIT_RECORD_ROOT=\. node "\$B" body "\$RUNNER_TEMP\/pr-body\.md"; fi/); // pin: 1
});

// K125 (the owner, 2026-11-17): the build's PR body and its release notes carry the same Visuals section, written once
// in the record by the Visuals script; the record check runs the section's own checks, and CI holds the body's copy to
// the record as it holds the fix lines.
const VISUALS = {
	summary: 'Visuals: the always-loaded rules file 27,609 B to 23,834 B (cap 25,000 B)',
	fold: true,
	body: ['Rules file loads 1,300 fewer tokens at each session start: about $5.20 less per 1,000 sessions at the uncached', 'input price.', '', '```text', 'Rules file, bytes (| = limit 25,000)',
		`before  ${'#'.repeat(36)}|###  27,609`, `after   ${'#'.repeat(35)} |     23,834`, '```', '', '| Metric | Before | After | Change | Limit | Source |', '|---|---|---|---|---|---|',
		'| Rules file | 27,609 B | 23,834 B | -3,775 B (-13.7%) | 25,000 B | measured: bytes at 83ab095 and 1a2b3c4 |',
		'| Rules file: tokens read at each session start | 9,800 | 8,500 | -1,300 (-13.3%) | none | measured: session context report |',
		'| Rules file: cost per 1,000 sessions | $39.20 | $34.00 | -$5.20 (-13.3%) | none | derived: tokens x $4 per million input tokens, uncached (2026-11-03) |',
		'', '**Why each number moved**', '', '- **Rules file:** module text moved to the skills that use it.', '- **Rules file: tokens read at each session start:** follows from the size.',
		'- **Rules file: cost per 1,000 sessions:** follows from the tokens it loads.'].join('\n'),
};
// why: guards rule:post-merge-check
test('a record with Visuals writes them into the PR body and after the notes known limits, checked, and CI holds the copy', () => {
	const rec = { ...record(), limits: 'One known limit.', visuals: VISUALS };
	assert.deepEqual(problems(rec), []);
	const body = prBody(rec);
	assert.match(body, /Version alignment: YES\.[^\n]*\n\n<details>\n<summary>Visuals: the always-loaded rules file 27,609 B to 23,834 B \(cap 25,000 B\)<\/summary>\n\nRules file loads/); // pin: 1
	assert.ok(body.includes(`before  ${'#'.repeat(36)}|###  27,609`), 'the chart is not wrapped');
	const std = path.join(kitTemp.makeTemp('vis-body-'), 'body.md');
	fs.writeFileSync(std, body);
	const audit = spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), std, rec.title], { encoding: 'utf8', cwd: path.dirname(std) });
	assert.match(audit.stdout, /PASS +Visuals: numbers, chart and why lines check out +checked/); // pin: 1
	const text = notes(rec);
	assert.ok(text.indexOf('Known limits:') < text.indexOf('## Visuals\n\nRules file loads'), text);
	const file = path.join(kitTemp.makeTemp('vis-notes-'), 'notes.md');
	fs.writeFileSync(file, text);
	const release = spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), file, '1.2.0'], { encoding: 'utf8', cwd: path.dirname(file) });
	assert.equal(release.status, 0, release.stdout);
	assert.match(problems({ ...rec, visuals: { ...VISUALS, body: VISUALS.body.replace('-3,775 B', '-3,000 B') } }).join('\n'), /Visuals: row 1 \(Rules file\): change is -3,775 B/);
	assert.match(problems({ ...rec, visuals: { ...VISUALS, summary: 'Rules file shrank' } }).join('\n'), /visuals summary is one line/);
	// The Visuals sweep: a summary with a line break hid the fold from every check; a section as visuals.mjs prints it, heading
	// and all, is taken as is; fold false writes the fifth section; fold must be true or false.
	assert.match(problems({ ...rec, visuals: { ...VISUALS, summary: 'Visuals: x\ny', body: 'anything | not checked\n- **x:** <why>' } }).join('\n'), /visuals summary is one line/);
	assert.deepEqual(problems({ ...rec, visuals: { ...VISUALS, body: `<details>\n<summary>Visuals: x</summary>\n\n${VISUALS.body}\n</details>` } }), []);
	assert.deepEqual(problems({ ...rec, visuals: { ...VISUALS, body: `### Visuals\n\n${VISUALS.body}` } }), []);
	const open = { ...rec, visuals: { ...VISUALS, fold: false } };
	assert.match(prBody(open), /Version alignment: YES\.[^\n]*\n\n### Visuals\n\nRules file loads/);
	assert.match(problems({ ...rec, visuals: { ...VISUALS, fold: 'yes' } }).join('\n'), /fold true or false/);
	assert.match(problems({ ...rec, visuals: { ...VISUALS, body: 'Rules file loads less.' } }).join('\n'), /no table with the header/);
	// CI: a body whose Visuals differ from the record's is named, as a fix line is.
	const dir = kitTemp.makeTemp('record-vis-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(rec));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}`);
	const run = (b) => { fs.writeFileSync(path.join(dir, 'body.md'), b); return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'body', path.join(dir, 'body.md')], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir } }); };
	assert.equal(run(body).status, 0, run(body).stderr);
	const edited = run(body.replace('$5.20 less per 1,000', '$9.99 less per 1,000'));
	assert.equal(edited.status, 1);
	assert.match(edited.stderr, /Visuals section differs from the build record/);
	// A hand edit deep in the section (a table row, a why line) is caught too, not only in its first lines.
	assert.equal(run(body.replace('| 9,800 | 8,500 |', '| 9,900 | 8,500 |')).status, 1, 'a table row edited by hand');
	assert.equal(run(body.replace('follows from the tokens it loads.', 'follows from nothing.')).status, 1, 'a why line edited by hand');
});

// why: guard proof: it catches build-record on an open above-low next.jsonl row with "Accepted risks: none" (U6 fails)
test('the repo check fails a record that says no accepted risks while its next.jsonl holds an open above-low row, and kit-start.cjs is a guarded file', async () => {
	const dir = kitTemp.makeTemp('record-next-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(record()));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(record())}`);
	assert.match(prBody(record()), /Accepted risks:\*\* none/);
	const next = path.join(dir, 'docs', 'builds', '1.2.0.next.jsonl');
	const row = (text) => JSON.stringify({ text, at: '2026-11-23T12:32:15.353Z' });
	// Control: a deferred low row is no open above-low finding.
	fs.writeFileSync(next, `${row('1.2.0 sweep L1 a low note in a parser edge')}\n`);
	assert.deepEqual(checkRepo(dir).problems, []);
	// An open high row contradicts "none".
	fs.writeFileSync(next, `${row('1.2.0 sweep H1 a high finding the guard misses')}\n`);
	assert.match(checkRepo(dir).problems.join('\n'), /1\.2\.0\.next\.jsonl/);
	// Medium and critical rows contradict "none" as well; each is named.
	fs.writeFileSync(next, `${row('1.2.0 sweep M1 a medium finding left open')}\n`);
	assert.match(checkRepo(dir).problems.join('\n'), /1\.2\.0\.next\.jsonl/, 'an open medium row');
	fs.writeFileSync(next, `${row('1.2.0 sweep C1 a critical finding left open')}\n`);
	assert.match(checkRepo(dir).problems.join('\n'), /1\.2\.0\.next\.jsonl/, 'an open critical row');
	// Control: a record that accepts risks is not contradicted by an open high row.
	const accepting = record();
	accepting.sweep.accepted = ['medium: a known parser edge, the owner accepted it'];
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(accepting));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(accepting)}`);
	fs.writeFileSync(next, `${row('1.2.0 sweep H1 a high finding the guard misses')}\n`);
	assert.doesNotMatch(checkRepo(dir).problems.join('\n'), /next\.jsonl/, 'a record with accepted risks');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(record()));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(record())}`);
	// Control: a later closing row settles it.
	fs.writeFileSync(next, `${row('1.2.0 sweep H1 a high finding the guard misses')}\n${row('fixed: 1.2.0 sweep H1 a high finding the guard misses')}\n`);
	assert.deepEqual(checkRepo(dir).problems, []);
	const { GUARDED } = await import('../scripts/build-record.mjs');
	assert.equal(GUARDED.test('user/kit-tools/kit-start.cjs'), true);
	assert.equal(GUARDED.test('user/kit-tools/kit-start.cjs.bak'), false, 'the name ends the match');
});

// why: guard proof: it catches build-record missing open rows whose severity is the word form, as in 1.51.4 sweep high S16F5 (U6)
test('the repo check names an open word-form high or medium row under "Accepted risks: none", and not a low one', () => {
	const dir = kitTemp.makeTemp('record-word-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(record()));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(record())}`);
	assert.match(prBody(record()), /Accepted risks:\*\* none/);
	const next = path.join(dir, 'docs', 'builds', '1.2.0.next.jsonl');
	const row = (text) => JSON.stringify({ text, at: '2026-11-23T12:32:15.353Z' });
	// Control: a word-form low row is no open above-low finding.
	fs.writeFileSync(next, `${row('1.2.0 sweep low S1F3: a low note in a parser edge')}\n`);
	assert.deepEqual(checkRepo(dir).problems, []);
	fs.writeFileSync(next, `${row('1.2.0 sweep high S1F1: a high finding the guard misses')}\n`);
	assert.match(checkRepo(dir).problems.join('\n'), /1\.2\.0\.next\.jsonl/, 'an open word-form high row');
	fs.writeFileSync(next, `${row('1.2.0 sweep medium S1F2: a medium finding left open')}\n`);
	assert.match(checkRepo(dir).problems.join('\n'), /1\.2\.0\.next\.jsonl/, 'an open word-form medium row');
});

// why: guards rule:tdd (a guarded grant, plugin, worker, measure, or antigravity path whose fix can ship with no test)
test('GUARDED names the grant plugin worker measure and antigravity adapter paths', async () => {
	const { GUARDED } = await import('../scripts/build-record.mjs');
	const yes = [
		'user/kit-tools/owner-grant.cjs',
		'user/kit-tools/grant.mjs',
		'user/kit-tools/plugin-launch.cjs',
		'user/kit-tools/worker.mjs',
		'user/kit-tools/ci-measure.mjs',
		'user/kit-tools/agy-adapter.cjs',
		'scripts/kit-agy-install.mjs',
	];
	const faults = [];
	for (const rel of yes) if (GUARDED.test(rel) !== true) faults.push(`${rel} is not guarded`);
	if (GUARDED.test('user/kit-tools/owner-grant.cjs.bak') !== false) faults.push('a trailing suffix still matched');
	assert.deepEqual(faults, []);
});

// why: catches build-record body with long retest lines (U5 B3-5)
test('build-record body with long retest lines', () => {
	const rec = record();
	rec.sweep.deferred = ['retest: 1234567 the planted case now fails first on the old code and passes on the new code, so the line that reads each retest is held by a test that can really fail, ending with sentinelword'];
	assert.deepEqual(problems(rec), []);
	const lines = prBody(rec).split('\n').filter((l) => l.startsWith('  - retest:'));
	assert.equal(lines.length, 1, 'there is not exactly one retest line');
	assert.ok(lines[0].includes('sentinelword'), `the retest line is cut short: ${lines[0]}`);
});

// why: catches build-record with two Secrets lines (U5 uses)
test('build-record with two Secrets lines', () => {
	const dir = kitTemp.makeTemp('record-secrets-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(record()));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(record())}`);
	const body = path.join(dir, 'body.md');
	const run = (text) => { fs.writeFileSync(body, text); return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'body', body], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir } }); };
	const good = '- **Secrets:** no secrets or account information in the diff.';
	const bad = '- **Secrets:** a token was found in the diff.';
	const real = prBody(record());
	assert.ok(real.includes(good), 'the record body has no Secrets line');
	const lastBad = run(real.replace(good, () => `${good}\n${bad}`));
	assert.equal(lastBad.status, 1, lastBad.stdout + lastBad.stderr);
	assert.match(lastBad.stderr, /Secrets/);
	const lastGood = run(real.replace(good, () => `${bad}\n${good}`));
	assert.equal(lastGood.status, 0, lastGood.stdout + lastGood.stderr);
});

// why: catches a bad visible Secrets line passing because a good copy hides in an HTML comment after it
test('build-record body whose visible Secrets line is bad but a good copy sits in an HTML comment', () => {
	const dir = kitTemp.makeTemp('record-secrets-hidden-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(record()));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(record())}`);
	const body = path.join(dir, 'body.md');
	const run = (text) => { fs.writeFileSync(body, text); return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'body', body], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir } }); };
	const good = '- **Secrets:** no secrets or account information in the diff.';
	const bad = '- **Secrets:** a token was found in the diff.';
	const real = prBody(record());
	const hiddenGood = run(real.replace(good, () => `${bad}\n<!--\n${good}\n-->`));
	assert.equal(hiddenGood.status, 1, hiddenGood.stdout + hiddenGood.stderr);
	assert.match(hiddenGood.stderr, /Secrets/);
	const hiddenBad = run(real.replace(good, () => `${good}\n<!--\n${bad}\n-->`));
	assert.equal(hiddenBad.status, 0, `control: a bad line inside a comment was read: ${hiddenBad.stdout}${hiddenBad.stderr}`);
	const plain = run(real.replace(good, () => `${bad}\n${good}`));
	assert.equal(plain.status, 0, `control: the last visible line decides: ${plain.stdout}${plain.stderr}`);
	// A comment left open hides the good line from GitHub, so the visible bad line must still fail the body.
	const openBad = run(real.replace(good, () => `${good}\n<!--\n${bad}`));
	assert.equal(openBad.status, 0, `control: a bad line inside an open comment was read: ${openBad.stdout}${openBad.stderr}`);
	const openGood = run(real.replace(good, () => `${bad}\n<!--\n${good}`));
	assert.equal(openGood.status, 1, `open comment hid the visible bad line: ${openGood.stdout}${openGood.stderr}`);
	assert.match(openGood.stderr, /Secrets/);
});

// why: catches build-record notes fields with ANSI, C1 and bidi characters (U5 stripped)
test('build-record notes fields with ANSI, C1 and bidi characters', () => {
	const rec = record();
	rec.upgrading = 'Run \u001b[31minstall\u001b[0m user' + String.fromCharCode(0x202e) + ' first';
	rec.limits = 'alpha\u0085beta' + String.fromCharCode(0x61c, 0x2028, 0x2029) + 'gamma' + String.fromCharCode(0x2028) + 'delta' + String.fromCharCode(0x2029) + 'epsilon';
	rec.headline = 'Every test' + String.fromCharCode(0x200f) + ' names it.';
	const text = notes(rec);
	assert.doesNotMatch(text, new RegExp(`[${[[0x1b], [0x80, 0x9f], [0x61c], [0x200e, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069]].map(([a, b]) => String.fromCharCode(a) + (b ? `-${String.fromCharCode(b)}` : '')).join('')}]`), 'a control or bidi character reached the notes');
	for (const word of ['install', 'first', 'alpha', 'epsilon', 'Every test']) assert.ok(text.includes(word), `the notes lost the plain word ${word}`);
});

// why: catches build-record with a unit evidence path not changed in base..HEAD (U5 fault)
test('build-record with a unit evidence path not changed in base..HEAD', () => {
	const dir = kitTemp.makeTemp('record-evidence-');
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
	git('init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'scripts', 'a.mjs'), 'a1\n');
	fs.writeFileSync(path.join(dir, 'scripts', 'b.mjs'), 'b1\n');
	git('add', '.'); git('commit', '-qm', 'one');
	const base = git('rev-parse', 'HEAD').stdout.trim();
	fs.writeFileSync(path.join(dir, 'scripts', 'a.mjs'), 'a2\n');
	git('add', '.'); git('commit', '-qm', 'two');
	const head = git('rev-parse', 'HEAD').stdout.trim().slice(0, 7);
	const found = (evidence) => {
		const rec = record();
		rec.items[0].evidence = evidence;
		rec.sweep.fixes.forEach((f) => { f.commit = head; });
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(rec));
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}`);
		return checkRepo(dir, undefined, { closeout: false, base }).problems;
	};
	const lines = found('scripts/b.mjs').filter((l) => /base\.\.HEAD/.test(l));
	assert.equal(lines.length, 1, `no base..HEAD problem for an unchanged evidence path: ${found('scripts/b.mjs').join(' | ')}`);
	assert.match(lines[0], /T1/);
	assert.match(lines[0], /scripts\/b\.mjs/);
	for (const ok of ['scripts/a.mjs', 'commit abc1234', 'scripts/nowhere.mjs']) assert.doesNotMatch(found(ok).join('\n'), /base\.\.HEAD/, ok);
});

// why: catches build-record with sweep.findings unequal to accounted records (U5 fault)
test('build-record with sweep.findings unequal to accounted records', () => {
	const dir = kitTemp.makeTemp('record-counts-');
	const found = (findings) => {
		const rec = record();
		rec.sweep.findings = findings;
		rec.sweep.fixes[0].finding = 'S1F1';
		rec.sweep.fixes[1].finding = 'S1F2';
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(rec));
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.closeout.json'), JSON.stringify({ findings: [{ id: 'S1F1', severity: 'high' }, { id: 'S1F2', severity: 'low' }] }));
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}`);
		return checkRepo(dir, undefined, { closeout: false }).problems.join('\n');
	};
	assert.match(found({ critical: 0, high: 1, medium: 0, low: 0 }), /sweep\.findings declares 1[^\n]*closeout file lists 2/);
	assert.match(found({ critical: 0, high: 1, medium: 1, low: 1 }), /sweep\.findings declares 3[^\n]*closeout file lists 2/);
	assert.doesNotMatch(found({ critical: 0, high: 1, medium: 0, low: 1 }), /sweep\.findings declares/);
});

// Build 6 U4 (Intake #24): a record may carry four optional receipt fields { schema_version, requested_artifacts,
// artifacts, extensions }. build-record.mjs exports RECEIPT_ARTIFACTS, RECEIPT_EXTENSIONS and receiptSocketProblems(rec)
// (a list of faults), which problems(rec) calls. The renderers write the same text with or without the fields.
// why: catches a receipt socket that lets a secret, a host path or an unknown artifact into a record
// planted: {"file":"scripts/build-record.mjs","was":"need(!nonAscii, ","to":"need(true, "}
test('U4 K125 Intake #24 build-record validates additive USB-C socket preserving base check and body -> U4-S4', async () => {
	const mod = await import('../scripts/build-record.mjs');
	assert.equal(typeof mod.receiptSocketProblems, 'function', 'build-record.mjs exports receiptSocketProblems');
	assert.deepEqual([...mod.RECEIPT_ARTIFACTS].sort(), ['approval_refs', 'blueprint_pins', 'diff_summary', 'ledger_anchor', 'release_summary', 'repro_trace', 'sbom_digest', 'test_proof']);
	assert.deepEqual([...mod.RECEIPT_EXTENSIONS].sort(), ['antibody', 'blueprint', 'governor', 'immune', 'ledger', 'notary', 'roadmap', 'role_relay']);
	const socket = () => ({
		...record(), schema_version: '2.0', requested_artifacts: ['test_proof', 'diff_summary'],
		artifacts: { test_proof: { passed: 12, failed: 0 } }, extensions: { ledger: { evRef: 'EVT-0001' } },
	});
	assert.deepEqual(mod.receiptSocketProblems(record()), []);
	assert.deepEqual(mod.receiptSocketProblems(socket()), []);
	assert.deepEqual(problems(socket()), []);
	for (const name of fs.readdirSync(path.resolve('docs/builds')).filter((n) => /^\d+\.\d+\.\d+\.json$/.test(n))) {
		assert.deepEqual(mod.receiptSocketProblems(JSON.parse(fs.readFileSync(path.resolve('docs/builds', name), 'utf8'))), [], name);
	}
	assert.equal(prBody(socket()), prBody(record()));
	assert.equal(changelog(socket()), changelog(record()));
	assert.equal(notes(socket()), notes(record()));

	const proof = (value) => (r) => { r.artifacts.test_proof = value; };
	let deep = 1;
	for (let i = 0; i < 8; i++) deep = { a: deep };
	const secret = ['ghp_', 'a'.repeat(36)].join('');
	const winPath = ['C:', ['Us', 'ers'].join(''), 'someone', 'proof.txt'].join('\\');
	const posixPath = ['', 'home', 'someone', 'proof.txt'].join('/');
	const wide = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`space${i}`, {}]));
	const five = ['test_proof', 'diff_summary', 'repro_trace', 'sbom_digest', 'release_summary'];
	const bad = {
		'a 1.x version': (r) => { r.schema_version = '1.0'; },
		'a 3.x version': (r) => { r.schema_version = '3.0'; },
		'a traversal request': (r) => { r.requested_artifacts.push('../x'); },
		'an unknown request': (r) => { r.requested_artifacts.push('shell_run'); },
		'a repeated request': (r) => { r.requested_artifacts.push('test_proof'); },
		'an orphan artifact': (r) => { r.artifacts.sbom_digest = { n: 1 }; },
		'artifacts that are a list': (r) => { r.artifacts = [1]; },
		'a secret': proof({ note: secret }),
		'a Windows home path': proof({ note: winPath }),
		'a posix home path': proof({ note: posixPath }),
		'a NUL character': proof({ note: 'a\u0000b' }),
		'an escape character': proof({ note: 'a\u001bb' }),
		'a __proto__ key': proof(JSON.parse('{"__proto__":{"x":1}}')),
		'a constructor key': proof({ constructor: 1 }),
		'a prototype key': proof({ prototype: 1 }),
		'a vendor string': proof({ note: 'anthropic' }),
		'nesting past four levels': proof(deep),
		'a list over 32 entries': proof({ list: Array(33).fill(1) }),
		'one artifact over 2048 bytes': proof({ note: 'x'.repeat(2100) }),
		'artifacts over 8192 bytes': (r) => { r.requested_artifacts = five; r.artifacts = Object.fromEntries(five.map((k) => [k, { note: 'x'.repeat(1900) }])); },
		'extensions over 4096 bytes': (r) => { r.extensions = { ledger: { note: 'x'.repeat(4200) } }; },
		'nine extension namespaces': (r) => { r.extensions = wide; },
		'a bad namespace name': (r) => { r.extensions = { 'Bad-Name': {} }; },
	};
	for (const [what, edit] of Object.entries(bad)) {
		const rec = socket();
		edit(rec);
		const faults = mod.receiptSocketProblems(rec);
		assert.ok(faults.length > 0, `the socket accepted ${what}`);
		assert.ok(problems(rec).includes(faults[0]), `problems() does not report ${what}`);
	}
	const odd = socket();
	odd.artifacts.test_proof = { note: String.fromCharCode(0xe9) };
	assert.match(problems(odd).join('\n'), /non-ASCII character/);
});

// Build 6 U4 (Intake #46 and #50): executingNamesOf reads a test file as whyRule.codeLines does, and a test whose
// options say skip: false (with or without the space) runs. A record that sets
// valueCard: true gets the value card: a "Proof:" line of at most 110 characters in the PR body, and in the notes one
// "- <where>: <before> -> <after>" line per item with a where, above Upgrading. visuals.itemIds names record items.
// A record with neither field renders as before.
// why: catches a test name read out of a template, and a value card that drops the review or secrets lines
// planted: {"file":"scripts/build-record.mjs","was":"const code = whyRule.codeLines(raw);","to":"const code = raw;"}
test('U4 Intake #46/#50 build-record executingNamesOf matches whyRule.codeLines and emits opt-in Stage 1 Value Card -> U4-S4', async () => {
	const { executingNamesOf } = await import('../scripts/build-record.mjs');
	const names = (...text) => executingNamesOf(text.join('\n'));
	const tick = String.fromCharCode(96);
	assert.deepEqual(names('for (const n of [1, 2]) {', `\ttest(${tick}looped \${n}${tick}, () => {});`, '}', "test('after the loop', () => {});"), ['after the loop']);
	assert.deepEqual(names("describe('x', () => {", "\ttest('nested', () => {});", '});', "test('margin', () => {});"), ['margin']);
	assert.deepEqual(names("const g = 'src/**" + "/*.mjs';", "const h = 'tests/*';", "test('after a glob', () => {});", '// *' + '/'), ['after a glob']);
	assert.deepEqual(names("test('skipped', { skip: true }, () => {});", "test('later', { todo: 'soon' }, () => {});", "test('runs', { skip: false }, () => {});"), ['runs']);
	assert.deepEqual(names("test('before the sweep', () => {});", `const sample = ${tick}`, "test('inside a template', () => {});", `${tick};`, '/*', "test('inside a comment', () => {});", '*' + '/', "test('added after the sweep', () => {});"), ['before the sweep', 'added after the sweep']);

	// The post-sweep half: an item may not name a test the sweep commit did not have.
	const repo = kitTemp.makeTemp('record-parity-');
	const git = (...a) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: repo, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const put = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
		fs.writeFileSync(path.join(repo, rel), text);
	};
	git('init', '-q', '-b', 'main');
	put('scripts/build-record.mjs', 'process.exitCode = 0;\n');
	put('project/p.txt', 'p\n');
	put('user/u.txt', 'u\n');
	put('tests/x.test.mjs', "test('before the sweep', () => {});\n");
	git('add', '.');
	git('commit', '-qm', 'base');
	git('update-ref', 'refs/remotes/origin/main', 'HEAD');
	const sweep = git('rev-parse', 'HEAD');
	put('tests/x.test.mjs', "test('before the sweep', () => {});\ntest('added after the sweep', () => {});\n");
	put('VERSION', '1.2.0\n');
	put('docs/builds/1.2.0.json', JSON.stringify({ items: [{ id: 'T1', tests: ['tests/x.test.mjs::added after the sweep'] }], sweep: { commit: sweep } }));
	git('add', '.');
	git('commit', '-qm', 'later');
	const parity = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), '--parity'], { encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: repo } });
	assert.equal(parity.status, 1, parity.stdout + parity.stderr);
	assert.match(parity.stderr, /added after the sweep: a test added after the sweep/); // pin: 1 (parity diagnostic)

	const chart = `![Chart: Rules file 27,609 B to 23,834 B; tokens 9,800 to 8,500](https://github.com/o/r/raw/${'a'.repeat(40)}/docs/visuals/feat/x/chart.png)`;
	const visual = ['Rules file loads 1,300 fewer tokens at each session start.', '', chart, '', '<details>', '<summary>Numbers behind the chart</summary>', '',
		`${tick.repeat(3)}text`, 'Rules file, bytes (| = limit 25,000)', `before  ${'#'.repeat(36)}|###  27,609`, `after   ${'#'.repeat(35)} |     23,834`, tick.repeat(3), '',
		'| Metric | Before | After | Change | Limit | Source |', '|---|---|---|---|---|---|',
		'| Rules file | 27,609 B | 23,834 B | -3,775 B (-13.7%) | 25,000 B | measured: bytes at 83ab095 and 1a2b3c4 |',
		'| Rules file: tokens read at each session start | 9,800 | 8,500 | -1,300 (-13.3%) | none | measured: session context report |',
		'', '**Why each number moved**', '', '- **Rules file:** module text moved to the skills that use it.', '- **Rules file: tokens read at each session start:** follows from the size.', '', '</details>'].join('\n');
	const card = { ...record(), limits: 'One known limit.', valueCard: true, visuals: { fold: false, itemIds: ['T1'], body: visual } };
	assert.deepEqual(problems(card), []);
	const body = prBody(card);
	assert.match(body, /^Proof: \S/m, 'a value card record writes no Proof line');
	for (const line of body.split('\n').filter((l) => l.startsWith('Proof:'))) assert.ok(line.length <= 110, line);
	const shown = body.replace(/<details>[\s\S]*?<\/details>/g, '');
	const bullets = shown.split('### Verification')[1].split('\n### ')[0].split('\n').filter((l) => l.startsWith('- ')).length;
	assert.ok(bullets >= 1 && bullets <= 4, `${bullets} Verification bullets on screen`);
	assert.ok(shown.includes('Every test names what it guards.'), 'the outcome is folded away');
	assert.ok(shown.includes(chart), 'the lead chart is folded away');
	assert.ok(body.includes('review of `abc1234`'), 'the review span is gone');
	assert.ok(body.includes('- **Secrets:** no secrets or account information in the diff.'), 'the secrets line is gone'); // pin: 1 (pr-body-audit reads this line)
	const dir = kitTemp.makeTemp('record-card-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '1.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(card));
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(card)}`);
	const file = path.join(dir, 'body.md');
	fs.writeFileSync(file, body);
	const audit = spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), file, card.title, '31'], { encoding: 'utf8', cwd: dir });
	assert.equal(audit.status, 0, audit.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('\n'));
	const held = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'body', file], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir } });
	assert.equal(held.status, 0, held.stdout + held.stderr);

	const text = notes(card);
	const value = '- tests: no reason -> a why line';
	assert.ok(text.split('\n').includes(value), text);
	assert.ok(text.indexOf(value) < text.indexOf('## Upgrading'), 'the value line sits below Upgrading');
	assert.ok(text.includes('A test check.'), 'an item without a where was dropped from the notes');
	assert.doesNotMatch(prBody(record()), /^Proof: /m);
	assert.ok(!notes(record()).includes(value), 'a record without the card changed its notes');
	assert.match(problems({ ...card, visuals: { ...card.visuals, itemIds: ['NOPE'] } }).join('\n'), /itemIds[^\n]*NOPE/);
});

// Build 6 U4 (K392, Intake #17): when docs/ledger/asks.jsonl exists, closeout.mjs checkResult holds each correction or
// ruling row to a root cause; and a CI fix commit on a merged side branch pairs with the cifix line current at its merge.
// why: catches a correction closed with no root cause, and a side branch CI fix that pairs with no line
// planted: {"file":"user/kit-tools/closeout.mjs","was":"if (!fs.existsSync(path.join(root, 'VERSION'))) return { problems: [] };","to":"if (!fs.existsSync(path.join(root, 'VERSION'))) return { problems: ['planted'] };"}
test('U4 K392 Intake #17 closeout.mjs checks asks.jsonl rootCause and expands first-parent --reverse side-branches -> U4-S5', async () => {
	const { checkResult } = await import('../user/kit-tools/closeout.mjs');
	const { createHash } = await import('node:crypto');
	const git = (root, args, date) => {
		const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', env });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const put = (root, rel, text) => {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), text);
	};
	const commit = (root, message, day) => {
		git(root, ['add', '-A']);
		git(root, ['commit', '-q', '-m', message], `2026-11-0${day}T12:00:00Z`);
	};
	assert.deepEqual(checkResult(kitTemp.makeTemp('close-noversion-')).problems, []);

	const root = kitTemp.makeTemp('close-asks-');
	git(root, ['init', '-q', '-b', 'main']);
	put(root, 'VERSION', '1.2.0\n');
	put(root, 'docs/builds/1.2.0.json', JSON.stringify({ version: '1.2.0' }));
	commit(root, 'base', 1);
	assert.deepEqual(checkResult(root).problems, [], 'a repo with no asks ledger owes nothing');
	const ask = (extra = {}) => ({ id: 'A-1', build: 'B6', ts: '2026-12-08T00:00:00Z', evRef: 'EVT-0001', kind: 'correction', askSha256: 'a'.repeat(64), rootCause: 'the brief named no base commit for the run', guardTarget: 'user/kit-hooks/agent-model.cjs', waitMs: 1, retaps: 0, count: 1, ...extra });
	const asks = (text) => {
		put(root, 'docs/ledger/asks.jsonl', text);
		return checkResult(root).problems;
	};
	assert.deepEqual(asks(`${JSON.stringify(ask())}\n`), []);
	const echo = 'please always name the base commit in the brief';
	const bad = {
		'a short root cause': ask({ rootCause: 'typo' }),
		'the ask repeated as its cause': ask({ rootCause: echo, askSha256: createHash('sha256').update(echo).digest('hex') }),
		'a bad ask hash': ask({ askSha256: 'abc' }),
		'a correction with no guard target': ask({ guardTarget: '' }),
		'a ruling with no guard target': ask({ kind: 'ruling', guardTarget: '' }),
	};
	for (const [what, rowText] of Object.entries(bad)) assert.match(asks(`${JSON.stringify(rowText)}\n`).join('\n'), /asks\.jsonl/, `closeout accepted ${what}`);
	assert.match(asks('{not json\n').join('\n'), /asks\.jsonl/, 'closeout accepted a corrupt asks ledger');

	// A side branch cut at the closeout commit, its fix dated before the diagnosis, merged after it.
	const merged = (sideFile) => {
		const repo = kitTemp.makeTemp('close-side-');
		git(repo, ['init', '-q', '-b', 'main']);
		put(repo, 'VERSION', '1.2.0\n');
		put(repo, 'scripts/parser.mjs', '// parser\n');
		put(repo, 'scripts/other.mjs', '// other\n');
		commit(repo, 'base', 1);
		const head = git(repo, ['rev-parse', 'HEAD']);
		put(repo, 'docs/builds/1.2.0.closeout.json', JSON.stringify({ version: '1.2.0', head, findings: [], tickets: [] }));
		commit(repo, 'closeout', 2);
		git(repo, ['switch', '-q', '-c', 'side']);
		put(repo, sideFile, '// fixed on the side\n');
		commit(repo, 'fix(ci): repair an edge on the side branch', 3);
		const side = git(repo, ['rev-parse', 'HEAD']);
		git(repo, ['switch', '-q', 'main']);
		put(repo, 'docs/builds/1.2.0.cifix.jsonl', `${JSON.stringify({ key: 'test:parser', cause: 'code', fix: 'repair the parser edge the runner reported', files: ['scripts/parser.mjs'], attempt: 1 })}\n`);
		commit(repo, 'chore: record the diagnosis', 4);
		git(repo, ['merge', '-q', '--no-ff', '-m', 'merge side', 'side'], '2026-11-05T12:00:00Z');
		put(repo, 'docs/builds/1.2.0.json', JSON.stringify({ version: '1.2.0', sweep: { commit: head, findings: { critical: 0, high: 0, medium: 0, low: 0 }, fixes: [] } }));
		return { problems: checkResult(repo).problems.join('\n'), side };
	};
	const saved = process.env.PR_BASE;
	delete process.env.PR_BASE;
	try {
		assert.equal(merged('scripts/parser.mjs').problems, '', 'a side fix inside the diagnosed file is clean');
		const stray = merged('scripts/other.mjs');
		assert.ok(stray.problems.includes(`commit ${stray.side.slice(0, 12)} changes scripts/other.mjs`), `the side branch fix was never paired: ${stray.problems || 'no problem reported'}`);
	} finally {
		if (saved !== undefined) process.env.PR_BASE = saved;
	}
});

// why: catches an over-long valueCard Proof line, extra verification bullets, or non-Users drive/tmp host paths slipping past problems()
test('U4 R1-F4 R1-F5 build-record enforces valueCard Proof <=110 chars Verification 1-4 bullets and D:/ /tmp/ host paths', async () => {
	const mod = await import('../scripts/build-record.mjs');
	const badType = { ...record(), valueCard: 'yes' };
	assert.match(problems(badType).join('\n'), /valueCard/i);

	const longProof = { ...record(), valueCard: true };
	longProof.sweep = { ...longProof.sweep, tier: `Feature ${'x'.repeat(80)}` };
	assert.match(problems(longProof).join('\n'), /valueCard Proof line is over 110/);

	const tooManyBullets = { ...record(), valueCard: true, verification: ['one\n- two\n- three\n- four'] };
	assert.match(problems(tooManyBullets).join('\n'), /valueCard verification/i);

	const makeSocket = () => ({
		...record(), schema_version: '2.0', requested_artifacts: ['test_proof'],
		artifacts: { test_proof: { note: 'ok' } }, extensions: { ledger: { note: 'ok' } },
	});
	for (const hostVal of ['D:/work/proof.txt', 'E:\\repo\\out.log', '/tmp/leak.json', '/var/folders/x/y']) {
		const rec = makeSocket();
		rec.artifacts.test_proof = { note: hostVal };
		assert.match(mod.receiptSocketProblems(rec).join('\n'), /host path/i, `accepted host path ${hostVal}`);
	}
	for (const safeVal of ['https://github.com/o/r', 'docs/builds/2.0.0.json', 'tests/a.test.mjs::case']) {
		const rec = makeSocket();
		rec.artifacts.test_proof = { note: safeVal };
		assert.deepEqual(mod.receiptSocketProblems(rec), [], `rejected safe value ${safeVal}`);
	}
	const depth4 = { a: { b: { c: { d: 1 } } } };
	const depth5 = { a: { b: { c: { d: { e: 1 } } } } };
	const okDepth = makeSocket();
	okDepth.artifacts.test_proof = depth4;
	okDepth.extensions.ledger = depth4;
	assert.deepEqual(mod.receiptSocketProblems(okDepth), []);
	for (const where of ['artifacts', 'extensions']) {
		const badDepth = makeSocket();
		if (where === 'artifacts') badDepth.artifacts.test_proof = depth5;
		else badDepth.extensions.ledger = depth5;
		assert.match(mod.receiptSocketProblems(badDepth).join('\n'), /nests past 4 levels/, `accepted depth 5 in ${where}`);
	}
});

// why: catches R6-F7 receiptSocketProblems missing Windows UNC host paths and throwing TypeError on undefined artifact values
// planted: {"file":"scripts/build-record.mjs","was":"const bytes = (v) => { const s = JSON.stringify(v); return s === undefined ? 0 : Buffer.byteLength(s); };","to":"const bytes = (v) => Buffer.byteLength(JSON.stringify(v));"}
test('R6-F7 receiptSocketProblems blocks Windows UNC host paths and does not throw on undefined artifact values', async () => {
	const mod = await import('../scripts/build-record.mjs');
	assert.equal(typeof mod.receiptSocketProblems, 'function', 'receiptSocketProblems missing');
	const unc = { ...record(), schema_version: '2.0', requested_artifacts: ['test_proof'], artifacts: { test_proof: { note: '\\\\server\\share\\leak.txt' } } };
	assert.match(mod.receiptSocketProblems(unc).join('\n'), /host path/i, 'accepted Windows UNC path');
	const undef = { ...record(), schema_version: '2.0', requested_artifacts: ['test_proof'], artifacts: { test_proof: undefined } };
	let probs;
	let err;
	try { probs = mod.receiptSocketProblems(undef); } catch (e) { err = e; }
	assert.equal(err, undefined, `receiptSocketProblems threw on undefined artifact value: ${err?.message}`);
	assert.ok(Array.isArray(probs));
});

// why: guards rule:post-merge-check (NG #64 and BASE_COMPAT: a 1.58.0 record folds three sections by default, foldDetails false and every earlier record
// keep the flat body, changelog() never moves, and CI's body check still reads the fix span and Secrets line inside a fold)
test('U1 Intake #50 choice C: a 1.58.0 record folds by default, foldDetails false and earlier records stay flat, the changelog never moves', () => {
	const CARD = () => ({ ...record(), version: '1.58.0', valueCard: true, limits: 'One known limit.', items: record().items.map((it) => ({ ...it, reach: 'projects' })) });
	const cardDir = (rec) => {
		const dir = kitTemp.makeTemp('record-158-');
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), `${rec.version}\n`);
		fs.writeFileSync(path.join(dir, 'docs', 'builds', `${rec.version}.json`), JSON.stringify(rec));
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}`);
		return dir;
	};
	const bodyAudit = (dir, rec, text) => {
		fs.writeFileSync(path.join(dir, 'body.md'), text);
		return spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), path.join(dir, 'body.md'), rec.title, '31'], { encoding: 'utf8', cwd: dir });
	};
	const bodyCheck = (dir, text) => {
		fs.writeFileSync(path.join(dir, 'body.md'), text);
		return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'body', path.join(dir, 'body.md')], { encoding: 'utf8', cwd: dir, env: { ...process.env, KIT_RECORD_ROOT: dir } });
	};
	const failed = (r) => r.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('\n');
	const rec = CARD();
	assert.deepEqual(problems(rec), []);
	const body = prBody(rec);
	for (const name of ['Design decisions', 'Verification', 'Review']) assert.ok(body.includes(`<details>\n<summary>${name}</summary>\n\n`), `${name} is not folded`);
	assert.doesNotMatch(body, /^### (Design decisions|Verification|Review)$/m);
	const shown = body.replace(/<details>[\s\S]*?<\/details>/g, '');
	assert.match(shown, /^Proof: \S/m, 'the Proof line is on screen');
	assert.ok(shown.includes('Every test names what it guards.') && shown.includes('| tests | no reason | a why line |'), 'the outcome and Summary are on screen');
	assert.ok(!shown.includes('Every test passed in CI.') && !shown.includes('review of `abc1234`'), 'the long sections are folded away');
	// pin: 3
	assert.ok(body.includes('- **Secrets:** no secrets or account information in the diff.') && body.includes('Version alignment: YES.'), 'the fold keeps the Secrets line and the alignment line');
	// Default: a 1.58.0 record that says nothing about the card is the card; valueCard false opts out of it.
	assert.equal(prBody({ ...rec, valueCard: undefined }), body);
	const off = prBody({ ...rec, valueCard: false });
	assert.doesNotMatch(off, /<details>|^Proof: /m);
	// foldDetails false is the flat body, Proof line kept; an earlier version never folds, with or without the flag.
	const flat = prBody({ ...rec, foldDetails: false });
	assert.doesNotMatch(flat, /<details>/);
	assert.match(flat, /^Proof: \S/m);
	for (const name of ['Design decisions', 'Verification', 'Review']) assert.match(flat, new RegExp(`^### ${name}$`, 'm'));
	const old = { ...rec, version: '1.57.0' };
	assert.equal(prBody(old), prBody({ ...old, foldDetails: false }), 'a 1.57.0 record is flat whatever the flag says');
	assert.doesNotMatch(prBody(record()), /<details>/);
	assert.equal(changelog({ ...rec, foldDetails: false }), changelog(rec), 'changelog() does not read the fold flag');
	assert.equal(changelog({ ...rec, valueCard: undefined }), changelog(rec));
	// The flag is a boolean, and the card shows at most 3 Before and After rows (an earlier card is not held to it).
	assert.match(problems({ ...rec, foldDetails: 'no' }).join('\n'), /foldDetails is not true or false/);
	const wide = { ...rec, items: ['a', 'b', 'c', 'd'].map((x) => ({ id: x, kind: 'changed', reach: 'projects', text: `Change ${x}.`, evidence: 'tests/x.test.mjs', where: `place ${x}`, before: 'old', after: 'new' })) };
	assert.match(problems(wide).join('\n'), /valueCard shows 4 Before and After rows, over 3/);
	assert.deepEqual(problems({ ...wide, version: '1.57.0' }), [], 'a 1.57.0 card keeps its four rows');
	assert.deepEqual(problems({ ...wide, valueCard: false }), []);
	// CI: the folded body and the flat body both pass the body audit, and the record's own body check reads inside the fold.
	const dir = cardDir(rec);
	for (const [what, text] of [['folded', body], ['flat', flat]]) {
		assert.equal(bodyAudit(dir, rec, text).status, 0, `${what}: ${failed(bodyAudit(dir, rec, text))}`);
		assert.equal(bodyCheck(dir, text).status, 0, `${what}: ${bodyCheck(dir, text).stderr}`);
	}
	assert.equal(bodyCheck(dir, body.replace('one high, fixed here', 'one high, edited by hand')).status, 1, 'a fix line edited inside the fold is named');
	assert.match(bodyCheck(dir, body.replace('- **Secrets:** no secrets or account information in the diff.', '- **Secrets:** none.')).stderr, /Secrets line differs/);
	assert.match(failed(bodyAudit(dir, rec, body.replace('- **Secrets:** no secrets or account information in the diff.\n', ''))), /Review names secrets and the project lines/);
	const text = notes(rec);
	assert.ok(text.split('\n').includes('- tests: no reason -> a why line'), 'the notes reuse the card lines word for word');
	assert.ok(text.includes(rec.headline) && changelog(rec).includes(rec.headline), 'the headline is one source for body, notes and changelog');
});

// why: guards rule:post-merge-check (Intake #50 choice B: rollback and humanCheck are optional booleans; a record that marks none renders as before,
// and the Ops ledger never adds a Verification bullet)
test('U1 Intake #50 choice B: rollback and humanCheck marks write the Ops ledger on the PR and the Operations check in the notes', () => {
	const CARD = () => ({ ...record(), version: '1.58.0', valueCard: true, limits: 'One known limit.', items: record().items.map((it) => ({ ...it, reach: 'projects' })) });
	const cardDir = (rec) => {
		const dir = kitTemp.makeTemp('record-158-');
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), `${rec.version}\n`);
		fs.writeFileSync(path.join(dir, 'docs', 'builds', `${rec.version}.json`), JSON.stringify(rec));
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}`);
		return dir;
	};
	const bodyAudit = (dir, rec, text) => {
		fs.writeFileSync(path.join(dir, 'body.md'), text);
		return spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), path.join(dir, 'body.md'), rec.title, '31'], { encoding: 'utf8', cwd: dir });
	};
	const failed = (r) => r.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('\n');
	const marks = (rollback, humanCheck) => ({ ...CARD(), items: CARD().items.map((it, i) => ({ ...it, rollback: rollback(i), humanCheck: humanCheck(i) })) });
	const rec = marks((i) => i < 2, (i) => i === 0);
	assert.deepEqual(problems(rec), []);
	const body = prBody(rec);
	// pin: 3
	assert.ok(body.includes('| Ops ledger | Items |\n|---|---|\n| Rollback path | 2 of 3 items: T1, S1 |\n| Human check | 1 of 3 items: T1 |'), body);
	const fold = body.split('<summary>Verification</summary>')[1].split('<summary>Review</summary>')[0];
	assert.ok(fold.includes('| Rollback path |'), 'the ledger sits in the Verification fold');
	const flat = prBody({ ...rec, foldDetails: false });
	assert.ok(flat.split('### Verification')[1].split('### Review')[0].includes('| Human check | 1 of 3 items: T1 |'));
	const text = notes(rec);
	// pin: 3
	assert.ok(text.includes('## Operations check\n\n- Rollback path: 2 of 3 items: T1, S1.\n- Human check: 1 of 3 items: T1.\n\n## Upgrading'), text);
	assert.ok(prBody(marks(() => false, () => false)).includes('| Rollback path | 0 of 3 items |'), 'a mark set to false is counted and names no item');
	// A record with no mark writes nothing new, and a mark that is not a boolean is refused by name.
	assert.doesNotMatch(prBody(CARD()) + notes(CARD()), /Ops ledger|Operations check/);
	assert.match(problems({ ...CARD(), items: [{ ...CARD().items[0], rollback: 'yes' }, ...CARD().items.slice(1)] }).join('\n'), /item 1 \(T1\) rollback is not true or false/);
	assert.match(problems({ ...CARD(), items: [{ ...CARD().items[0], humanCheck: 1 }, ...CARD().items.slice(1)] }).join('\n'), /item 1 \(T1\) humanCheck is not true or false/);
	const dir = cardDir(rec);
	for (const text of [body, flat]) assert.equal(bodyAudit(dir, rec, text).status, 0, failed(bodyAudit(dir, rec, text)));
	const file = path.join(kitTemp.makeTemp('record-158-notes-'), 'notes.md');
	fs.writeFileSync(file, notes(rec));
	const release = spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), file, '1.58.0'], { encoding: 'utf8', cwd: path.dirname(file) });
	assert.equal(release.status, 0, release.stdout);
});

// why: guards rule:post-merge-check (EVT-0238 and Intake #50: a gallery is a fold of pinned screenshots, each bound by its alt text to an item named
// in visuals.itemIds; a single picture is the lead on screen under Summary; CI holds the body's copy to the record)
test('U1 Intake #50 choice B: rec.visuals.itemIds binds a folded multi-image gallery to items, and a lead screenshot sits under Summary', () => {
	const CARD = () => ({ ...record(), version: '1.58.0', valueCard: true, limits: 'One known limit.', items: record().items.map((it) => ({ ...it, reach: 'projects' })) });
	const cardDir = (rec) => {
		const dir = kitTemp.makeTemp('record-158-');
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), `${rec.version}\n`);
		fs.writeFileSync(path.join(dir, 'docs', 'builds', `${rec.version}.json`), JSON.stringify(rec));
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}`);
		return dir;
	};
	const bodyAudit = (dir, rec, text) => {
		fs.writeFileSync(path.join(dir, 'body.md'), text);
		return spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), path.join(dir, 'body.md'), rec.title, '31'], { encoding: 'utf8', cwd: dir });
	};
	const bodyCheck = (dir, text) => {
		fs.writeFileSync(path.join(dir, 'body.md'), text);
		return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'body', path.join(dir, 'body.md')], { encoding: 'utf8', cwd: dir, env: { ...process.env, KIT_RECORD_ROOT: dir } });
	};
	const failed = (r) => r.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('\n');
	const SHA = 'a'.repeat(40);
	const shot = (alt, file) => `![Screenshot: ${alt}](https://github.com/o/r/raw/${SHA}/docs/visuals/feat/x/${file})`;
	const gallery = (over = {}) => ({ ...CARD(), visuals: { fold: true, summary: 'Visuals: the setup flow in two screens', itemIds: ['T1', 'T2'],
		body: ['The setup flow now shows what changed on each step.', '', shot('T1: step one lists the new line', 'one.png'), '', shot('T2: step two confirms it', 'two.png')].join('\n'), ...over } });
	const rec = gallery();
	assert.deepEqual(problems(rec), []);
	const body = prBody(rec);
	const at = (s) => body.indexOf(s);
	assert.ok(at('| tests | no reason | a why line |') < at('<summary>Visuals: the setup flow in two screens</summary>') && at('<summary>Visuals:') < at('<summary>Design decisions</summary>'), 'the gallery fold sits between Summary and the other folds');
	const dir = cardDir(rec);
	assert.equal(bodyAudit(dir, rec, body).status, 0, failed(bodyAudit(dir, rec, body)));
	assert.equal(bodyCheck(dir, body).status, 0, bodyCheck(dir, body).stderr);
	assert.equal(bodyCheck(dir, body.replace('step two confirms it', 'step two confirms the change')).status, 1, 'a hand edit of an image line is named');
	assert.match(bodyCheck(dir, body.replace('step two confirms it', 'step two confirms the change')).stderr, /Visuals section differs/);
	// The notes carry the same gallery under ## Visuals, and the release audit passes it.
	const text = notes(rec);
	// pin: 3
	assert.ok(text.includes('## Visuals\n\nThe setup flow now shows what changed on each step.\n\n![Screenshot: T1:'), text);
	const file = path.join(kitTemp.makeTemp('record-158-gallery-'), 'notes.md');
	fs.writeFileSync(file, text);
	const release = spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), file, '1.58.0'], { encoding: 'utf8', cwd: path.dirname(file) });
	assert.equal(release.status, 0, release.stdout);
	// Faults: an id no item has (named once), a picture bound to an id itemIds omits, an unfolded gallery, an unpinned image.
	const ghost = problems(gallery({ itemIds: ['T1', 'GHOST'] })).filter((p) => /itemIds names GHOST/.test(p));
	assert.equal(ghost.length, 1, ghost.join('\n'));
	assert.match(problems(gallery({ itemIds: ['T1'] })).join('\n'), /visuals\.itemIds names \(T1\)/);
	assert.match(problems(gallery({ fold: false })).join('\n'), /2 screenshots are a gallery, folded/);
	assert.match(problems(gallery({ body: gallery().visuals.body.replace(SHA, 'main') })).join('\n'), /a link or image other than/);
	assert.match(problems(gallery({ body: gallery().visuals.body.replace('T1: step one', 'step one') })).join('\n'), /alt text starts with the id/);
	// One picture is the lead on screen: a ### Visuals section under Summary, ahead of the folds, and the body still passes.
	const lead = { ...CARD(), visuals: { fold: false, itemIds: ['T1'], body: `The setup screen now shows the new line.\n\n${shot('T1: the setup screen', 'one.png')}` } };
	assert.deepEqual(problems(lead), []);
	const flatLead = prBody(lead);
	assert.ok(flatLead.indexOf('| tests | no reason | a why line |') < flatLead.indexOf('### Visuals\n\nThe setup screen') && flatLead.indexOf('### Visuals') < flatLead.indexOf('<summary>Design decisions</summary>'), flatLead);
	const leadDir = cardDir(lead);
	assert.equal(bodyAudit(leadDir, lead, flatLead).status, 0, failed(bodyAudit(leadDir, lead, flatLead)));
	assert.equal(bodyCheck(leadDir, flatLead).status, 0, bodyCheck(leadDir, flatLead).stderr);
	assert.equal(bodyCheck(leadDir, flatLead.replace('the setup screen', 'a different screen')).status, 1);
	// foldDetails false keeps the legacy place for the section: after Review.
	const legacy = prBody({ ...lead, foldDetails: false });
	assert.ok(legacy.indexOf('Version alignment: YES.') < legacy.indexOf('### Visuals'), 'flat bodies keep Visuals after Review');
});

// why: guards rule:post-merge-check (EVT-0335 title-first builds, Brand Rule 4r explicit brand, PR Body v4 dual audience and
// Release Notes v2: a reader gets a plain title, a two-sentence brief, barless metric lines and a hard human/agent boundary,
// and the brand is never guessed from a PR title)
// Shapes pinned here that the spec leaves open:
//   buildSlug(title) and resolveBrand(rec, { root, repo }) are exports of scripts/build-record.mjs
//   card: { brief, areas: [{ title, what, why, before, after }], metrics: [{ name, before, after, unit, basis, source }], visuals: [{ alt, src, look }] }
//   release: { brand, headline, visualCaption, items: [string], safety }
//   metric lines carry no ASCII bars; the PR H1 of a dual body is "## <buildTitle> (v<version>)"
test('U6: PR Body v4, Release Notes v2, EVT-0335 title-first & explicit brand', async (t) => {
	assert.doesNotMatch(fs.readFileSync(path.resolve('user/kit-tools/audits/pr-body-audit.mjs'), 'utf8'), /every retest: commit of the PR is named in the body/, 'v2.6.5 U6 moved K367 retest visibility to CI step summary');
	assert.equal(JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8')).cardFormat, 'dual', 'kit.config.json uses cardFormat "dual" for PR Body v4');
	assert.match(fs.readFileSync(path.resolve('scripts/build-record.mjs'), 'utf8'), /export function buildTitleFaults/);
	const br = await import('../scripts/build-record.mjs');
	assert.equal(br.barOf, undefined, 'barOf removed in EVT-0452');
	const SHA = 'b'.repeat(40);
	const chartUrl = `https://github.com/o/r/raw/${SHA}/docs/visuals/feat/quota/stalls.png`;
	const BAR = /\[[#.]{10}\]/g;
	const words = (s) => s.split(/\s+/).filter(Boolean).length;
	const V4 = (over = {}) => ({
		...record(), version: '2.1.0', date: '2026-12-13', level: 'minor', area: 'Quota', title: 'feat: add quota freedom',
		buildTitle: 'Quota Freedom', brand: 'Bedrock', valueCard: true, limits: 'One known limit.',
		items: record().items.map((it) => ({ ...it, reach: 'projects' })),
		card: {
			brief: 'Long builds keep moving when one provider runs out of quota. Spend stays inside a hard budget the owner sets.',
			areas: [
				{ title: 'Provider handoff', what: 'A quota stop hands the step to another family.', why: 'One empty account no longer stalls a whole build.', before: 'the build stopped', after: 'the next family runs it' },
				{ title: 'Spend ledger', what: 'Each child run books its spend.', why: 'A runaway loop cannot spend past the budget.', before: 'no ledger', after: 'a booked ledger' },
			],
			metrics: [
				{ name: 'Stalled builds per week', before: 4, after: 1, unit: 'builds', basis: 'measured', source: 'ledger rows at abc1234' },
				{ name: 'Read time', before: 47, after: 90, unit: 's', basis: 'modeled', source: 'reading model' },
				{ name: 'Spawn cap', before: 'none', after: '$35', unit: '', basis: 'code', source: 'quota.mjs' },
			],
			visuals: [{ alt: 'Chart: stalled builds per week, 4 to 1', src: chartUrl, look: 'the after bar sits under the budget line' }],
		},
		release: {
			brand: 'Bedrock',
			headline: 'Long builds no longer stall when one provider runs out of quota, because the work moves to another family and the spend stays inside a hard budget.',
			visualCaption: 'The chart shows stalled builds per week before and after the ledger, with the budget line marked.',
			items: [
				'A build that hits a quota limit hands its next step to another provider family instead of stopping.',
				'Each child run books its spend, and a spawn past the budget is refused before it starts.',
				'The recall gate accepts any listed model that meets the floor at its effort.',
			],
			safety: 'Upgrade with install user, then install project in each project. Rollback is one revert of the merge commit, and the old card format stays one setting away.',
		},
		...over,
	});
	const recDir = (rec, extra = {}) => {
		const dir = kitTemp.makeTemp('record-v4-');
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), `${rec.version}\n`);
		fs.writeFileSync(path.join(dir, 'docs', 'builds', `${rec.version}.json`), JSON.stringify(rec));
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}`);
		for (const [rel, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, rel), text);
		return dir;
	};
	const runAudit = (script, dir, rec, text) => {
		fs.writeFileSync(path.join(dir, 'body.md'), text);
		return spawnSync(process.execPath, [path.resolve(script), path.join(dir, 'body.md'), rec.title, '31'], { encoding: 'utf8', cwd: dir });
	};
	const full = 'project/.claude/pr-body-audit.mjs';
	const lean = 'project/.claude/pr-body-audit-lean.mjs';
	const failed = (r) => `${r.stdout}${r.stderr}`.split('\n').filter((l) => l.startsWith('FAIL')).join('\n') || `${r.stdout}${r.stderr}`.slice(0, 600);
	const notesAudit = (text, version) => {
		const file = path.join(kitTemp.makeTemp('notes-v2-'), 'notes.md');
		fs.writeFileSync(file, text);
		return spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), file, version], { encoding: 'utf8', cwd: path.dirname(file) });
	};

	await t.test('EVT-0335 buildTitle is required from 2.1.0, optional before, and held to its shape', () => {
		assert.deepEqual(problems(V4()), [], 'a whole v4 record has no gap');
		const none = V4();
		delete none.buildTitle;
		assert.match(problems(none).join('\n'), /buildTitle/, 'a 2.1.0 record with no buildTitle passed');
		const old = { ...record(), version: '2.0.0' };
		assert.doesNotMatch(problems(old).join('\n'), /buildTitle/, 'a 2.0.0 record was held to a buildTitle');
		for (const bad of ['B12 Quota', 'Quota B12', 'Build 4 Sync', 'Build-7 Sync', 'build 12', 'Quota', 'Five Words Are Far Too', 'Quota Freedom Extremely Longnamed', `Quota Fr${String.fromCharCode(0xe9)}edom`, '']) {
			assert.match(problems(V4({ buildTitle: bad })).join('\n'), /buildTitle/, `buildTitle "${bad}" was accepted`);
		}
		for (const good of ['Quota Freedom', 'Speed & Flow', 'Bedrock README Visuals Split']) assert.doesNotMatch(problems(V4({ buildTitle: good })).join('\n'), /buildTitle/, good);
		assert.equal(typeof br.buildSlug, 'function', 'buildSlug is exported');
		assert.equal(br.buildSlug('Quota Freedom'), 'quota-freedom');
		assert.equal(br.buildSlug('Speed & Flow'), 'speed-and-flow');
		for (const title of ['Quota Freedom', 'Speed & Flow', 'Bedrock README Visuals Split']) assert.match(br.buildSlug(title), /^[a-z][a-z0-9-]{1,31}$/);
		assert.match(problems(V4({ buildTitle: '4 Quick Wins' })).join('\n'), /buildTitle|slug/, 'a title whose slug starts with a digit was accepted');
	});

	await t.test('Brand Rule 4r: release.brand, then rec.brand, then kit.config.json brand, then the kit repos; never the PR title', () => {
		assert.equal(typeof br.resolveBrand, 'function', 'resolveBrand is exported');
		const empty = kitTemp.makeTemp('brand-empty-');
		assert.equal(br.resolveBrand({ release: { brand: 'Acme App' }, brand: 'Other' }, { root: empty }), 'Acme App');
		assert.equal(br.resolveBrand({ brand: 'Other' }, { root: empty }), 'Other');
		const cfg = kitTemp.makeTemp('brand-cfg-');
		fs.writeFileSync(path.join(cfg, 'kit.config.json'), JSON.stringify({ brand: 'Config Brand' }));
		assert.equal(br.resolveBrand({}, { root: cfg }), 'Config Brand');
		assert.equal(br.resolveBrand({}, { root: empty, repo: 'GoudyMT/bedrock' }), 'Bedrock', 'a kit repo falls back to the kit brand');
		assert.throws(() => br.resolveBrand({}, { root: empty, repo: 'acme/app' }), /brand/, 'a missing brand did not fail closed');
		assert.throws(() => br.resolveBrand({ title: 'feat: Bedrock sync' }, { root: empty }), /brand/, 'a brand was guessed from the title');
		// Zero PR-title inference: Acme App with Bedrock in its PR title writes no Bedrock word.
		const acme = V4({ title: 'feat: Bedrock style workspace sync', buildTitle: 'Workspace Sync', brand: 'Acme App', release: { ...V4().release, brand: 'Acme App', pr: 'feat: Bedrock style workspace sync' } });
		const text = notes(acme);
		assert.equal(text.split('\n')[0], '# Acme App: Workspace Sync (v2.1.0)');
		assert.equal((text.match(/Bedrock/g) || []).length, 0, text);
		// Fail-closed: a 2.1.0 record with no brand anywhere is a gap, and notes refuse to guess.
		const bare = V4({ brand: undefined, release: { ...V4().release, brand: undefined } });
		assert.match(problems(bare).join('\n'), /brand/, 'a record with no brand passed');
		assert.throws(() => notes(bare), /brand/);
		// The kit.config.json brand reaches the notes the CLI writes.
		const viaCfg = V4({ brand: undefined, release: { ...V4().release, brand: undefined } });
		const dir = recDir(viaCfg, { 'kit.config.json': JSON.stringify({ brand: 'Config Brand' }) });
		const cli = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'notes'], { encoding: 'utf8', cwd: dir, env: { ...process.env, KIT_RECORD_ROOT: dir } });
		assert.equal(cli.status, 0, cli.stderr);
		assert.equal(cli.stdout.split('\n')[0], '# Config Brand: Quota Freedom (v2.1.0)');
	});

	await t.test('PR Body v4: title-first H1, brief, Visuals, numbered sections, measured-only bars, safety, boundary, catch-up fold', () => {
		const rec = V4();
		const body = prBody(rec);
		const lines = body.split('\n');
		assert.equal(lines[0], '## Quota Freedom (v2.1.0)');
		const brief = body.slice(body.indexOf('\n') + 1, body.indexOf('### ')).trim();
		assert.ok(brief.includes(rec.card.brief), `the brief is not the card brief: ${brief}`);
		assert.equal((brief.match(/[.!?](\s|$)/g) || []).length, 2, `the brief is not two sentences: ${brief}`);
		assert.doesNotMatch(body, /Why it matters:/);
		const at = (s) => body.indexOf(s);
		assert.ok(at('### Visuals') > 0 && at('### Visuals') < at('### 1. '), 'Visuals does not sit near the top');
		assert.ok(at('What to look at:') > at('### Visuals') && at('What to look at:') < at('### 1. '), 'Visuals has no What to look at line');
		assert.ok(body.includes(chartUrl), 'the visual is missing');
		assert.ok(at('### 1. Provider handoff') > 0 && at('### 2. Spend ledger') > at('### 1. Provider handoff'), 'the numbered sections are missing');
		assert.doesNotMatch(body, /^### 3\. /m);
		for (const [i, area] of rec.card.areas.entries()) {
			const start = at(`### ${i + 1}. ${area.title}`);
			const next = body.indexOf('\n### ', start + 4);
			const part = body.slice(start, next < 0 ? undefined : next);
			for (const label of ['What:', 'Why:', 'Before:', 'After:']) assert.ok(part.includes(label), `section ${i + 1} has no ${label}`);
			for (const v of [area.what, area.why, area.before, area.after]) assert.ok(part.includes(v), `section ${i + 1} lost "${v}"`);
		}
		assert.doesNotMatch(body, /```mermaid/i);
		assert.equal((body.match(BAR) || []).length, 0, 'measured numeric metrics emit no ASCII bars');
		assert.ok(body.includes('- **Stalled builds per week:** 4 to 1 builds (-3 builds, down; measured: ledger rows at abc1234)'), 'barless measured metric keeps delta, direction and receipt'); // pin: 1 (barless metric format spec)
		const twoMeasured = V4({ card: { ...rec.card, metrics: [...rec.card.metrics, { name: 'Refused spawns', before: 0, after: 3, unit: 'spawns', basis: 'measured', source: 'ledger' }] } });
		assert.equal((prBody(twoMeasured).match(BAR) || []).length, 0, 'a second measured metric emits no ASCII bar');
		const notFinite = V4({ card: { ...rec.card, metrics: [{ name: 'Odd', before: Number.NaN, after: 2, unit: '', basis: 'measured', source: 'x' }, rec.card.metrics[1]] } });
		assert.equal((prBody(notFinite).match(BAR) || []).length, 0, 'a non-finite or unmeasured metric emits no ASCII bar');
		const safety = at('### Safety checks and rollback');
		assert.ok(safety > at('### 2. Spend ledger'), 'Safety does not follow the numbered sections');
		const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
		const end = nonEmpty.indexOf('**End Human Review**');
		assert.ok(end > 0, 'no End Human Review line');
		assert.deepEqual(nonEmpty.slice(end, end + 3), ['**End Human Review**', '---', '**Start Agent Review**'], 'the boundary is not exact');
		assert.equal(nonEmpty.filter((l) => l === '**End Human Review**').length, 1);
		assert.ok(safety < at('**End Human Review**'), 'Safety sits after the boundary');
		assert.ok(at('<summary>Catch-up record') > at('**Start Agent Review**'), 'the Catch-up record fold is not after the boundary');
		assert.ok(body.includes('- **Secrets:** no secrets or account information in the diff.'), 'the agent half lost the Secrets line'); // pin: 3
		// The CLI writes the same body, and both audits and the body check pass it.
		const dir = recDir(rec);
		const cli = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'pr'], { encoding: 'utf8', cwd: dir, env: { ...process.env, KIT_RECORD_ROOT: dir } });
		assert.equal(cli.status, 0, cli.stderr);
		assert.equal(cli.stdout, body);
		assert.equal(runAudit(full, dir, rec, body).status, 0, failed(runAudit(full, dir, rec, body)));
		assert.equal(runAudit(lean, dir, rec, body).status, 0, failed(runAudit(lean, dir, rec, body)));
		fs.writeFileSync(path.join(dir, 'body.md'), body);
		const held = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'body', path.join(dir, 'body.md')], { encoding: 'utf8', cwd: dir, env: { ...process.env, KIT_RECORD_ROOT: dir } });
		assert.equal(held.status, 0, held.stdout + held.stderr);
	});

	await t.test('PR Body v4 audit: only the exact Start Agent Review line is exempt, and Mermaid, fake bars and a Why label fail', () => {
		const rec = V4();
		const body = prBody(rec);
		const dir = recDir(rec);
		const briefEnd = body.indexOf(rec.card.brief) + rec.card.brief.length;
		const inBrief = (s) => `${body.slice(0, briefEnd)} ${s}${body.slice(briefEnd)}`;
		const inSafety = (s) => body.replace('### Safety checks and rollback\n', `### Safety checks and rollback\n\n${s}\n`);
		const faults = [
			['a loose agent word', inSafety('An agent wrote this part.')],
			['an LLM word', inSafety('The LLM checked it.')],
			['an AI word', inSafety('AI checked it.')],
			['a lower-case boundary', body.replace('**Start Agent Review**', '**Start agent review**')],
			['a boundary with no rule', body.replace(/\*\*End Human Review\*\*\s*\n\s*---\s*\n/, '**End Human Review**\n\n')],
			['a Why it matters label', inBrief('**Why it matters:** it is faster.')],
			['a Mermaid block', body.replace('### 1. Provider handoff', '```mermaid\ngraph TD; A-->B\n```\n\n### 1. Provider handoff')],
			['a bar on a modeled metric', body.replace('### 2. Spend ledger', 'Read time [#####.....] 47 to 90 s\n\n### 2. Spend ledger')],
		];
		for (const [what, text] of faults) {
			assert.notEqual(text, body, `${what}: the fault changed nothing`);
			assert.notEqual(runAudit(full, dir, rec, text).status, 0, `pr-body-audit passed ${what}`);
		}
		for (const [what, text] of faults.slice(0, 4)) assert.notEqual(runAudit(lean, dir, rec, text).status, 0, `pr-body-audit-lean passed ${what}`);
	});

	await t.test('rollback: cardFormat "value" writes the legacy card, and a v2.0.0 record keeps its body, changelog and notes', () => {
		const rec = V4({ cardFormat: 'value' });
		assert.deepEqual(problems(rec), []);
		const body = prBody(rec);
		assert.equal(body.split('\n')[0], '## Quota: add quota freedom');
		assert.doesNotMatch(body, /\*\*End Human Review\*\*|\*\*Start Agent Review\*\*|Catch-up record/); // pin: 1
		const dir = recDir(rec);
		assert.equal(runAudit(full, dir, rec, body).status, 0, failed(runAudit(full, dir, rec, body)));
		assert.match(problems(V4({ cardFormat: 'fancy' })).join('\n'), /cardFormat/);
		const real = JSON.parse(fs.readFileSync(path.resolve('docs/builds/2.0.0.json'), 'utf8'));
		assert.doesNotMatch(problems(real).join('\n'), /buildTitle|brand|cardFormat/);
		assert.equal(prBody(real).split('\n')[0], `## ${real.area}: ${real.title.replace(/^[a-z]+: /, '')}`);
		assert.doesNotMatch(prBody(real), /\*\*End Human Review\*\*/);
		assert.equal(changelog(real).split('\n')[0], `## 2.0.0 - ${real.date}`);
		assert.match(notes(real).split('\n')[0], /^# (Methodology Kit|Bedrock) v2\.0\.0$/);
	});

	await t.test('Release Notes v2: H1, CHANGELOG H2, 120-170 words, caption before image, Upgrading & safety, 1-hop footer', () => {
		const rec = V4();
		const log = changelog(rec);
		assert.equal(log.split('\n')[0], '## 2.1.0 - Quota Freedom (2026-12-13)');
		assert.match(`# Changelog\n\n${log}`, /^(?=## \d)/m);
		const text = notes(rec);
		const lines = text.split('\n');
		assert.equal(lines[0], '# Bedrock: Quota Freedom (v2.1.0)');
		const n = words(text);
		assert.ok(n >= 120 && n <= 170, `${n} words, outside 120-170`);
		const vis = text.indexOf('\n## Visuals\n');
		assert.ok(vis > 0, 'no ## Visuals section');
		const visPart = text.slice(vis, text.indexOf('\n## ', vis + 4) < 0 ? undefined : text.indexOf('\n## ', vis + 4));
		assert.doesNotMatch(visPart, /<details>/, 'the Visuals section is folded');
		assert.ok(visPart.indexOf(rec.release.visualCaption) >= 0 && visPart.indexOf(rec.release.visualCaption) < visPart.indexOf('!['), 'the caption does not come before the image');
		assert.match(text, /^## Upgrading & safety$/m);
		const last = lines.map((l) => l.trim()).filter(Boolean).pop();
		assert.equal((last.match(/\]\(/g) || []).length, 1, `the footer is not one link: ${last}`);
		const dir = recDir(rec);
		const cli = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'notes'], { encoding: 'utf8', cwd: dir, env: { ...process.env, KIT_RECORD_ROOT: dir } });
		assert.equal(cli.status, 0, cli.stderr);
		assert.equal(cli.stdout, text);
		assert.equal(notesAudit(text, '2.1.0').status, 0, notesAudit(text, '2.1.0').stdout);
		const image = visPart.split('\n').find((l) => l.startsWith('!['));
		const faults = [
			['the caption after the image', text.replace(`${rec.release.visualCaption}\n\n${image}`, `${image}\n\n${rec.release.visualCaption}`)],
			['a folded Visuals section', text.replace(visPart, `\n<details>\n<summary>Visuals</summary>\n${visPart}\n</details>\n`)],
			['over 170 words', `${text}\n${'Extra words pad this release note well past its cap. '.repeat(10)}\n`],
			['no Upgrading & safety', text.replace('## Upgrading & safety', '## Upgrading')],
			['a wrong version in the H1', text.replace('(v2.1.0)', '(v2.1.1)')],
		];
		for (const [what, bad] of faults) {
			assert.notEqual(bad, text, `${what}: the fault changed nothing`);
			assert.notEqual(notesAudit(bad, '2.1.0').status, 0, `the release-notes audit passed ${what}`);
		}
	});

	await t.test('twin skills are byte-identical and each SKILL.md is under 14000 bytes', () => {
		for (const [a, b, cap] of [
			['user/skills/pr-body/SKILL.md', 'project/.agents/skills/pr-body/SKILL.md', 14000],
			['user/skills/release-notes/SKILL.md', 'project/.agents/skills/release-notes/SKILL.md', 14000],
			['user/skills/release-notes/audit.mjs', 'project/.agents/skills/release-notes/audit.mjs', null],
		]) {
			const x = fs.readFileSync(path.resolve(a));
			assert.ok(x.equals(fs.readFileSync(path.resolve(b))), `${a} and ${b} differ`);
			if (cap) assert.ok(x.length < cap, `${a} is ${x.length} bytes, not under ${cap}`);
		}
		const skill = fs.readFileSync(path.resolve('user/skills/pr-body/SKILL.md'), 'utf8');
		for (const word of ['**End Human Review**', '**Start Agent Review**', 'Catch-up record', 'What to look at:', 'Safety checks and rollback']) assert.ok(skill.includes(word), `pr-body SKILL.md does not teach ${word}`);
		const rn = fs.readFileSync(path.resolve('user/skills/release-notes/SKILL.md'), 'utf8');
		for (const word of ['## Upgrading & safety', 'buildTitle', 'brand']) assert.ok(rn.includes(word), `release-notes SKILL.md does not teach ${word}`);
	});

	await t.test('H9 BASE_COMPAT: kit.config.json uses cardFormat dual, changelog omits buildTitle under value, and origin/main checks pass', () => {
		const cfg = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8'));
		assert.equal(cfg.cardFormat, 'dual', 'kit.config.json uses cardFormat "dual" for PR Body v4');
		const rec = V4();
		assert.equal(changelog(rec).split('\n')[0], '## 2.1.0 - Quota Freedom (2026-12-13)');
		assert.equal(changelog(V4({ cardFormat: 'value' })).split('\n')[0], '## 2.1.0 - 2026-12-13');
		const dir = kitTemp.makeTemp('record-h9-');
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ cardFormat: 'value', brand: 'Bedrock' }));
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.1.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.1.0.json'), JSON.stringify(rec));
		const log = changelog(rec, { root: dir });
		assert.equal(log.split('\n')[0], '## 2.1.0 - 2026-12-13', 'config cardFormat "value" keeps untitled CHANGELOG H2 for base-copy check');
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${log}`);
		assert.deepEqual(checkRepo(dir, undefined, { closeout: false }).problems, []);
		const body = prBody(rec, { root: dir });
		fs.writeFileSync(path.join(dir, 'body.md'), body);
		// Unpack origin/main as CI does and verify base-copy check, body, and pr-body-audit all pass alongside HEAD's copies.
		const baseDir = kitTemp.makeTemp('base-h9-');
		const tar = path.join(baseDir, 'base.tar');
		const copy = path.join(baseDir, 'copy');
		fs.mkdirSync(copy);
		const arch = spawnSync('git', ['archive', '--format=tar', '-o', tar, 'origin/main', 'scripts', 'project', 'user'], { encoding: 'utf8' });
		assert.equal(arch.status, 0, arch.stderr);
		const unp = spawnSync('tar', ['-xf', path.join('..', 'base.tar')], { cwd: copy, encoding: 'utf8' });
		assert.equal(unp.status, 0, unp.stderr);
		for (const rootCopy of [copy, path.resolve('.')]) {
			const chk = spawnSync(process.execPath, [path.join(rootCopy, 'scripts', 'build-record.mjs'), 'check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir } });
			assert.equal(chk.status, 0, `${rootCopy} check: ${chk.stdout}${chk.stderr}`);
			const bdy = spawnSync(process.execPath, [path.join(rootCopy, 'scripts', 'build-record.mjs'), 'body', path.join(dir, 'body.md')], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir } });
			assert.equal(bdy.status, 0, `${rootCopy} body: ${bdy.stdout}${bdy.stderr}`);
			const aud = spawnSync(process.execPath, [path.join(rootCopy, 'project', '.claude', 'pr-body-audit.mjs'), path.join(dir, 'body.md'), rec.title, '31'], { cwd: dir, encoding: 'utf8' });
			assert.equal(aud.status, 0, `${rootCopy} audit: ${aud.stdout}${aud.stderr}`);
		}
	});

	await t.test('H10 pr-body-audit-lean stops immediately after DUAL delegation without clobbering exitCode or running Lean rows', () => {
		assert.ok(fs.readFileSync(path.resolve(lean)).equals(fs.readFileSync(path.resolve('user/kit-tools/audits/pr-body-audit-lean.mjs'))), 'pr-body-audit-lean twins are byte-identical');
		const rec = V4();
		const body = prBody(rec);
		const dir = recDir(rec);
		// With a DUAL body missing the required Safety checks section, pr-body-audit fails (exit 1); if lean continued past import,
		// lean would run a second audit pass and could clobber exitCode or print a second verdict.
		const badBody = body.replace('## Safety checks and rollback', '## Omitted section');
		assert.notEqual(badBody, body, 'fixture must drop Safety checks heading');
		fs.writeFileSync(path.join(dir, 'body.md'), badBody);
		const rFail = spawnSync(process.execPath, [path.resolve(lean), path.join(dir, 'body.md'), rec.title, '31'], { cwd: dir, encoding: 'utf8' });
		assert.equal(rFail.status, 1, rFail.stdout + rFail.stderr);
		assert.equal((rFail.stdout.match(/AUDIT (?:PASSED|FAILED)/g) || []).length, 1, `lean ran past DUAL delegation:\n${rFail.stdout}`);
		assert.equal((rFail.stdout.match(/FAIL\s+human half:/g) || []).length, 1, 'DUAL audit check ran twice');
		fs.writeFileSync(path.join(dir, 'body.md'), body);
		const rOk = spawnSync(process.execPath, [path.resolve(lean), path.join(dir, 'body.md'), rec.title, '31'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PR_BASE: 'origin/no-such-base-ref' } });
		assert.equal(rOk.status, 0, failed(rOk));
		assert.equal((rOk.stdout.match(/AUDIT PASSED/g) || []).length, 1);
		// A Lean body quoting boundary markers in inline code or a fenced block stays Lean (not DUAL).
		const leanBody = [
			'## Audits: tighten dual boundary checks',
			'',
			'Keep `**End Human Review**` and `<summary>Catch-up record</summary>` in code.',
			'',
			'```',
			'**Start Agent Review**',
			'```',
			'',
			'**Changes**',
			'- Stop the lean audit delegate right after a dual body runs the full check.',
			'',
			'**Gates**',
			'- [x] Failing-first unit test passes.',
			'- [x] Targeted suite passes (no user-facing change; no version bump).',
			'- [x] Fix-tier review clean: privacy, supply chain, legal, code security; no secrets or account information.',
			'',
			'**Notes** - None.',
			'',
		].join('\n');
		const rLean = runAudit(lean, dir, { title: 'fix: tighten dual boundary checks' }, leanBody);
		assert.equal(rLean.status, 0, failed(rLean));
		assert.match(rLean.stdout, /PASS\s+Changes \/ Gates \/ Notes, in order/);
	});

	// Lean v4 (2.3.2+): End/Start and Catch-up record stay Lean and do not delegate to the full audit.
	{
		const dirV4 = kitTemp.makeTemp('lean-v4-nodual-');
		fs.writeFileSync(path.join(dirV4, 'VERSION'), '2.3.2\n');
		const leanV4Body = [
			'## Audits: tighten dual boundary checks',
			'<!-- pr-body:lean-v4 -->',
			'',
			'Keep `**End Human Review**` and `<summary>Catch-up record</summary>` in code.',
			'',
			'```',
			'**Start Agent Review**',
			'```',
			'',
			'### 1. Boundary',
			'What: Stop the lean audit delegate right after a dual body runs the full check.',
			'Why: A lean body that quotes the boundary is still lean.',
			'Before: the quote was read as a dual body.',
			'After: only a Summary or Visuals heading delegates.',
			'',
			'### Safety checks and rollback',
			'No user-facing change. Rollback is one revert of the merge commit.',
			'',
			'**End Human Review**',
			'---',
			'**Start Agent Review**',
			'',
			'<details>',
			'<summary>Catch-up record</summary>',
			'',
			'- Fix tier: privacy, supply chain, legal, code security, and secrets or account information are clean.',
			'',
			'</details>',
			'',
		].join('\n');
		const rLeanV4 = runAudit(lean, dirV4, { title: 'fix: tighten dual boundary checks' }, leanV4Body);
		assert.equal(rLeanV4.status, 0, failed(rLeanV4));
		assert.match(rLeanV4.stdout, /PASS\s+lean v4 marker on line 2/);
		assert.doesNotMatch(rLeanV4.stdout, /Changes \/ Gates \/ Notes/);
	}

	await t.test('H12 release-notes audit prefixes every V2 fault with line N: and keeps twins byte-identical', () => {
		const rec = V4();
		const text = notes(rec);
		const visIdx = text.indexOf('\n## Visuals\n');
		const visPart = text.slice(visIdx, text.indexOf('\n## ', visIdx + 4));
		const image = visPart.split('\n').find((l) => l.startsWith('!['));
		const cases = [
			text.replace('(v2.1.0)', '(v2.1.1)'),
			text.replace("## What's new", '## Changes'),
			text.replace(/- A build[\s\S]*?(?=\n## Upgrading & safety)/, ''),
			`${text}\n## What changed for projects\n\n- Extra.\n`,
			`${text}\nContact jdoe@example.com for help.\n`,
			text.replace(image, '<img src="https://example.com/a.png">'),
			`${text}\n${image}\n`,
			'# Bedrock: Quota Freedom (v2.1.0)\n\nToo short.\n\n## What\'s new\n\n- One.\n\n## Upgrading & safety\n\nSafe.\n\nSee [changelog](CHANGELOG.md).\n',
			text.replace(visPart, `\n<details>\n<summary>Visuals</summary>\n${visPart}\n</details>\n`),
			text.replace('## Upgrading & safety', '## Upgrading'),
			text.replace('## Visuals\n\n', ''),
			text.replace(`${rec.release.visualCaption}\n\n${image}`, `${image}\n\n${rec.release.visualCaption}`),
			text.replace(`\n\n${image}`, ''),
			text.replace(SHA, 'main'),
			text.replace(/Every change is listed[^\n]+/, 'Plain footer without any link.'),
		];
		for (const bad of cases) {
			const r = notesAudit(bad, '2.1.0');
			assert.equal(r.status, 1, `expected fault for:\n${bad}`);
			const lines = r.stdout.trim().split(/\r?\n/).filter(Boolean);
			assert.ok(lines.length >= 1);
			for (const l of lines) assert.match(l, /^line \d+: /, `unprefixed V2 fault: "${l}"`);
		}
		assert.ok(fs.readFileSync(path.resolve('user/skills/release-notes/audit.mjs')).equals(fs.readFileSync(path.resolve('project/.agents/skills/release-notes/audit.mjs'))));
	});

	await t.test('H13 pr-body-audit hardens BAR_LIKE, immediate balanced Catch-up fold, stripped DUAL detection, H1 title/version, non-empty Safety, and aligned DUAL prose cap', () => {
		const rec = V4();
		const body = prBody(rec);
		const dir = recDir(rec);
		// 1. BAR_LIKE: non-path/non-flag code spans, widened glyphs, per-block evaluation, and m.before to m.after check.
		for (const badBar of [
			body.replace('### 2. Spend ledger', '- **Read time:** `[#####.....]` 47 to 90 s\n\n### 2. Spend ledger'),
			body.replace('### 2. Spend ledger', '- **Read time:** [|||||.....] 47 to 90 s\n\n### 2. Spend ledger'),
			body.replace('### 2. Spend ledger', '- **Read time:** [*****.....] 47 to 90 s\n\n### 2. Spend ledger'),
			body.replace('### 2. Spend ledger', '- **Read time:** [+++++-----] 47 to 90 s\n\n### 2. Spend ledger'),
			body.replace('### 2. Spend ledger', '- **Read time:** [:::::.....] 47 to 90 s\n\n### 2. Spend ledger'),
			body.replace('4 to 1 builds', '[###.......] 4 to 1 builds'),
			body.replace('; measured: ledger rows at abc1234)', '; measured: ledger rows at abc1234)\n  and a second bar [###.......]'),
		]) {
			assert.notEqual(runAudit(full, dir, rec, badBar).status, 0, `BAR_LIKE passed:\n${badBar}`);
		}
		// Path and flag code spans with brackets pass, and a wrapped long metric name with its bar on the continuation line passes.
		const withFlagSpan = body.replace('One known limit.', 'One known limit (`scripts/kit.mjs [--dry-run]`).');
		assert.equal(runAudit(full, dir, rec, withFlagSpan).status, 0, failed(runAudit(full, dir, rec, withFlagSpan)));
		const longMetricRec = V4({ card: { ...rec.card, metrics: [{ name: 'Stalled multi-provider builds per active engineering week', before: 4, after: 1, unit: 'builds', basis: 'measured', source: 'ledger rows at abc1234 across the full seven-day window' }] } });
		const longMetricDir = recDir(longMetricRec);
		const longMetricBody = prBody(longMetricRec);
		assert.equal(runAudit(full, longMetricDir, longMetricRec, longMetricBody).status, 0, failed(runAudit(full, longMetricDir, longMetricRec, longMetricBody)));
		// 2. Immediate balanced Catch-up record fold with nothing trailing.
		for (const badFold of [
			body.replace('**Start Agent Review**\n\n<details>', '**Start Agent Review**\n\nUnchecked prose outside fold.\n\n<details>'),
			`${body.trimEnd()}\n\nTrailing prose after close.\n`,
			`${body.trimEnd()}\n\n<details>\n<summary>Extra</summary>\n\nHidden.\n</details>\n`,
		]) {
			assert.notEqual(runAudit(full, dir, rec, badFold).status, 0, `Catch-up fold passed:\n${badFold}`);
		}
		// 3. Stripped DUAL detection + H1 title/version + non-empty Safety.
		const stdRec = V4({ cardFormat: 'value' });
		const stdDir = recDir(stdRec);
		const stdWithQuotedMarkers = `${prBody(stdRec).replace('One record:** the changelog', 'One record:** `**End Human Review**` keeps the changelog')}\n\`\`\`\n**Start Agent Review**\n<summary>Catch-up record\n\`\`\`\n`;
		assert.equal(runAudit(full, stdDir, stdRec, stdWithQuotedMarkers).status, 0, failed(runAudit(full, stdDir, stdRec, stdWithQuotedMarkers)));
		for (const badH1 of [
			body.replace('## Quota Freedom (v2.1.0)', '## Quota (v2.1.0)'),
			body.replace('## Quota Freedom (v2.1.0)', '## Build 12 Quota (v2.1.0)'),
			body.replace('## Quota Freedom (v2.1.0)', '## Other Title (v2.1.0)'),
			body.replace('## Quota Freedom (v2.1.0)', '## Quota Freedom (v2.9.0)'),
		]) {
			assert.notEqual(runAudit(full, dir, rec, badH1).status, 0, `H1 passed: ${badH1.split('\n')[0]}`);
		}
		const emptySafety = body.replace(/### Safety checks and rollback[\s\S]*?\n\*\*End Human Review\*\*/, '### Safety checks and rollback\n\n<!-- empty -->\n\n**End Human Review**');
		assert.notEqual(runAudit(full, dir, rec, emptySafety).status, 0, 'empty Safety section passed');
		// 4. Aligned DUAL prose word cap between cardProblems and pr-body-audit.mjs.
		const fiveAreas = V4({
			card: {
				...rec.card,
				areas: Array.from({ length: 5 }, (_, i) => ({
					title: `Area section ${i + 1}`,
					what: 'A quota limit hands the next step cleanly to another provider family without dropping progress or losing state.',
					why: 'One empty account no longer stalls an overnight build while other measured families still have room.',
					before: 'the whole run halted at the first provider limit and waited for morning',
					after: 'the next measured family picks up the step within the hard budget',
				})),
			},
		});
		assert.deepEqual(problems(fiveAreas), [], `5-area card within cap had problems: ${problems(fiveAreas).join('; ')}`);
		const fiveDir = recDir(fiveAreas);
		const fiveBody = prBody(fiveAreas);
		assert.equal(runAudit(full, fiveDir, fiveAreas, fiveBody).status, 0, failed(runAudit(full, fiveDir, fiveAreas, fiveBody)));
		const bloated = V4({
			card: {
				...rec.card,
				areas: Array.from({ length: 5 }, (_, i) => ({
					title: `Bloated area ${i + 1}`,
					what: 'This sentence packs thirty two separate plain words into the what line so five sections push the human half well beyond six hundred words of on screen prose today right here now.',
					why: 'This sentence also packs thirty two separate plain words into the why line so five sections push the human half well beyond six hundred words of on screen prose today right here.',
					before: 'twenty six extra plain words sit inside this before line so the total on screen prose climbs past the dual audience word ceiling on screen today',
					after: 'twenty six extra plain words sit inside this after line so the total on screen prose climbs past the dual audience word ceiling on screen today',
				})),
			},
		});
		assert.match(problems(bloated).join('\n'), /words of prose/, 'cardProblems missed a DUAL card over the prose word cap');
		assert.notEqual(runAudit(full, recDir(bloated), bloated, prBody(bloated)).status, 0, 'pr-body-audit passed a DUAL body over the prose word cap');
		assert.ok(fs.readFileSync(path.resolve(full)).equals(fs.readFileSync(path.resolve('user/kit-tools/audits/pr-body-audit.mjs'))), 'pr-body-audit twins are byte-identical');
	});
});

// why: catches >=2.2.0 build records skipping release-notes audit or breaking historical v2.1.0/v2.1.1 records
test('RETRO-G1 M1 >=2.2.0 build records invoke release-notes audit and fail closed while v2.1.0/v2.1.1 still pass', () => {
	for (const ver of ['2.1.0', '2.1.1']) {
		const p = path.resolve('docs', 'builds', `${ver}.json`);
		if (!fs.existsSync(p)) continue;
		const hist = JSON.parse(fs.readFileSync(p, 'utf8'));
		assert.deepEqual(problems(hist, { root: path.resolve('.') }), [], `G3-18 historical record v${ver} must still pass problems()`);
	}

	const src = fs.readFileSync(path.resolve('scripts/build-record.mjs'), 'utf8');
	assert.match(src, /release-notes\/audit\.mjs/, 'build-record.mjs must invoke user/skills/release-notes/audit.mjs for >=2.2.0');

	const dir = kitTemp.makeTemp('retro-g1-m1-');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	const rec = {
		...record(),
		version: '2.2.0',
		buildTitle: 'Speed And Flow',
		headline: 'TBD placeholder headline that fails release-notes audit.',
	};
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
	fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ buildRecordParity: { mode: 'enforce', rollback: false } }) + '\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.json'), JSON.stringify(rec, null, 2) + '\n');
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + changelog(rec) + '\n');
	const r = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, KIT_RECORD_ROOT: dir },
	});
	assert.notEqual(r.status, 0, `>=2.2.0 record with invalid release notes must fail closed: ${r.stdout}${r.stderr}`);
});

// why: catches build-record.mjs ignoring merge-base test counts or silently passing in CI when PR_BASE or PR_HEAD is missing
test('RETRO-G1 M2 counts test() at merge-base(PR_BASE, PR_HEAD) and PR_HEAD and fails closed in CI with ci-missing-env', () => {
	const dir = kitTemp.makeTemp('retro-g1-m2-');
	const git = (...a) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ buildRecordParity: { mode: 'enforce', rollback: false } }) + '\n');
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('one', () => {});\ntest('two', () => {});\n");
	git('init', '-q', '-b', 'main');
	git('add', '.');
	git('commit', '-qm', 'base');
	git('checkout', '-qb', 'feat/m2');

	const rec = { ...record(), version: '2.2.0', buildTitle: 'Speed And Flow', tests: { before: 99, after: 100 } };
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.json'), JSON.stringify(rec, null, 2) + '\n');
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + changelog(rec) + '\n');
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('one', () => {});\ntest('two', () => {});\ntest('three', () => {});\n");
	git('add', '.');
	git('commit', '-qm', 'head');

	const { PR_BASE: _b, PR_HEAD: _h, ...cleanEnv } = process.env;
	const ciMiss = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...cleanEnv, CI: 'true', KIT_RECORD_ROOT: dir },
	});
	assert.notEqual(ciMiss.status, 0, 'CI=true without PR_BASE/PR_HEAD must fail closed');
	assert.match(`${ciMiss.stdout}\n${ciMiss.stderr}`, /ci-missing-env/, 'missing CI env must report ci-missing-env');

	const mismatch = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...cleanEnv, CI: 'true', PR_BASE: 'main', PR_HEAD: 'HEAD', KIT_RECORD_ROOT: dir },
	});
	assert.notEqual(mismatch.status, 0, 'mismatched merge-base/HEAD test counts must fail closed');
	assert.match(`${mismatch.stdout}\n${mismatch.stderr}`, /before|after|count/i);
});

// why: catches none: metadata-only bypass in shadow/rollback mode or for disallowed files like AGENTS.md, CLAUDE.md, or docs/evals
test('RETRO-G1 M3 none: metadata-only accepted only in enforce mode for META_ONLY_ALLOW files and rejected otherwise', () => {
	const mkRepo = (mode, rollback, files) => {
		const dir = kitTemp.makeTemp('retro-g1-m3-');
		const git = (...a) => {
			const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
			assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		};
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ buildRecordParity: { mode, rollback } }) + '\n');
		git('init', '-q', '-b', 'main');
		git('add', '.');
		git('commit', '-qm', 'base');
		const rec = {
			...record(),
			version: '2.2.0',
			buildTitle: 'Speed And Flow',
			items: [{ id: 'M1', kind: 'changed', text: 'Metadata update.', evidence: files[0], files, tests: 'none: metadata-only' }],
			tests: { before: 0, after: 0 },
		};
		for (const f of files) {
			fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
			fs.writeFileSync(path.join(dir, f), 'updated\n');
		}
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.json'), JSON.stringify(rec, null, 2) + '\n');
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + changelog(rec) + '\n');
		git('add', '.');
		git('commit', '-qm', 'update');
		return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
			cwd: dir,
			encoding: 'utf8',
			env: { ...process.env, PR_BASE: 'main', PR_HEAD: 'HEAD', KIT_RECORD_ROOT: dir },
		});
	};

	const shadow = mkRepo('shadow', false, ['README.md']);
	assert.notEqual(shadow.status, 0, 'none: metadata-only must be rejected in shadow mode');
	assert.match(`${shadow.stdout}\n${shadow.stderr}`, /metadata-only|shadow/i);

	const rolledBack = mkRepo('enforce', true, ['README.md']);
	assert.notEqual(rolledBack.status, 0, 'none: metadata-only must be rejected when rollback is true');

	for (const bad of ['AGENTS.md', 'CLAUDE.md', 'docs/evals/sample.md', 'Makefile']) {
		const res = mkRepo('enforce', false, [bad]);
		assert.notEqual(res.status, 0, `none: metadata-only must reject disallowed file ${bad}: ${res.stdout}${res.stderr}`);
	}

	const allowed = mkRepo('enforce', false, ['README.md', 'CHANGELOG.md', 'VERSION', 'docs/rule-map.json', 'docs/guide.md']);
	assert.doesNotMatch(`${allowed.stdout}\n${allowed.stderr}`, /metadata-only.*disallowed|not in META_ONLY_ALLOW/i);
});

// why: catches missing or corrupt buildRecordParity config failing open or oversized rollback file bypassing size/symlink guards
test('RETRO-G1 M6 requires buildRecordParity in kit.config.json and validates git-common rollback file safely', () => {
	const mkRepo = (cfgRaw, rollbackRaw = null) => {
		const dir = kitTemp.makeTemp('retro-g1-m6-');
		const git = (...a) => {
			const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
			assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		};
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		if (cfgRaw !== null) fs.writeFileSync(path.join(dir, 'kit.config.json'), cfgRaw);
		git('init', '-q', '-b', 'main');
		git('add', '.');
		git('commit', '-qm', 'base');
		const rec = { ...record(), version: '2.2.0', buildTitle: 'Speed And Flow', tests: { before: 0, after: 0 } };
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.json'), JSON.stringify(rec, null, 2) + '\n');
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + changelog(rec) + '\n');
		git('add', '.');
		git('commit', '-qm', 'head');
		if (rollbackRaw !== null) {
			fs.writeFileSync(path.join(dir, '.git', 'build-record-parity-rollback.json'), rollbackRaw);
		}
		return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
			cwd: dir,
			encoding: 'utf8',
			env: { ...process.env, PR_BASE: 'main', PR_HEAD: 'HEAD', KIT_RECORD_ROOT: dir },
		});
	};

	const missing = mkRepo(JSON.stringify({ ownerName: 'Max' }) + '\n');
	assert.notEqual(missing.status, 0, 'missing buildRecordParity in kit.config.json must fail closed');
	assert.match(`${missing.stdout}\n${missing.stderr}`, /buildRecordParity/i);

	const corrupt = mkRepo('{bad json');
	assert.notEqual(corrupt.status, 0, 'corrupt kit.config.json must fail closed');

	const oversized = mkRepo(JSON.stringify({ buildRecordParity: { mode: 'enforce', rollback: false } }) + '\n', 'x'.repeat(5000));
	assert.notEqual(oversized.status, 0, 'oversized >4096B rollback file in git-common must fail closed');

	const src = fs.readFileSync(path.resolve('scripts/build-record.mjs'), 'utf8');
	assert.match(src, /build-record-parity-rollback\.json/, 'build-record.mjs must read git-common rollback file');
	assert.match(src, /O_NOFOLLOW/, 'build-record.mjs must open rollback file with O_NOFOLLOW');
});

// why: catches missing or broken --draft-counts CLI flag in scripts/build-record.mjs
test('RETRO-G1 M7 --draft-counts prints merge-base and HEAD test counts cleanly', () => {
	const dir = kitTemp.makeTemp('retro-g1-m7-');
	const git = (...a) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
	};
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('one', () => {});\ntest('two', () => {});\n");
	git('init', '-q', '-b', 'main');
	git('add', '.');
	git('commit', '-qm', 'base');
	git('checkout', '-qb', 'feat/m7');
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('one', () => {});\ntest('two', () => {});\ntest('three', () => {});\ntest('four', () => {});\n");
	git('add', '.');
	git('commit', '-qm', 'head');

	const r = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), '--draft-counts'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, PR_BASE: 'main', PR_HEAD: 'HEAD', KIT_RECORD_ROOT: dir },
	});
	assert.equal(r.status, 0, `--draft-counts must exit 0: ${r.stdout}${r.stderr}`);
	assert.match(r.stdout, /before[^\d]*2/i, `expected before count 2 in stdout: ${r.stdout}`);
	assert.match(r.stdout, /after[^\d]*4/i, `expected after count 4 in stdout: ${r.stdout}`);
});

// why: catches 2.2.0 build-record parity regressions across valid enforce allowed, base-shadow, rollback, rename-from-code, and v2.1.2 base without buildRecordParity
test('RETRO-G1 valid 2.2.0 fixture passes allowed metadata-only and base without parity, and fails closed on shadow, rollback, and rename-from-code', () => {
	const SHA = 'b'.repeat(40);
	const chartUrl = `https://github.com/o/r/raw/${SHA}/docs/visuals/feat/flow/stalls.png`;
	const valid220 = (over = {}) => ({
		...record(),
		version: '2.2.0',
		date: '2026-12-14',
		level: 'minor',
		area: 'Speed',
		title: 'feat: speed and flow parity',
		buildTitle: 'Speed And Flow',
		brand: 'Bedrock',
		valueCard: true,
		limits: 'One known limit.',
		items: [
			{ id: 'M1', kind: 'changed', text: 'Updated metadata docs.', evidence: 'README.md', where: 'docs', before: 'old docs', after: 'new docs', reach: 'projects' },
		],
		sweep: {
			tier: 'Feature',
			commit: 'abc1234',
			dimensions: ['Privacy', 'Supply chain', 'Legal', 'Code security', 'Gaps, scaling, test value', 'Alignment'].map((name) => ({ name, result: 'clean' })),
			findings: { critical: 0, high: 0, medium: 0, low: 0 },
			fixes: [],
		},
		tests: { before: 0, after: 0 },
		card: {
			brief: 'Builds keep moving with clear parity rules. Release checks stay strict without slowing down.',
			areas: [
				{ title: 'Parity check', what: 'Metadata items follow the allow list.', why: 'Code changes always carry tests.', before: 'manual checks', after: 'checked by script' },
			],
			metrics: [
				{ name: 'Stalled builds per week', before: 4, after: 1, unit: 'builds', basis: 'measured', source: 'ledger rows at abc1234' },
			],
			visuals: [{ alt: 'Chart: stalled builds per week, 4 to 1', src: chartUrl, look: 'the after bar sits under the budget line' }],
		},
		release: {
			brand: 'Bedrock',
			headline: 'Release checks now match the build record in every gate so metadata updates stay clean while code changes always keep their tests.',
			visualCaption: 'The chart shows stalled builds per week before and after the parity gate, with the budget line marked.',
			items: [
				'Release notes are audited automatically during the build record check.',
				'Test counts are measured directly from merge-base and head commits.',
				'Metadata-only claims are limited to the allow list when enforce mode is active.',
			],
			safety: 'Upgrade with install user, then install project in each project. Rollback is one revert of the merge commit, and the local rollback file turns enforce off.',
		},
		...over,
	});
	const runCheck = ({ baseCfg, headCfg, recOver, preFiles = {}, headFiles = {}, renameFrom = null, localRollback = null }) => {
		const dir = kitTemp.makeTemp('retro-g1-v220-');
		const git = (...a) => {
			const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
			assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
			return r.stdout.trim();
		};
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		if (baseCfg !== null) fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify(baseCfg) + '\n');
		for (const [rel, body] of Object.entries(preFiles)) {
			fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), body);
		}
		fs.writeFileSync(path.join(dir, 'README.md'), '# Base\n');
		git('init', '-q', '-b', 'main');
		git('add', '.');
		git('commit', '-qm', 'base');
		const baseSha = git('rev-parse', 'HEAD');
		git('checkout', '-qb', 'feat/v220');
		if (headCfg !== null) fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify(headCfg) + '\n');
		if (renameFrom) {
			fs.mkdirSync(path.join(dir, path.dirname(renameFrom.to)), { recursive: true });
			git('mv', renameFrom.from, renameFrom.to);
		}
		for (const [rel, body] of Object.entries(headFiles)) {
			fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), body);
		}
		const rec = valid220(recOver);
		rec.sweep.commit = baseSha.slice(0, 7);
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.json'), JSON.stringify(rec, null, 2) + '\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.closeout.json'), JSON.stringify({ version: '2.2.0', head: baseSha, findings: [], tickets: [] }, null, 2) + '\n');
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + changelog(rec) + '\n');
		git('add', '.');
		git('commit', '-qm', 'head');
		if (localRollback !== null) {
			fs.writeFileSync(path.join(dir, '.git', 'build-record-parity-rollback.json'), localRollback);
		}
		const { CI: _ci, ...env } = process.env;
		return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
			cwd: dir,
			encoding: 'utf8',
			env: { ...env, PR_BASE: 'main', PR_HEAD: 'HEAD', KIT_RECORD_ROOT: dir },
		});
	};
	const enforceCfg = { buildRecordParity: { mode: 'enforce', rollback: false } };
	const shadowCfg = { buildRecordParity: { mode: 'shadow', rollback: false } };
	const rollbackCfg = { buildRecordParity: { mode: 'enforce', rollback: true } };
	const metaItem = (files, evidence = files[0]) => ({
		items: [{ id: 'M1', kind: 'changed', text: 'Updated metadata docs.', evidence, files, tests: 'none: metadata-only', where: 'docs', before: 'old docs', after: 'new docs', reach: 'projects' }],
	});

	// 1. Valid 2.2.0 allowed none: metadata-only exits 0 cleanly.
	const allowed = runCheck({
		baseCfg: enforceCfg,
		headCfg: enforceCfg,
		headFiles: { 'README.md': '# Updated\n', 'docs/guide.md': '# Guide\n', 'docs/rule-map.json': '{}\n' },
		recOver: metaItem(['README.md', 'CHANGELOG.md', 'VERSION', 'docs/rule-map.json', 'docs/guide.md']),
	});
	assert.equal(allowed.status, 0, `valid 2.2.0 allowed metadata-only must exit 0: ${allowed.stdout}${allowed.stderr}`);

	// 2. R11-F1: base without buildRecordParity (v2.1.2 compat) passes when no none: metadata-only claim is made.
	const v212BaseClean = runCheck({
		baseCfg: { ownerName: 'Max' },
		headCfg: shadowCfg,
		headFiles: { 'README.md': '# Updated\n' },
		recOver: {},
	});
	assert.equal(v212BaseClean.status, 0, `2.2.0 without metadata-only over v2.1.2 base must exit 0: ${v212BaseClean.stdout}${v212BaseClean.stderr}`);

	// 3. R11-F1: base without buildRecordParity fails closed when none: metadata-only is claimed.
	const v212BaseMeta = runCheck({
		baseCfg: { ownerName: 'Max' },
		headCfg: enforceCfg,
		headFiles: { 'README.md': '# Updated\n' },
		recOver: metaItem(['README.md']),
	});
	assert.equal(v212BaseMeta.status, 1, 'metadata-only over base without buildRecordParity must fail closed');
	assert.match(v212BaseMeta.stderr, /the kit\.config\.json at main has no whole buildRecordParity/); // pin: 1
	assert.match(v212BaseMeta.stderr, /"none: metadata-only" is accepted only from 2\.2\.0 with buildRecordParity\.mode enforce and rollback false/); // pin: 1

	// 4. Base shadow / head enforce cannot self-enable metadata-only.
	const selfEnable = runCheck({
		baseCfg: shadowCfg,
		headCfg: enforceCfg,
		headFiles: { 'README.md': '# Updated\n' },
		recOver: metaItem(['README.md']),
	});
	assert.equal(selfEnable.status, 1, 'base shadow / head enforce must refuse metadata-only');
	assert.match(selfEnable.stderr, /"none: metadata-only" is accepted only from 2\.2\.0 with buildRecordParity\.mode enforce and rollback false/); // pin: 1

	// 5. rollback: true in kit.config.json and local git-common rollback file both refuse metadata-only with exact text.
	const cfgRollback = runCheck({
		baseCfg: enforceCfg,
		headCfg: rollbackCfg,
		headFiles: { 'README.md': '# Updated\n' },
		recOver: metaItem(['README.md']),
	});
	assert.equal(cfgRollback.status, 1, 'rollback: true in kit.config.json must refuse metadata-only');
	assert.match(cfgRollback.stderr, /"none: metadata-only" is accepted only from 2\.2\.0 with buildRecordParity\.mode enforce and rollback false/); // pin: 1

	const fileRollback = runCheck({
		baseCfg: enforceCfg,
		headCfg: enforceCfg,
		headFiles: { 'README.md': '# Updated\n' },
		recOver: metaItem(['README.md']),
		localRollback: JSON.stringify({ rollback: true }),
	});
	assert.equal(fileRollback.status, 1, 'local git-common rollback: true must refuse metadata-only');
	assert.match(fileRollback.stderr, /"none: metadata-only" is accepted only from 2\.2\.0 with buildRecordParity\.mode enforce and rollback false/); // pin: 1

	// 6. Rename from code file into docs/ is rejected.
	const renamed = runCheck({
		baseCfg: enforceCfg,
		headCfg: enforceCfg,
		preFiles: { 'scripts/helper.mjs': 'export const ok = 1;\n' },
		renameFrom: { from: 'scripts/helper.mjs', to: 'docs/guide.md' },
		recOver: metaItem(['docs/guide.md']),
	});
	assert.equal(renamed.status, 1, 'rename from code into docs/ must refuse metadata-only');
	assert.match(renamed.stderr, /is a rename with scripts\/helper\.mjs, which is not in META_ONLY_ALLOW/); // pin: 1
});

// why: catches metadata-only bypasses via docs/CLAUDE.local.md, code paths hidden in item.evidence, empty or out-of-range fix commits, and failed git-common-dir
test('RETRO-G1 rejects docs/CLAUDE.local.md, code in item.evidence behind VERSION/CHANGELOG.md, empty or out-of-range fix commits, and non-git rollback fail-closed', () => {
	const SHA = 'b'.repeat(40);
	const chartUrl = `https://github.com/o/r/raw/${SHA}/docs/visuals/feat/flow/stalls.png`;
	const valid220 = (over = {}) => ({
		...record(),
		version: '2.2.0',
		date: '2026-12-14',
		level: 'minor',
		area: 'Speed',
		title: 'feat: speed and flow parity',
		buildTitle: 'Speed And Flow',
		brand: 'Bedrock',
		valueCard: true,
		limits: 'One known limit.',
		items: [
			{ id: 'M1', kind: 'changed', text: 'Updated metadata docs.', evidence: 'README.md', files: ['README.md'], tests: 'none: metadata-only', where: 'docs', before: 'old docs', after: 'new docs', reach: 'projects' },
		],
		sweep: {
			tier: 'Feature',
			commit: 'abc1234',
			dimensions: ['Privacy', 'Supply chain', 'Legal', 'Code security', 'Gaps, scaling, test value', 'Alignment'].map((name) => ({ name, result: 'clean' })),
			findings: { critical: 0, high: 0, medium: 0, low: 0 },
			fixes: [],
		},
		tests: { before: 0, after: 0 },
		card: {
			brief: 'Builds keep moving with clear parity rules. Release checks stay strict without slowing down.',
			areas: [
				{ title: 'Parity check', what: 'Metadata items follow the allow list.', why: 'Code changes always carry tests.', before: 'manual checks', after: 'checked by script' },
			],
			metrics: [
				{ name: 'Stalled builds per week', before: 4, after: 1, unit: 'builds', basis: 'measured', source: 'ledger rows at abc1234' },
			],
			visuals: [{ alt: 'Chart: stalled builds per week, 4 to 1', src: chartUrl, look: 'the after bar sits under the budget line' }],
		},
		release: {
			brand: 'Bedrock',
			headline: 'Release checks now match the build record in every gate so metadata updates stay clean while code changes always keep their tests.',
			visualCaption: 'The chart shows stalled builds per week before and after the parity gate, with the budget line marked.',
			items: [
				'Release notes are audited automatically during the build record check.',
				'Test counts are measured directly from merge-base and head commits.',
				'Metadata-only claims are limited to the allow list when enforce mode is active.',
			],
			safety: 'Upgrade with install user, then install project in each project. Rollback is one revert of the merge commit, and the local rollback file turns enforce off.',
		},
		...over,
	});
	const enforceCfg = { buildRecordParity: { mode: 'enforce', rollback: false } };
	const setupRepo = () => {
		const dir = kitTemp.makeTemp('retro-g1-hardening-');
		const git = (...a) => {
			const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
			assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
			return r.stdout.trim();
		};
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify(enforceCfg) + '\n');
		fs.writeFileSync(path.join(dir, 'README.md'), '# Base\n');
		git('init', '-q', '-b', 'main');
		git('add', '.');
		git('commit', '-qm', 'base');
		const baseSha = git('rev-parse', 'HEAD');
		git('checkout', '-qb', 'feat/hardening');
		return { dir, git, baseSha };
	};
	const run = (dir) => {
		const { CI: _ci, ...env } = process.env;
		return spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
			cwd: dir,
			encoding: 'utf8',
			env: { ...env, PR_BASE: 'main', PR_HEAD: 'HEAD', KIT_RECORD_ROOT: dir },
		});
	};

	// 1. R2-F2: docs/CLAUDE.local.md is excluded from META_ONLY_ALLOW.
	{
		const { dir, git } = setupRepo();
		fs.writeFileSync(path.join(dir, 'docs', 'CLAUDE.local.md'), '# local\n');
		const rec = valid220({
			items: [{ id: 'M1', kind: 'changed', text: 'Updated local doc.', evidence: 'docs/CLAUDE.local.md', files: ['docs/CLAUDE.local.md'], tests: 'none: metadata-only', where: 'docs', before: 'old', after: 'new', reach: 'projects' }],
		});
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.json'), JSON.stringify(rec, null, 2) + '\n');
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + changelog(rec) + '\n');
		git('add', '.');
		git('commit', '-qm', 'claude local');
		const res = run(dir);
		assert.equal(res.status, 1, 'docs/CLAUDE.local.md must be refused for metadata-only');
		assert.match(res.stderr, /docs\/CLAUDE\.local\.md is not in META_ONLY_ALLOW/); // pin: 1
	}

	// 2. R2-F2: boilerplate VERSION/CHANGELOG.md in files cannot hide code path in item.evidence.
	{
		const { dir, git } = setupRepo();
		fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'scripts', 'helper.mjs'), 'export const x = 1;\n');
		const rec = valid220({
			items: [{ id: 'M1', kind: 'changed', text: 'Updated helper.', evidence: 'scripts/helper.mjs', files: ['VERSION', 'CHANGELOG.md'], tests: 'none: metadata-only', where: 'scripts', before: 'old', after: 'new', reach: 'projects' }],
		});
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.json'), JSON.stringify(rec, null, 2) + '\n');
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + changelog(rec) + '\n');
		git('add', '.');
		git('commit', '-qm', 'hidden code');
		const res = run(dir);
		assert.equal(res.status, 1, 'code in item.evidence behind VERSION/CHANGELOG.md must be refused');
		assert.match(res.stderr, /its evidence names scripts\/helper\.mjs, which is not in META_ONLY_ALLOW/); // pin: 1
	}

	// 3. R2-F3: empty fix commit and out-of-range base commit are both rejected.
	{
		const { dir, git, baseSha } = setupRepo();
		git('commit', '--allow-empty', '-qm', 'empty fix');
		const emptySha = git('rev-parse', 'HEAD').slice(0, 7);
		const rec = valid220({
			items: [{ id: 'M1', kind: 'changed', text: 'Updated readme.', evidence: 'README.md', where: 'docs', before: 'old', after: 'new', reach: 'projects' }],
			sweep: {
				tier: 'Feature',
				commit: emptySha,
				dimensions: ['Privacy', 'Supply chain', 'Legal', 'Code security', 'Gaps, scaling, test value', 'Alignment'].map((name) => ({ name, result: 'clean' })),
				findings: { critical: 0, high: 0, medium: 0, low: 2 },
				fixes: [
					{ id: 'F1', severity: 'low', text: 'empty fix row', commit: emptySha, test: 'none: metadata-only' },
					{ id: 'F2', severity: 'low', text: 'old base fix row', commit: baseSha.slice(0, 7), test: 'none: metadata-only' },
				],
			},
		});
		fs.writeFileSync(path.join(dir, 'README.md'), '# Updated\n');
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.2.0.json'), JSON.stringify(rec, null, 2) + '\n');
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + changelog(rec) + '\n');
		git('add', '.');
		git('commit', '-qm', 'head');
		const res = run(dir);
		assert.equal(res.status, 1, 'empty and out-of-range fix commits must be refused');
		assert.match(res.stderr, /fix F1 commit .* changes no files/);
		assert.match(res.stderr, /fix F2 commit .* is not in main\.\.HEAD/);
	}

	// 4. R12-F4: rollbackState fails closed when git-common-dir fails (non-git folder).
	{
		const nonGit = kitTemp.makeTemp('retro-g1-nongit-');
		fs.writeFileSync(path.join(nonGit, 'kit.config.json'), JSON.stringify(enforceCfg) + '\n');
		const found = problems(valid220(), { root: nonGit }).join('\n');
		assert.match(found, /"none: metadata-only" is accepted only from 2\.2\.0 with buildRecordParity\.mode enforce and rollback false/); // pin: 1
	}
});

// why: catches PR Body v4 gates from 2.3.0 onward across build-record, pr-body-audit twins, and release-notes audit twins in code-constant shadow mode
test('PR Body v4 gates enforce fresh visuals, folded receipts, gain coverage, public readability, patch exemptions, and twin parity', async () => {
	const mod = await import('../scripts/build-record.mjs');
	assert.equal(mod.PR_BODY_V4_GATE_MODE, 'shadow', 'ships in code-constant shadow mode');
	assert.equal(typeof mod.v4GateProblems, 'function', 'exports v4GateProblems');

	// Twin parity checks.
	assert.equal(
		fs.readFileSync(path.resolve('project/.claude/pr-body-audit.mjs'), 'utf8'),
		fs.readFileSync(path.resolve('user/kit-tools/audits/pr-body-audit.mjs'), 'utf8'),
		'pr-body-audit.mjs twins stay byte-identical',
	);
	assert.equal(
		fs.readFileSync(path.resolve('user/skills/release-notes/audit.mjs'), 'utf8'),
		fs.readFileSync(path.resolve('project/.agents/skills/release-notes/audit.mjs'), 'utf8'),
		'release-notes/audit.mjs twins stay byte-identical',
	);

	const sha40 = 'a'.repeat(40);
	const makeV4Rec = (overrides = {}) => ({
		version: '2.3.0',
		date: '2026-12-14',
		level: 'minor',
		buildTitle: 'Warm Lane Flow',
		brand: 'Bedrock',
		area: 'Release flow',
		title: 'feat: warm lane pipelining flow',
		headline: 'Faster release validation with cleaner public summaries.',
		lockedItems: ['item-alpha', 'item-beta'],
		items: [
			{ id: 'item-alpha', kind: 'added', reach: 'kit', text: 'Fresh visual checks catch reused diagrams before merge.', evidence: 'scripts/build-record.mjs', where: 'visuals', before: 'old images reused', after: 'fresh release images required', test: 'tests/build-record.test.mjs::a' },
			{ id: 'item-beta', kind: 'changed', reach: 'projects', text: 'Public summaries stay readable without internal tracking codes.', evidence: 'project/.claude/pr-body-audit.mjs', test: 'tests/build-record.test.mjs::b' },
		],
		card: {
			brief: 'Release checks now catch reused visuals and internal jargon early. Reviewers read clear outcomes while machine receipts stay folded below.',
			areas: [
				{
					title: 'Fresh release visuals',
					what: 'Checks reject recycled charts and require a new diagram per release.',
					why: 'Reviewers should see the actual change for this release rather than stale pictures.',
					before: 'Old diagrams could be reused across unrelated releases.',
					after: 'Every release must ship its own fresh diagram in the diff.',
					impact: 'Prevents stale charts from misleading reviewers.',
					itemIds: ['item-alpha'],
				},
				{
					title: 'Readable public summaries',
					what: 'Keeps internal ticket codes out of human review sections and release notes.',
					why: 'Public notes should explain real user outcomes in plain language.',
					before: 'Internal tracking identifiers leaked into public summaries.',
					after: 'Internal identifiers stay inside folded machine receipts only.',
					impact: 'Makes release notes clear for every reader.',
					itemIds: ['item-beta'],
				},
			],
			metrics: [
				{ name: 'Stale visual reuse', basis: 'modeled', before: 4, after: 0, unit: 'cases', source: 'release corpus check', itemIds: ['item-alpha'] },
			],
			noMetricItems: [
				{ id: 'item-beta', category: 'guard', reason: 'Readability guard enforces plain public wording rather than a numeric speed gain.' },
			],
			visuals: [
				{ alt: 'Chart: stale visual reuse 4 to 0 cases', src: `https://github.com/o/r/raw/${sha40}/docs/visuals/v2.3.0-flow.svg`, look: 'Shows stale reuse dropping to zero for the new release.' },
			],
		},
		release: {
			brand: 'Bedrock',
			headline: 'Cleaner release verification with fresh visuals and plain public summaries.',
			visualCaption: 'Fresh release charts replace recycled diagrams across the release flow.',
			items: [
				'Release verification now requires fresh diagrams added in the current pull request.',
				'Public review sections and release notes stay free of internal tracking codes.',
			],
			safety: 'Run install user first, then install project in each repository. Roll back with kit.config.json cardFormat value.',
		},
		decisions: [{ decision: 'Folded receipts', why: 'keeps human review clean while preserving machine traceability' }],
		verification: ['All checks passed in local verification.'],
		sweep: {
			tier: 'Feature',
			commit: 'abc1234',
			dimensions: ['Privacy', 'Supply chain', 'Legal', 'Code security', 'Gaps, scaling, test value', 'Alignment'].map((name) => ({ name, result: 'clean' })),
			findings: { critical: 0, high: 0, medium: 0, low: 0 },
			fixes: [],
		},
		tests: { before: 10, after: 12 },
		...overrides,
	});

	// Build a real temp git repo for L1.1 diff and prior visual SHA-256 checks.
	const dir = kitTemp.makeTemp('v4-gates-');
	const git = (...a) => {
		const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim();
	};
	git('init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'docs', 'visuals'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ brand: 'Bedrock', cardFormat: 'dual', buildRecordParity: { mode: 'shadow', rollback: false } }) + '\n');
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.1\n');
	fs.writeFileSync(path.join(dir, 'docs', 'visuals', 'readme-loop.svg'), '<svg>readme-loop</svg>\n');
	fs.writeFileSync(path.join(dir, 'docs', 'visuals', 'v2.2.0-old.svg'), '<svg>old-v220</svg>\n');
	git('add', '.');
	git('commit', '-qm', 'base');
	const baseSha = git('rev-parse', 'HEAD');

	fs.writeFileSync(path.join(dir, 'VERSION'), '2.3.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'visuals', 'v2.3.0-flow.svg'), '<svg>fresh-v230-flow</svg>\n');
	fs.writeFileSync(path.join(dir, 'docs', 'visuals', 'v2.3.0-dup.svg'), '<svg>old-v220</svg>\n');
	git('add', '.');
	git('commit', '-qm', 'add v2.3.0 visuals');

	// Clean 2.3.0 record passes v4GateProblems with 0 faults and renders folded Machine receipts (0 - Covers: above End Human Review).
	const good = makeV4Rec();
	assert.deepEqual(mod.v4GateProblems(good, { root: dir, base: baseSha }), [], 'valid 2.3.0 record has 0 v4 faults');
	// why: R14-F2 a comma in a lockedItems id is refused, since the Covers writer and the comma-splitting audit reader would disagree on it
	const commaId = makeV4Rec({ lockedItems: ['item-alpha', 'item-beta', 'gamma,delta'] });
	assert.match(mod.v4GateProblems(commaId, { root: dir, base: baseSha }).join('\n'), /lockedItems\[2\].*commas/, 'comma in a lockedItems id is a fault');
	// why: R14-F1 padding lockedItems with duplicates must not raise the area cap above the distinct-id cap of 5
	const padded = makeV4Rec({ lockedItems: ['item-alpha', 'item-beta', ...Array.from({ length: 12 }, () => 'item-alpha')] });
	padded.card = { ...padded.card, areas: Array.from({ length: 6 }, (_, i) => ({ ...padded.card.areas[i % 2] })) };
	assert.match(mod.problems(padded, { root: dir, base: baseSha }).join('\n'), /areas is not a list of 1 to 5 sections/, 'duplicate padding cannot raise the area cap');
	const rendered = mod.prBody(good, { root: dir });
	const [aboveFold, belowFold] = rendered.split('**End Human Review**');
	assert.doesNotMatch(aboveFold, /^- Covers:/m, 'no - Covers: above End Human Review');
	assert.match(belowFold, /#### Machine receipts/, 'folded Catch-up record contains #### Machine receipts');
	assert.match(belowFold, /- Covers: `item-alpha`/, 'Machine receipts lists covered item IDs');
	assert.match(aboveFold, /- Impact: Prevents stale charts/, 'areas render - Impact: above fold');

	// Patch semver (2.3.1) without card is exempt from L1.1..L1.3; 2.3.0 with level:"patch" is NOT exempt.
	const patchNoCard = makeV4Rec({ version: '2.3.1', level: 'patch' });
	delete patchNoCard.card;
	delete patchNoCard.lockedItems;
	assert.deepEqual(mod.v4GateProblems(patchNoCard, { root: dir, base: baseSha }), [], 'patch semver without card exempt from L1.1..L1.3');
	const fakePatch230 = makeV4Rec({ version: '2.3.0', level: 'patch' });
	delete fakePatch230.lockedItems;
	assert.match(mod.v4GateProblems(fakePatch230, { root: dir, base: baseSha }).join('\n'), /lockedItems/i, '2.3.0 with level:patch is NOT patch-exempt');

	// Patch semver (2.3.1) with internal ID in release notes STILL triggers L1.4!
	const patchLeak = makeV4Rec({ version: '2.3.1', level: 'patch' });
	delete patchLeak.card;
	delete patchLeak.lockedItems;
	patchLeak.release.items = ['Fixes regression tracked in EVT-0422 for release verification users.'];
	assert.match(mod.v4GateProblems(patchLeak, { root: dir, base: baseSha }).join('\n'), /EVT-0422|internal/i, 'L1.4 bans internal IDs in patch release notes');

	// L1.1: bans readme-* and prior visual SHA-256 duplicate; absent CI diff fails closed.
	const badReadme = makeV4Rec();
	badReadme.card.visuals = [{ alt: 'Chart: loop 1 to 2 cases', src: `https://github.com/o/r/raw/${sha40}/docs/visuals/readme-loop.svg`, look: 'Recycled readme chart.' }];
	assert.match(mod.v4GateProblems(badReadme, { root: dir, base: baseSha }).join('\n'), /readme-|v2\.3\.0/i);
	const badDupSha = makeV4Rec();
	badDupSha.card.visuals = [{ alt: 'Chart: dup 1 to 2 cases', src: `https://github.com/o/r/raw/${sha40}/docs/visuals/v2.3.0-dup.svg`, look: 'Copied bytes of prior visual.' }];
	assert.match(mod.v4GateProblems(badDupSha, { root: dir, base: baseSha }).join('\n'), /SHA-256|duplicate|prior/i);
	assert.match(mod.v4GateProblems(good, { root: dir, base: undefined, env: { CI: 'true' } }).join('\n'), /diff|PR_BASE/i, 'absent CI diff fails closed');

	// L1.3: >50% non-metric requires allNonMetricJustification; renders **Non-metric scope:** above + - No-metric: below.
	const allNoMetric = makeV4Rec();
	allNoMetric.card.metrics = [];
	allNoMetric.card.noMetricItems = [
		{ id: 'item-alpha', category: 'guard', reason: 'Guard stops stale visuals from being merged across releases.' },
		{ id: 'item-beta', category: 'docs-only', reason: 'Readability policy ensures public notes explain outcomes clearly.' },
	];
	assert.match(mod.v4GateProblems(allNoMetric, { root: dir, base: baseSha }).join('\n'), /allNonMetricJustification/i);
	allNoMetric.card.allNonMetricJustification = 'This release delivers safety guards and readability checks with no runtime benchmark target.';
	assert.deepEqual(mod.v4GateProblems(allNoMetric, { root: dir, base: baseSha }), [], 'valid allNonMetricJustification passes');
	const renderedNoMetric = mod.prBody(allNoMetric, { root: dir });
	assert.match(renderedNoMetric.split('**End Human Review**')[0], /\*\*Non-metric scope:\*\*/, 'renders Non-metric scope above fold');
	assert.match(renderedNoMetric.split('**End Human Review**')[1], /- No-metric:/, 'renders - No-metric: below fold');

	// L1.4: bans internal IDs above fold (incl. HTML entity) and script paths in non-patch notes; allows IDs in JSON & folded Catch-up record.
	const idLeak = makeV4Rec();
	idLeak.card.areas[0].what = 'Implements RETRO-G7 fresh diagram checks for releases.';
	assert.match(mod.v4GateProblems(idLeak, { root: dir, base: baseSha }).join('\n'), /RETRO-G7|internal/i);
	const scriptLeak = makeV4Rec();
	scriptLeak.release.items = ['Updated scripts/build-record.mjs to validate fresh diagrams in pull requests.'];
	assert.match(mod.v4GateProblems(scriptLeak, { root: dir, base: baseSha }).join('\n'), /script path/i);
	const jsonOnlyIds = makeV4Rec();
	jsonOnlyIds.lockedItems = ['EVT-0422', 'RETRO-G7'];
	jsonOnlyIds.items[0].id = 'EVT-0422';
	jsonOnlyIds.items[1].id = 'RETRO-G7';
	jsonOnlyIds.card.areas[0].itemIds = ['EVT-0422'];
	jsonOnlyIds.card.areas[1].itemIds = ['RETRO-G7'];
	jsonOnlyIds.card.metrics[0].itemIds = ['EVT-0422'];
	jsonOnlyIds.card.noMetricItems[0].id = 'RETRO-G7';
	assert.deepEqual(mod.v4GateProblems(jsonOnlyIds, { root: dir, base: baseSha }), [], 'internal IDs in JSON metadata and folded receipts pass with 0 FP');

	// pr-body-audit.mjs: shadow exits 0 with SHADOW on internal ID leak above fold; --v4-enforce exits 1 with FAIL.
	const bodyFile = path.join(dir, 'pr-body.md');
	fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.3.0.json'), JSON.stringify(idLeak, null, 2) + '\n');
	fs.writeFileSync(bodyFile, mod.prBody(idLeak, { root: dir }));
	const auditShadow = spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), bodyFile, 'feat: warm lane pipelining flow'], {
		cwd: dir, encoding: 'utf8', env: { ...process.env, PR_BASE: baseSha },
	});
	assert.equal(auditShadow.status, 0, `pr-body-audit shadow must exit 0:\n${auditShadow.stdout}${auditShadow.stderr}`);
	assert.match(auditShadow.stdout, /SHADOW/, 'pr-body-audit shadow prints SHADOW observation');
	const auditEnforce = spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), '--v4-enforce', bodyFile, 'feat: warm lane pipelining flow'], {
		cwd: dir, encoding: 'utf8', env: { ...process.env, PR_BASE: baseSha },
	});
	assert.equal(auditEnforce.status, 1, `pr-body-audit --v4-enforce must exit 1:\n${auditEnforce.stdout}`);
	assert.match(auditEnforce.stdout, /FAIL.*internal|RETRO-G7/i);

	// release-notes/audit.mjs: catches HTML-encoded internal ID in patch release notes in --v4-enforce, observes in shadow.
	const notesFile = path.join(dir, 'notes-2.3.1.md');
	fs.writeFileSync(notesFile, '# Bedrock v2.3.1\n\nFixes &#69;VT-0422 in release verification.\n');
	const rnShadow = spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), notesFile, '2.3.1'], { cwd: dir, encoding: 'utf8' });
	assert.equal(rnShadow.status, 0, `release-notes audit shadow exits 0:\n${rnShadow.stdout}${rnShadow.stderr}`);
	assert.match(rnShadow.stderr, /SHADOW/, 'release-notes audit shadow logs SHADOW on stderr');
	const rnEnforce = spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), '--v4-enforce', notesFile, '2.3.1'], { cwd: dir, encoding: 'utf8' });
	assert.equal(rnEnforce.status, 1, `release-notes audit --v4-enforce exits 1 on encoded internal ID:\n${rnEnforce.stdout}`);
	assert.match(rnEnforce.stdout, /internal/i);

	// Rollback: CI ignores local rollback latch; kit.config.json cardFormat:"value" is the ONLY CI rollback (rec.cardFormat is ignored on >= 2.3.0).
	const latchPath = path.join(dir, '.git', 'evt-0422-pr-body-v4-rollback.json');
	fs.writeFileSync(latchPath, JSON.stringify({ rollback: true }) + '\n');
	assert.equal(mod.v4GateProblems(idLeak, { root: dir, base: baseSha, env: {} }).length, 0, 'local latch rolls back outside CI');
	assert.ok(mod.v4GateProblems(idLeak, { root: dir, base: baseSha, env: { CI: 'true' } }).length > 0, 'CI ignores local rollback latch');
	assert.ok(mod.v4GateProblems({ ...idLeak, cardFormat: 'value' }, { root: dir, base: baseSha, env: { CI: 'true' } }).length > 0, 'rec.cardFormat:value cannot disable v4 gates on >= 2.3.0');
	fs.unlinkSync(latchPath);

	// CLI check path emits SHADOW lines to stderr when v4 shadow hits occur.
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.3.0\n');
	fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${mod.changelog(idLeak, { root: dir })}`);
	const cliShadow = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
		cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir, PR_BASE: baseSha },
	});
	assert.match(cliShadow.stderr, /SHADOW L1\./, 'CLI check surfaces v4 shadow hits on stderr');

	// kit.config.json cardFormat:"value" rolls back v4 gates in CI.
	const cfgPath = path.join(dir, 'kit.config.json');
	fs.writeFileSync(cfgPath, JSON.stringify({ cardFormat: 'value' }) + '\n');
	assert.equal(mod.v4GateProblems(idLeak, { root: dir, base: baseSha, env: { CI: 'true' } }).length, 0, 'kit.config.json cardFormat:value rolls back in CI');
	fs.unlinkSync(cfgPath);
});

const evt0452Record = (version, metrics) => {
	const sha = 'c'.repeat(40);
	return {
		...record(),
		version,
		date: '2026-12-15',
		level: 'patch',
		area: 'Metrics',
		title: 'fix: clean up pull request metrics',
		buildTitle: 'PR Metrics Cleanup',
		brand: 'Bedrock',
		valueCard: true,
		limits: 'One known limit.',
		items: record().items.map((it) => ({ ...it, reach: 'projects' })),
		card: {
			brief: 'Pull request metrics drop ASCII bars and unchanged rows. Recall pass scores stay in safety checks only.',
			areas: [
				{
					title: 'Barless PR metrics',
					what: 'Drops ASCII bars and flat rows from pull request metric lines.',
					why: 'Readers scan plain numbers and deltas without visual clutter.',
					before: 'Metric lines carried ten-cell ASCII bars and zero-change rows.',
					after: 'Metric lines show plain numbers, deltas, direction and receipts.',
				},
			],
			...(metrics === undefined ? {} : { metrics }),
			visuals: [
				{
					alt: 'Chart: pull request metric readability before and after',
					src: `https://github.com/o/r/raw/${sha}/docs/visuals/fix/metrics/clean.png`,
					look: 'Shows plain metric rows without ASCII bars.',
				},
			],
		},
		release: {
			brand: 'Bedrock',
			headline: 'Pull request metric rows now omit ASCII bars, unchanged numbers and recall pass scores.',
			visualCaption: 'The chart shows barless metric lines after the cleanup.',
			items: ['Pull request metric lines show plain numbers, deltas and receipts without ASCII bars.'],
			safety: 'Upgrade with install user, then install project. Rollback is one revert of the merge commit.',
		},
	};
};

// why: guards rule:post-merge-check (EVT-0452 C1 drops ASCII bars from PR-body metric lines, removes unused barOf, and rejects injected bars in pr-body-audit while keeping [--dry-run] exempt)
test('U7 EVT-0452 C1: barless metricLine, no barOf export, and pr-body-audit rejects ASCII bars while exempting [--dry-run]', async () => {
	const mod = await import('../scripts/build-record.mjs');
	assert.equal(mod.barOf, undefined, 'unused barOf export is removed');
	const rec = evt0452Record('2.3.1', [
		{ name: 'Recall gate latency', before: 42, after: 12, unit: 's', basis: 'measured', source: 'timing receipt' },
		{ name: 'Read time', before: 47, after: 30, unit: 's', basis: 'modeled', source: 'reading model' },
	]);
	assert.deepEqual(problems(rec), []);
	const body = prBody(rec);
	assert.doesNotMatch(body, /\[[#.]{10}\]/, 'rendered PR body contains zero 10-cell ASCII bars');
	assert.ok(body.includes('- **Recall gate latency:** 42 to 12 s (-30 s, down; measured: timing receipt)'), 'barless measured metric line matches spec'); // pin: 1 (barless metric format spec)
	const dir = kitTemp.makeTemp('evt0452-');
	fs.writeFileSync(path.join(dir, 'VERSION'), `${rec.version}\n`);
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'builds', `${rec.version}.json`), `${JSON.stringify(rec, null, 2)}\n`);
	const audit = (text) => {
		const bf = path.join(dir, 'body.md');
		fs.writeFileSync(bf, text);
		return spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), bf, rec.title], { cwd: dir, encoding: 'utf8' });
	};
	assert.equal(audit(body).status, 0, audit(body).stdout + audit(body).stderr);
	assert.ok(body.includes('One known limit.'), 'rendered body contains limits line before replacement');
	const withFlag = body.replace('One known limit.', 'One known limit (`scripts/kit.mjs [--dry-run]`).');
	assert.equal(audit(withFlag).status, 0, audit(withFlag).stdout + audit(withFlag).stderr);
	const withInjectedBar = body.replace('42 to 12 s', '[###.......] 42 to 12 s');
	assert.notEqual(audit(withInjectedBar).status, 0, 'pr-body-audit rejects injected ASCII bar on measured metric');
	assert.ok(
		fs.readFileSync(path.resolve('project/.claude/pr-body-audit.mjs')).equals(
			fs.readFileSync(path.resolve('user/kit-tools/audits/pr-body-audit.mjs')),
		),
		'pr-body-audit.mjs twin pair must remain byte-identical',
	);
	assert.ok(
		fs.readFileSync(path.resolve('user/skills/pr-body/SKILL.md')).equals(
			fs.readFileSync(path.resolve('project/.agents/skills/pr-body/SKILL.md')),
		),
		'pr-body SKILL.md twin pair must remain byte-identical',
	);
	assert.doesNotMatch(fs.readFileSync(path.resolve('user/skills/pr-body/SKILL.md'), 'utf8'), /\[###\.\.\.\.\.\.\.\]/, 'SKILL.md drops 10-cell bar doc');
});

// why: catches EVT-0452 C2 flat (before === after) metrics leaking into >= 2.3.0 PR bodies while preserving 2.1.0..2.2.1 historical compatibility
test('U7 EVT-0452 C2: rejects and omits flat metrics on >= 2.3.0 while preserving 2.1.0..2.2.1 compatibility', () => {
	const flatNum = evt0452Record('2.3.0', [
		{ name: 'Warm latency', before: 12, after: 12, unit: 's', basis: 'measured', source: 'timing receipt' },
	]);
	assert.match(problems(flatNum).join('\n'), /flat|before equals after|unchanged/i, '2.3.0 rejects numeric flat metric');
	const flatStr = evt0452Record('2.3.1', [
		{ name: 'Spawn cap', before: 'none', after: ' None ', unit: '', basis: 'code', source: 'quota.mjs' },
	]);
	assert.match(problems(flatStr).join('\n'), /flat|before equals after|unchanged/i, '2.3.1 rejects trimmed case-insensitive string flat metric');
	const mixed = evt0452Record('2.3.1', [
		{ name: 'Warm latency', before: 12, after: 12, unit: 's', basis: 'measured', source: 'timing receipt' },
		{ name: 'Cold latency', before: 42, after: 12, unit: 's', basis: 'measured', source: 'timing receipt' },
	]);
	const mixedBody = prBody(mixed);
	assert.ok(!mixedBody.includes('Warm latency'), 'dualBody filters out flat metric rows');
	assert.ok(!mixedBody.includes(', flat;'), 'metricLine never emits flat direction');
	assert.ok(mixedBody.includes('Cold latency'), 'dualBody keeps changed metric rows');
	for (const histVer of ['2.1.0', '2.2.1']) {
		const hist = evt0452Record(histVer, [
			{ name: 'Warm latency', before: 12, after: 12, unit: 's', basis: 'measured', source: 'timing receipt' },
			{ name: 'Spawn cap', before: 'none', after: 'none', unit: '', basis: 'code', source: 'quota.mjs' },
		]);
		assert.deepEqual(problems(hist), [], `${histVer} historical record allows flat metrics`);
	}
});

// why: guards rule:post-merge-check (EVT-0452 C3 keeps recall pass scores out of card.metrics on >= 2.3.0, allows non-score recall metrics, omits empty card.metrics, and preserves 2.1.0..2.2.1)
test('U7 EVT-0452 C3: rejects recall pass scores in card.metrics on >= 2.3.0, allows Recall gate latency, omits empty metrics, and preserves 2.1.0..2.2.1', () => {
	const badRecallMetrics = [
		{ name: 'Wording recall', before: 28, after: 29, unit: 'of 29', basis: 'measured', source: 'recall-scores.md v231' },
		{ name: 'Behaviour recall', before: 16, after: 17, unit: 'of 17', basis: 'measured', source: 'recall scores record' },
		{ name: 'Behavior recall', before: 16, after: 17, unit: 'of 17', basis: 'measured', source: 'gate run' },
		{ name: 'Recall gate', before: 28, after: 29, unit: 'of 29', basis: 'measured', source: 'gate run' },
		{ name: 'Recall gate', before: 28, after: 29, unit: '', basis: 'measured', source: 'recall-scores.md' },
		{ name: 'Recall pass rate', before: 27, after: 29, unit: '', basis: 'measured', source: 'gate run' },
	];
	for (const m of badRecallMetrics) {
		const rec = evt0452Record('2.3.0', [m]);
		assert.match(problems(rec).join('\n'), /recall/i, `2.3.0 rejects recall score metric: ${m.name} (${m.unit} / ${m.source})`);
	}
	const okRecallLatency = evt0452Record('2.3.1', [
		{ name: 'Recall gate latency', before: 42, after: 12, unit: 's', basis: 'measured', source: 'timing receipt' },
		{ name: 'Recall gate latency', before: 42, after: 12, unit: 's', basis: 'measured', source: 'docs/evals/results/recall-scores.md' },
	]);
	assert.deepEqual(problems(okRecallLatency), [], 'non-score Recall gate latency metric is allowed');
	for (const emptyMetrics of [undefined, [], [{ name: 'Flat', before: 5, after: 5, unit: 's', basis: 'measured', source: 'r' }]]) {
		const body = prBody(evt0452Record('2.3.1', emptyMetrics));
		assert.doesNotMatch(body, /\n\n\n### 1\./, 'empty or filtered card.metrics omits metrics block and extra blank line');
		if (emptyMetrics !== undefined && emptyMetrics.length === 0) {
			assert.deepEqual(problems(evt0452Record('2.3.1', emptyMetrics)), [], 'empty card.metrics array passes');
		}
		if (emptyMetrics === undefined) {
			assert.deepEqual(problems(evt0452Record('2.3.1', undefined)), [], 'undefined card.metrics passes');
		}
	}
	for (const histVer of ['2.2.0', '2.2.1']) {
		const hist = evt0452Record(histVer, [
			{ name: 'Wording recall', before: 28, after: 29, unit: 'of 29', basis: 'measured', source: 'recall-scores.md v220r1' },
		]);
		assert.deepEqual(problems(hist), [], `${histVer} historical record allows Wording recall in card.metrics`);
	}
});

// why: catches non-score Recall gate latency metrics being rejected when their source cites recall-scores.md
test('U7 EVT-0452 R1: allows non-score Recall gate latency metric whose source cites recall-scores.md', () => {
	const rec = evt0452Record('2.3.1', [
		{ name: 'Recall gate latency', before: 42, after: 12, unit: 's', basis: 'measured', source: 'docs/evals/results/recall-scores.md' },
	]);
	assert.deepEqual(problems(rec), [], 'non-score latency metric citing recall-scores.md must pass');
	const body = prBody(rec);
	assert.ok(body.includes('One known limit.'), 'rendered PR body contains limits line');
});

// why: catches a pure fixed or changed patch at 2.3.2 still being forced through GitHub release notes
test('EVT-0473 a pure fixed or changed 2.3.2 patch skips the release notes audit and keeps older or mixed patches', async () => {
	const write = (rec) => {
		const dir = kitTemp.makeTemp('patch-notes-');
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), `${rec.version}\n`);
		fs.writeFileSync(path.join(dir, 'kit.config.json'), `${JSON.stringify({ buildRecordParity: { mode: 'enforce', rollback: false }, brand: 'Bedrock' })}\n`);
		fs.writeFileSync(path.join(dir, 'docs', 'builds', `${rec.version}.json`), JSON.stringify(rec));
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}\n`);
		return dir;
	};
	const base = (over) => ({
		...record(),
		version: '2.3.2',
		level: 'patch',
		buildTitle: 'Quiet Patch',
		headline: 'TBD placeholder headline that fails release-notes audit.',
		items: [
			{ id: 'F1', kind: 'fixed', text: 'The row no longer drops.', evidence: 'tests/x.test.mjs', where: 'tests', before: 'dropped', after: 'kept' },
			{ id: 'C1', kind: 'changed', text: 'The note is shorter.', evidence: 'tests/y.test.mjs' },
		],
		...over,
	});
	const git = (dir, args) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
	const outOf = (rec) => {
		const dir = write(rec);
		assert.equal(git(dir, ['init', '-q', '-b', 'main']).status, 0);
		assert.equal(git(dir, ['commit', '--allow-empty', '-qm', 'fix: base']).status, 0);
		assert.equal(git(dir, ['tag', 'v2.3.1']).status, 0);
		assert.equal(git(dir, ['commit', '--allow-empty', '-qm', 'fix: quiet']).status, 0);
		const r = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir, PR_BASE: '' } });
		return `${r.stdout}${r.stderr}`;
	};
	assert.doesNotMatch(outOf(base()), /release notes audit/);
	assert.match(outOf(base({ version: '2.3.1' })), /release notes audit/);
	assert.match(outOf(base({ version: '2.4.0', level: 'minor' })), /release notes audit/);
	assert.match(outOf(base({ items: [{ id: 'S1', kind: 'security', text: 'A token was logged.', evidence: 'tests/s.test.mjs' }] })), /release notes audit/);
	assert.match(outOf(base({ items: [{ id: 'A1', kind: 'added', text: 'A new row.', evidence: 'tests/a.test.mjs' }] })), /release notes audit/);
	assert.match(outOf(base({ items: [{ id: 'R1', kind: 'removed', text: 'An old row.', evidence: 'tests/r.test.mjs' }] })), /release notes audit/);
	assert.match(outOf(base({ releaseNotes: true })), /release notes audit/);
	assert.match(outOf(base({ items: [] })), /release notes audit/);
	const br = await import('../scripts/build-record.mjs');
	assert.equal(typeof br.patchNotesSkip, 'function');
	const pure = br.patchNotesSkip(base(), { commits: ['fix: tidy the row\n\nReviewed-by: Ada\n'] });
	assert.equal(pure.skip, true);
	assert.equal(pure.skipReason, 'minor-patch-policy');
	assert.equal(br.patchNotesSkip(base(), { commits: ['fix: tidy the row\n\nBREAKING CHANGE: the row shape\n'] }).skip, false);
	assert.equal(br.patchNotesSkip(base(), { commits: ['fix: tidy the row\n\nBREAKING-CHANGE: the row shape\n'] }).skip, false);
	for (const msg of ['Breaking-Change: drops the router', 'breaking change: drops the router', 'BREAKING  CHANGE: drops the router', 'BREAKING\tCHANGE: drops the router', `BREAKING${String.fromCharCode(0x1e)}CHANGE: drops the router`]) {
		assert.equal(br.patchNotesSkip(base(), { commits: [`fix: tidy\n\n${msg}\n`] }).skip, false, msg);
	}
	for (const bad of ['2.3.0x2', '2.3.2 ', '3.0.1e0', '3..2']) {
		assert.equal(br.patchNotesSkip(base({ version: bad }), { commits: ['fix: tidy'] }).skip, false, bad);
	}
	assert.equal(br.patchNotesSkip(base(), { commits: ['fix!: tidy the row\n'] }).skip, false);
	assert.equal(br.patchNotesSkip(base({ version: '2.3.1' }), { commits: ['fix: tidy'] }).skip, false);
	assert.equal(br.patchNotesSkip(base({ version: 'nope' }), { commits: [] }).skip, false);
	assert.equal(br.patchNotesSkip(null, {}).skip, false);
	assert.equal(br.patchNotesSkip(base(), { hookFault: true }).skip, false);
	assert.equal(br.patchNotesSkip(base(), { optIn: true }).skip, false);
	assert.equal(br.patchNotesSkip(base({ level: 'minor' }), { commits: ['fix: tidy'] }).skip, false);
	assert.equal(br.patchNotesSkip(base({ majorImpact: true }), { commits: ['fix: tidy'] }).skip, false);
	assert.equal(br.patchNotesSkip(base({ breaking: true }), { commits: ['fix: tidy'] }).skip, false);
	assert.deepEqual(br.patchNotesSkip(base({ items: [] }), { commits: ['fix: tidy'] }), { skip: false, skipReason: 'empty-items', verdict: 'require' });
	const atHead = () => {
		const dir = write(base());
		assert.equal(git(dir, ['init', '-q', '-b', 'main']).status, 0);
		assert.equal(git(dir, ['commit', '--allow-empty', '-qm', 'fix: base']).status, 0);
		assert.equal(git(dir, ['tag', 'v2.3.1']).status, 0);
		const r = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir, PR_BASE: 'HEAD' } });
		return `${r.stdout}${r.stderr}`;
	};
	assert.match(atHead(), /release notes audit/);
});

// why: catches the evt-0452 shadow row being written through a link or skipped when the audit runs for real
test('EVT-0485 C3 pr-body-audit and build-record emit shadow-evt-0452-pr-metrics-cleanup.jsonl', () => {
	const dir = kitTemp.makeTemp('evt-0452-shadow-');
	const shadow = path.join(dir, 'shadow-evt-0452-pr-metrics-cleanup.jsonl');
	const body = path.join(dir, 'body.md');
	fs.writeFileSync(body, '## Math: subtract\n\n### Summary\n\nOne change.\n');
	const env = { ...process.env, KIT_SHADOW_OPT_IN: '1', SHADOW_EVT_0452_PR_METRICS: shadow };
	const audit = spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), body, 'feat: subtract'], { cwd: dir, encoding: 'utf8', env });
	assert.equal(fs.existsSync(shadow), true, audit.stdout + audit.stderr);
	const row = JSON.parse(fs.readFileSync(shadow, 'utf8').trim().split('\n').pop());
	assert.equal(row.hookFault, false);
	const rawLine = fs.readFileSync(shadow, 'utf8').trim().split('\n').pop();
	const { rowSha256, ...rest } = row;
	const ordered = {};
	for (const k of Object.keys(rest).sort()) ordered[k] = rest[k];
	assert.equal(rowSha256, crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex'));
	assert.ok(Buffer.byteLength(rawLine) <= 400);
	assert.equal(row.rollbackLatchPath, undefined);
	const st = fs.lstatSync(shadow);
	assert.equal(st.nlink, 1);
	assert.equal(st.isSymbolicLink(), false);
	if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);
	const target = path.join(dir, 'target.jsonl');
	fs.writeFileSync(target, 'kept\n');
	const link = path.join(dir, 'link.jsonl');
	try { fs.symlinkSync(target, link); } catch { fs.linkSync(target, link); }
	spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], { cwd: dir, encoding: 'utf8', env: { ...env, KIT_RECORD_ROOT: dir, SHADOW_EVT_0452_PR_METRICS: link } });
	assert.equal(fs.readFileSync(target, 'utf8'), 'kept\n');
	const marker = 'UNIQUEBODYMARKER';
	const token = `sk-ant-${'b'.repeat(24)}`;
	fs.writeFileSync(body, `## Math: ${marker}\n\n${token}\n`);
	fs.rmSync(shadow, { force: true });
	const leaked = spawnSync(process.execPath, [path.resolve('project/.claude/pr-body-audit.mjs'), body, 'feat: subtract'], { cwd: dir, encoding: 'utf8', env });
	assert.equal(fs.existsSync(shadow), true, leaked.stdout + leaked.stderr);
	const secretRow = JSON.parse(fs.readFileSync(shadow, 'utf8').trim().split('\n').pop());
	assert.equal(secretRow.verdict, 'fail:[redacted]');
	assert.equal(JSON.stringify(secretRow).includes(marker), false);
	assert.equal(JSON.stringify(secretRow).includes(token), false);
});

// why: catches a notes skip outside the release range or a metrics shadow missing pass or fail
test('patch notes skip fails closed outside the release range and the metrics shadow records pass or fail', () => {
	const git = (dir, args) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
	const quiet = {
		...record(),
		version: '2.3.2',
		level: 'patch',
		buildTitle: 'Quiet Patch',
		headline: 'TBD placeholder headline that fails release-notes audit.',
		items: [
			{ id: 'F1', kind: 'fixed', text: 'The row no longer drops.', evidence: 'tests/x.test.mjs', where: 'tests', before: 'dropped', after: 'kept' },
		],
	};
	const lay = (rec) => {
		const dir = kitTemp.makeTemp('patch-range-');
		fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), `${rec.version}\n`);
		fs.writeFileSync(path.join(dir, 'kit.config.json'), `${JSON.stringify({ buildRecordParity: { mode: 'enforce', rollback: false }, brand: 'Bedrock' })}\n`);
		fs.writeFileSync(path.join(dir, 'docs', 'builds', `${rec.version}.json`), JSON.stringify(rec));
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), `# Changelog\n\n${changelog(rec)}\n`);
		return dir;
	};
	const check = (dir, args = ['check']) => spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir, PR_BASE: '' } });
	const bare = lay(quiet);
	const bareOut = check(bare);
	assert.match(`${bareOut.stdout}${bareOut.stderr}`, /release notes audit/);
	const untagged = lay(quiet);
	assert.equal(git(untagged, ['init', '-q', '-b', 'main']).status, 0);
	assert.equal(git(untagged, ['commit', '--allow-empty', '-qm', 'fix: base']).status, 0);
	const untaggedOut = check(untagged);
	assert.match(`${untaggedOut.stdout}${untaggedOut.stderr}`, /release notes audit/);
	const ranged = lay(quiet);
	assert.equal(git(ranged, ['init', '-q', '-b', 'main']).status, 0);
	assert.equal(git(ranged, ['commit', '--allow-empty', '-qm', 'fix: old\n\nBREAKING CHANGE: the old row']).status, 0);
	assert.equal(git(ranged, ['tag', 'v2.3.1']).status, 0);
	assert.equal(git(ranged, ['commit', '--allow-empty', '-qm', 'fix: quiet']).status, 0);
	const skipped = check(ranged);
	assert.doesNotMatch(`${skipped.stdout}${skipped.stderr}`, /release notes audit/, `${skipped.stdout}${skipped.stderr}`);
	assert.equal(git(ranged, ['commit', '--allow-empty', '-qm', 'fix: later\n\nBREAKING-CHANGE: the new row']).status, 0);
	const later = check(ranged);
	assert.match(`${later.stdout}${later.stderr}`, /release notes audit/);
	const opted = lay(quiet);
	assert.equal(git(opted, ['init', '-q', '-b', 'main']).status, 0);
	assert.equal(git(opted, ['commit', '--allow-empty', '-qm', 'fix: base']).status, 0);
	assert.equal(git(opted, ['tag', 'v2.3.1']).status, 0);
	const forced = check(opted, ['check', '--release-notes']);
	assert.match(`${forced.stdout}${forced.stderr}`, /release notes audit/, `${forced.stdout}${forced.stderr}`);
	assert.doesNotMatch(`${forced.stdout}${forced.stderr}`, /unknown argument|--release-notes/);
	const shadowDir = kitTemp.makeTemp('evt-0452-outcome-');
	const shadow = path.join(shadowDir, 'shadow-evt-0452-pr-metrics-cleanup.jsonl');
	const outcome = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
		cwd: bare, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: bare, KIT_SHADOW_OPT_IN: '1', SHADOW_EVT_0452_PR_METRICS: shadow, PR_BASE: '' },
	});
	assert.notEqual(outcome.status, 0);
	const row = JSON.parse(fs.readFileSync(shadow, 'utf8').trim().split('\n').pop());
	assert.equal(row.verdict, 'fail');
	assert.equal(row.hookFault, true);
	assert.notEqual(row.verdict, 'check');
	const real = kitTemp.makeTemp('shadow-anc-real-');
	fs.mkdirSync(path.join(real, 'scratch'));
	const linkHome = kitTemp.makeTemp('shadow-anc-link-');
	const link = path.join(linkHome, 'anc');
	fs.symlinkSync(real, link, 'junction');
	const through = path.join(link, 'scratch', 'row.jsonl');
	spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
		cwd: bare, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: bare, KIT_SHADOW_OPT_IN: '1', SHADOW_EVT_0452_PR_METRICS: through, PR_BASE: '' },
	});
	assert.deepEqual(fs.readdirSync(path.join(real, 'scratch')), []);
	const fresh = path.join(link, 'brand-new', 'row.jsonl');
	spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), 'check'], {
		cwd: bare, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: bare, KIT_SHADOW_OPT_IN: '1', SHADOW_EVT_0452_PR_METRICS: fresh, PR_BASE: '' },
	});
	assert.equal(fs.existsSync(path.join(real, 'brand-new')), false);
});

// why: guards rule:ci-gate - catches R2, the test count reading a different head locally than CI and verify.mjs do
test('U2 R2 derivedHead reads PR_HEAD, else HEAD once a base is known and this is not CI, else nothing', async () => {
	const mod = await import('../scripts/build-record.mjs');
	assert.equal(typeof mod.derivedHead, 'function', 'build-record.mjs exports derivedHead');
	assert.equal(mod.derivedHead('origin/main', { PR_HEAD: 'abc' }), 'abc');
	assert.equal(mod.derivedHead('origin/main', {}), 'HEAD');
	assert.equal(mod.derivedHead('origin/main', { CI: 'true' }), undefined, 'CI must set PR_HEAD itself');
	assert.equal(mod.derivedHead(undefined, {}), undefined, 'no base, no count');
});

// why: guards rule:ci-gate - catches testCounts drifting from the draft-counts the record is told to copy
test('U2 testCounts counts test() lines at the merge base and at the head, and a bad ref is a fault', async () => {
	const mod = await import('../scripts/build-record.mjs');
	assert.equal(typeof mod.testCounts, 'function', 'build-record.mjs exports testCounts');
	const dir = kitTemp.makeTemp('test-counts-');
	const g = (...a) => { const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
	g('init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'tests'));
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('one', () => {});\n");
	g('add', '-A'); g('commit', '-q', '-m', 'base');
	const base = g('rev-parse', 'HEAD');
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('one', () => {});\ntest('two', () => {});\ntest('three', () => {});\n");
	g('add', '-A'); g('commit', '-q', '-m', 'more');
	const c = mod.testCounts(dir, base, 'HEAD');
	assert.equal(c.before, 1);
	assert.equal(c.after, 3);
	assert.match(mod.testCounts(dir, 'no-such-ref', 'HEAD').fault, /cannot be counted/);
});

// why: guards rule:ci-gate - Draft PRs defer owed VERSION/build-record until Ready while non-Draft PRs and moved VERSION on Draft still enforce
test('R1 Build record step defers owed bump on Draft PR, fails on non-Draft, and still checks moved VERSION on Draft', async () => {
	const { gateLine } = await import('../user/kit-tools/ci-digest.mjs');
	const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
	const staticJob = ci.split(/^  static:$/m)[1].split(/^  [a-z-]+:$/m)[0];
	assert.ok(staticJob.includes('- name: Build record\n'), 'Build record step must remain inside static job');
	const step = staticJob.split('- name: Build record\n')[1].split(/\n\s+- (?:name|uses):/)[0];
	assert.match(step, /^\s+id:\s*record$/m, 'Build record step must keep id: record');
	assert.match(step, /^\s+PR_DRAFT:\s*\$\{\{\s*github\.event\.pull_request\.draft\s*\}\}$/m, 'Build record step env must declare PR_DRAFT');
	for (const line of step.split('\n')) {
		assert.equal(gateLine('.github/workflows/ci.yml', line), null, `Build record line must not be a gate line: ${line}`);
	}

	// Extract the exact bash run block and execute it across Draft-owed, non-Draft fail, install=false, and moved VERSION on Draft.
	const lines = step.split('\n');
	const runAt = lines.findIndex((l) => /^\s+run: \|$/.test(l));
	assert.ok(runAt >= 0, 'Build record step must have a run: | block');
	const indent = lines[runAt].match(/^\s*/)[0].length + 2;
	const scriptLines = [];
	for (const l of lines.slice(runAt + 1)) {
		if (l.trim() === '') { scriptLines.push(''); continue; }
		if (l.length < indent || l.slice(0, indent).trim() !== '') break;
		scriptLines.push(l.slice(indent));
	}
	const runScript = scriptLines.join('\n').trim();

	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';

	const repo = kitTemp.makeTemp('r1-draft-record-');
	const runnerTemp = kitTemp.makeTemp('r1-runner-temp-');
	const g = (...a) => {
		const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	g('init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'VERSION'), '2.5.0\n');
	fs.writeFileSync(path.join(repo, 'scripts', 'pr-scope.mjs'), "process.stdout.write(`install=${process.env.STUB_INSTALL || 'true'}\\n`);\n");
	fs.writeFileSync(path.join(repo, 'scripts', 'app.mjs'), 'export const v = 1;\n');
	g('add', '-A');
	g('commit', '-q', '-m', 'base');
	const baseSha = g('rev-parse', 'HEAD');

	// Unpack a stub base build-record.mjs into $RUNNER_TEMP/base/scripts/build-record.mjs so moved VERSION is observable.
	fs.mkdirSync(path.join(runnerTemp, 'base', 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(runnerTemp, 'base', 'scripts', 'build-record.mjs'), "console.log('BUILD_RECORD_CHECK_RAN'); process.exit(process.env.STUB_RECORD_OK === '1' ? 0 : 1);\n");

	// PR commit: touches install surface without moving VERSION.
	fs.writeFileSync(path.join(repo, 'scripts', 'app.mjs'), 'export const v = 2;\n');
	g('add', '-A');
	g('commit', '-q', '-m', 'feat: change app');
	const prHead = g('rev-parse', 'HEAD');

	const runStep = (extraEnv) => spawnSync(bash, ['-eo', 'pipefail', '-c', runScript], {
		cwd: repo,
		encoding: 'utf8',
		env: {
			...process.env,
			RUNNER_TEMP: runnerTemp.replace(/\\/g, '/'),
			PR_BASE: baseSha,
			PR_HEAD: prHead,
			GIT_NO_REPLACE_OBJECTS: '1',
			STUB_INSTALL: 'true',
			STUB_RECORD_OK: '0',
			...extraEnv,
		},
	});

	// 1. Draft PR with unchanged VERSION -> hotfix/patch decoupled, exit 0.
	const draftOwed = runStep({ PR_DRAFT: 'true', STUB_INSTALL: 'true' });
	assert.equal(draftOwed.status, 0, `Draft PR with unchanged VERSION must exit 0: ${draftOwed.stdout}${draftOwed.stderr}`);
	assert.match(draftOwed.stdout, /VERSION unchanged: hotfix\/patch PR - no build record owed/);
	assert.doesNotMatch(draftOwed.stdout, /BUILD_RECORD_CHECK_RAN/);

	// 2. Non-Draft PR (PR_DRAFT=false and empty) with unchanged VERSION -> hotfix/patch decoupled, exit 0.
	for (const val of ['false', '']) {
		const readyUnchanged = runStep({ PR_DRAFT: val, STUB_INSTALL: 'true' });
		assert.equal(readyUnchanged.status, 0, `Non-Draft PR (PR_DRAFT=${JSON.stringify(val)}) must exit 0: ${readyUnchanged.stdout}${readyUnchanged.stderr}`);
		assert.match(readyUnchanged.stdout, /VERSION unchanged: hotfix\/patch PR - no build record owed/);
	}

	// 3. Unchanged VERSION with install=false -> passes on both Draft and Ready.
	const nonInstall = runStep({ PR_DRAFT: 'false', STUB_INSTALL: 'false' });
	assert.equal(nonInstall.status, 0, nonInstall.stdout + nonInstall.stderr);
	assert.match(nonInstall.stdout, /VERSION unchanged: hotfix\/patch PR - no build record owed/);

	// 4. Moved VERSION on Draft PR -> still runs build-record check (does NOT skip on Draft).
	fs.writeFileSync(path.join(repo, 'VERSION'), '2.5.1\n');
	g('add', '-A');
	g('commit', '-q', '-m', 'chore: bump version');
	const movedHead = g('rev-parse', 'HEAD');
	const draftMovedFail = runStep({ PR_DRAFT: 'true', PR_HEAD: movedHead, STUB_RECORD_OK: '0' });
	assert.equal(draftMovedFail.status, 1, `Moved VERSION on Draft must still run build-record check and fail on bad record: ${draftMovedFail.stdout}${draftMovedFail.stderr}`);
	assert.match(draftMovedFail.stdout, /BUILD_RECORD_CHECK_RAN/);
	const draftMovedPass = runStep({ PR_DRAFT: 'true', PR_HEAD: movedHead, STUB_RECORD_OK: '1' });
	assert.equal(draftMovedPass.status, 0, `Moved VERSION on Draft must pass when build-record check passes: ${draftMovedPass.stdout}${draftMovedPass.stderr}`);
	assert.match(draftMovedPass.stdout, /BUILD_RECORD_CHECK_RAN/);
});
