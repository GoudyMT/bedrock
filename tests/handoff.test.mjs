// K300/K301 (build 24): the handoff record and its gate. Over 3 to 5 handoffs on a small model, the prose dropped
// severities and paths, and the pipe parser split claims that held a `|`. The gate reads a hand-back's RECORD: block
// and refuses any record that is malformed, empty, or missing a finding's keys. Nothing here calls a model.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { createRequire } from 'node:module';
import { check } from '../user/kit-tools/handoff.mjs';

kitTemp.sessionRoot();
const CLI = fileURLToPath(new URL('../user/kit-tools/handoff.mjs', import.meta.url));
const ROLE = '{"role": "builder", "commit": "abc1234"}';
const KEYS = ['id', 'severity', 'status', 'where', 'claim', 'proof', 'fix'];
const FIELDS = { id: 'K1', severity: 'low', status: 'red', where: 'tests/a.test.mjs:1', claim: 'c', proof: 'p', fix: '-' };
const finding = (id, over = {}) => JSON.stringify({ ...FIELDS, id, ...over });
const without = (k) => { const o = { ...FIELDS }; delete o[k]; return JSON.stringify(o); };
const record = (...lines) => ['Prose the model wrote, with severity: high in it.', 'RECORD:', ...lines].join('\n');
// Every error that names a record line starts with "line N: " (N counted from 1 after RECORD:).
const atLine = (errors, n) => errors.some((e) => new RegExp(`^line ${n}: `).test(e));
const cli = (args, input) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input });
const tempDir = () => kitTemp.makeTemp('handoff-test-');
const writeRecord = (body) => {
	const file = path.join(tempDir(), 'record.txt');
	fs.writeFileSync(file, body);
	return file;
};

// why: catches a prose-only hand-back with no RECORD line passing the gate unread.
test('T1 spec 1: text with no RECORD line is an error', () => {
	const r = check('Just prose, no record.');
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /RECORD/.test(e)), JSON.stringify(r.errors));
});

// why: catches an empty RECORD block passing as a finished hand-back with nothing in it.
test('T2 spec 9: an empty RECORD: block is an error that says empty', () => {
	const r = check(record());
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /empty/i.test(e)), JSON.stringify(r.errors));
});

// why: catches a tidy hand-back with a blank line between its records refused for no reason.
test('T3 spec 1: blank lines after RECORD: are skipped', () => {
	const r = check(record(ROLE, '', finding('K1'), ''));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.equal(r.findings.length, 1);
});

// why: catches a good role line and one finding refused by the gate, which would block every record.
test('T4 spec 2: a role line then a finding is ok', () => {
	const r = check(record(ROLE, finding('K1')));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
});

// why: catches a bare finding list with no role line passing with no build named anywhere.
test('T5 spec 9: findings with no role line at all are an error naming line 1', () => {
	const r = check(record(finding('K1')));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 1), JSON.stringify(r.errors));
});

// why: catches a finding placed before the role line being read as the record's role.
test('T6 spec 2: a finding before the role line is an error naming line 1', () => {
	const r = check(record(finding('K1'), ROLE));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 1), JSON.stringify(r.errors));
});

// why: catches a six-character commit passing as a build id when a stub hash ties a finding to nothing.
test('T7 spec 3: a 6-character commit is an error on line 1', () => {
	const r = check(record('{"role": "builder", "commit": "abc123"}', finding('K1')));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 1), JSON.stringify(r.errors));
});

// why: catches a full 40-character commit hash being refused by the gate as too long to be valid.
test('T8 spec 2: a 40-character commit is ok', () => {
	const r = check(record(`{"role": "builder", "commit": "${'a'.repeat(40)}"}`, finding('K1')));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
});

// why: catches a 41-character commit passing as a real commit, which is longer than any SHA-1 hash.
test('T9 spec 2: a 41-character commit is an error on line 1', () => {
	const r = check(record(`{"role": "builder", "commit": "${'a'.repeat(41)}"}`, finding('K1')));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 1), JSON.stringify(r.errors));
});

// why: catches a non-hex word such as zzzzzzz passing as a commit id, which names no real build.
test('T10 spec 2: a non-hex commit is an error on line 1', () => {
	const r = check(record('{"role": "builder", "commit": "zzzzzzz"}', finding('K1')));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 1), JSON.stringify(r.errors));
});

// why: catches an empty role passing as a signed hand-back with no name on it at all.
test('T11 spec 2: an empty role is an error naming role on line 1', () => {
	const r = check(record('{"role": "", "commit": "abc1234"}', finding('K1')));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 1: .*`role`/.test(e)), JSON.stringify(r.errors));
});

// why: catches a blank commit passing the role line with no build named for the findings below it.
test('T12 spec 2: an empty commit is an error naming commit on line 1', () => {
	const r = check(record('{"role": "builder", "commit": ""}', finding('K1')));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 1: .*`commit`/.test(e)), JSON.stringify(r.errors));
});

// why: catches a finding that is missing a field being counted as complete and passed on by the gate.
for (const k of KEYS) {
	// why: catches a partial finding passing as complete when its key is missing from the line.
	test(`R1 spec 3: a finding missing '${k}' is an error on line 2`, () => {
		const r = check(record(ROLE, without(k)));
		assert.equal(r.ok, false);
		assert.ok(r.errors.some((e) => new RegExp(`^line 2: missing \`${k}\``).test(e)), JSON.stringify(r.errors));
	});

	// why: catches a blank field passing as filled in when the key is there but its value is empty.
	test(`R1 spec 3: a finding with an empty '${k}' is an error on line 2`, () => {
		const r = check(record(ROLE, finding('K1', { [k]: '' })));
		assert.equal(r.ok, false);
		assert.ok(r.errors.some((e) => new RegExp(`^line 2: empty \`${k}\``).test(e)), JSON.stringify(r.errors));
	});
}

// why: catches a numeric id passing the gate where the spec requires a string key for each finding.
test('R1 spec 3: a finding with a non-string id is an error naming id on line 2', () => {
	const r = check(record(ROLE, finding('K1', { id: 5 })));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 2: .*`id`/.test(e)), JSON.stringify(r.errors));
});

// why: catches a severity outside the four levels slipping through, which hides a prose-dropped rating.
test('T13 spec 3: a severity outside the four levels is an error naming line 2', () => {
	const r = check(record(ROLE, finding('K1', { severity: 'urgent' })));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 2), JSON.stringify(r.errors));
});

// why: catches a valid critical or medium finding being refused by mistake when the gate is tightened.
test('T14 spec 3: all four severities are accepted', () => {
	const lines = ['critical', 'high', 'medium', 'low'].map((s, i) => finding(`K${i}`, { severity: s }));
	const r = check(record(ROLE, ...lines));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.equal(r.findings.length, 4);
});

// why: catches a finding with no path or no fix being refused when the spec explicitly allows a dash there.
test('T15 spec 3: where and fix may each be "-"', () => {
	const r = check(record(ROLE, finding('K1', { where: '-', fix: '-' })));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
});

// why: catches two findings sharing one id, which the gate cannot tell apart when it reads them back.
test('T16 spec 6: a duplicate finding id is an error naming line 3', () => {
	const r = check(record(ROLE, finding('K1'), finding('K1')));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 3), JSON.stringify(r.errors));
});

// why: catches a broken JSON line being skipped silently, so a finding quietly goes missing from the record.
test('T17 spec 6: a line that is not JSON is an error naming line 2', () => {
	const r = check(record(ROLE, 'this is not json'));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 2), JSON.stringify(r.errors));
});

// why: catches a valid JSON line of unknown shape being ignored, which hides a typo in a key name.
test('T18 spec 6: an unknown line shape is an error naming line 2', () => {
	const r = check(record(ROLE, '{"foo": 1}'));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 2), JSON.stringify(r.errors));
});

// why: catches a record holding only a role line passing as a finished hand-back with no content in it.
test('T19 spec 7: a role line alone is never ok and says the record is empty', () => {
	const r = check(record(ROLE));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /empty/i.test(e)), JSON.stringify(r.errors));
});

// why: catches a notChecked line with a blank string counted as an honest disclosure of a gap.
test('T20 spec 4: a notChecked line with an empty string is an error on line 3', () => {
	const r = check(record(ROLE, finding('K1'), '{"notChecked": ""}'));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 3), JSON.stringify(r.errors));
});

// why: catches a notChecked typed as a number passing as a disclosure when it names no check at all.
test('T21 spec 4: a numeric notChecked is an error naming notChecked on line 3', () => {
	const r = check(record(ROLE, finding('K1'), '{"notChecked": 5}'));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 3: .*`notChecked`/.test(e)), JSON.stringify(r.errors));
});

// why: catches an anonymous note without a writer being accepted into the record as if it were signed.
test('T22 spec 4: a note line without a writer is an error naming writer on line 2', () => {
	const r = check(record(ROLE, '{"note": "looks fine"}'));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 2: missing `writer`/.test(e)), JSON.stringify(r.errors));
});

// why: catches a blank note text counted as a finished note with nothing in it to read.
test('T23 spec 4: a note with an empty text is an error naming note on line 3', () => {
	const r = check(record(ROLE, finding('K1'), '{"note": "", "writer": "tester"}'));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 3: .*`note`/.test(e)), JSON.stringify(r.errors));
});

// why: catches a note whose writer is blank being accepted as signed when no name stands behind it.
test('T24 spec 4: a note with an empty writer is an error naming writer on line 3', () => {
	const r = check(record(ROLE, finding('K1'), '{"note": "ok", "writer": ""}'));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 3: .*`writer`/.test(e)), JSON.stringify(r.errors));
});

// why: catches the result missing its findings in order or its notChecked and notes counts that callers read.
test('T25 spec 4-5: check returns findings in order, notChecked and notes counts', () => {
	const r = check(record(ROLE, finding('K1'), finding('K2'), '{"notChecked": "the drag path"}', '{"note": "ok", "writer": "tester"}'));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.deepEqual(r.findings.map((f) => f.id), ['K1', 'K2']);
	assert.equal(r.notChecked, 1);
	assert.equal(r.notes, 1);
	assert.ok(Array.isArray(r.errors));
});

// why: catches a half-broken record shipping as ok because its one good finding hides the bad line.
test('T26 spec 8: a valid finding plus one bad line is not ok and names line 3', () => {
	const r = check(record(ROLE, finding('K1'), 'junk'));
	assert.equal(r.ok, false);
	assert.equal(r.findings.length, 1);
	assert.ok(atLine(r.errors, 3), JSON.stringify(r.errors));
});

// why: catches a claim with pipes split by the pipe parser, which loses the rest of the claim text.
test('T27 spec 10: a claim with pipes comes back unchanged', () => {
	const r = check(record(ROLE, finding('K1', { claim: 'a | b | c' })));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.equal(r.findings[0].claim, 'a | b | c');
});

// why: catches a pipe inside where or proof being cut off, which mis-scores the finding it belongs to.
test('T28 spec 3: a pipe inside where and proof is kept exactly', () => {
	const r = check(record(ROLE, finding('K1', { where: 'a.mjs:1 | b.mjs:2', proof: 'x | y' })));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.equal(r.findings[0].where, 'a.mjs:1 | b.mjs:2');
	assert.equal(r.findings[0].proof, 'x | y');
});

// why: catches a pipe inside id, status or fix splitting the field and breaking that finding's identity.
test('T29 spec 3: a pipe inside id, status and fix is kept exactly', () => {
	const r = check(record(ROLE, finding('K|1', { status: 'red|open', fix: 'a|b' })));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.equal(r.findings[0].id, 'K|1');
	assert.equal(r.findings[0].status, 'red|open');
	assert.equal(r.findings[0].fix, 'a|b');
});

// why: catches a valid record on the CLI failing to exit 0, so the kit's gate step cannot tell it passed.
// renamed from: T30 spec 9: CLI exits 0 on a valid record and prints one line of counts
test('T30 spec 9: CLI file check exits 0 on a valid record with quiet stdout', () => {
	const res = cli(['check', writeRecord(record(ROLE, finding('K1'), finding('K2')))]);
	assert.equal(res.status, 0, res.stderr);
	assert.equal(res.stdout, '');
});

// why: catches the CLI rewriting the file it reads on the ok path, so a second run reads a different record.
test('T31 spec 9: CLI leaves the file it reads unchanged on the ok path', () => {
	const file = writeRecord(record(ROLE, finding('K1')));
	const before = fs.readFileSync(file, 'utf8');
	cli(['check', file]);
	assert.equal(fs.readFileSync(file, 'utf8'), before);
});

// why: catches a failed gate destroying or changing the hand-back it was asked to check.
test('T32 spec 9: CLI leaves the file it reads unchanged on the error path', () => {
	const file = writeRecord(record(ROLE, 'not json'));
	const before = fs.readFileSync(file, 'utf8');
	const res = cli(['check', file]);
	assert.equal(res.status, 1);
	assert.equal(fs.readFileSync(file, 'utf8'), before);
	assert.ok(fs.existsSync(file));
});

// why: catches CLI errors merged onto one stderr line, which the caller then cannot read one by one.
test('T33 spec 9: CLI exits 1 with one stderr line per error', () => {
	const res = cli(['check', writeRecord(record(ROLE, 'not json', finding('K2', { severity: 'urgent' })))]);
	assert.equal(res.status, 1);
	const lines = res.stderr.trim().split('\n');
	assert.equal(lines.length, 2, res.stderr);
	assert.ok(/^line 2: /.test(lines[0]), lines[0]);
	assert.ok(/^line 3: /.test(lines[1]), lines[1]);
});

// why: catches a bad record piped on stdin being reported as passing, which lets it through the gate.
test('T34 spec 9: CLI check - exits 1 with the error on stderr for a bad record', () => {
	const res = cli(['check', '-'], record(ROLE, finding('K1', { severity: 'urgent' })));
	assert.equal(res.status, 1);
	assert.ok(/^line 2: /m.test(res.stderr), res.stderr);
});

// why: catches a missing hand-back file being read as a bad record instead of an unreadable path.
test('T35 spec 9: CLI exits 2 when the file cannot be read', () => {
	const missing = path.join(tempDir(), 'no-such-file.txt');
	const res = cli(['check', missing]);
	assert.equal(res.status, 2);
});

// why: catches a folder passed by mistake being read as a bad record rather than an unreadable path.
test('T36 spec 9: CLI exits 2 when the path is a directory', () => {
	const res = cli(['check', tempDir()]);
	assert.equal(res.status, 2);
});

// why: catches the check dash path refusing a valid record piped in on stdin as unreadable input.
test('T37 spec 9: CLI check - reads the record from stdin', () => {
	const res = cli(['check', '-'], record(ROLE, finding('K1')));
	assert.equal(res.status, 0, res.stderr);
});

// why: catches the gate failing on a Windows junction path to handoff.mjs, which the hooks use on Windows.
test('N1 spec 9: CLI run through a Windows junction still checks a malformed record', { windows: 'also' }, () => {
	const linkDir = path.join(tempDir(), 'link');
	fs.symlinkSync(path.dirname(CLI), linkDir, 'junction');
	const res = spawnSync(process.execPath, [path.join(linkDir, 'handoff.mjs'), 'check', writeRecord(record(ROLE, 'not json'))], { encoding: 'utf8' });
	assert.equal(res.status, 1, res.stderr);
	assert.ok(/^line 2: /m.test(res.stderr), res.stderr);
});

// why: catches a note line that also carries finding keys passing while silently dropping the finding.
test('N2 spec 6: a note line that holds finding keys is an unknown line shape on line 3', () => {
	const r = check(record(ROLE, finding('K1'), '{"note": "x", "writer": "w", "id": "K9"}'));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 3), JSON.stringify(r.errors));
});

// why: catches a notChecked line that also carries finding keys passing while silently dropping the finding.
test('N3 spec 6: a notChecked line that holds finding keys is an unknown line shape on line 3', () => {
	const r = check(record(ROLE, finding('K1'), '{"notChecked": "x", "severity": "low"}'));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 3), JSON.stringify(r.errors));
});

// why: catches a quoted example record in the prose being read as the real hand-back instead of the last one.
test('N4 spec 4: when the text holds two RECORD: lines, the last one starts the record', () => {
	const text = ['Example of a hand-back:', 'RECORD:', finding('KX'), 'Now the real one:', 'RECORD:', ROLE, finding('K2')].join('\n');
	const r = check(text);
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.deepEqual(r.findings.map((f) => f.id), ['K2']);
});

// why: catches a bad role line using up the role slot, so the next finding is wrongly judged as the role.
test('N5 spec 2: a non-JSON role line uses the role slot with no missing role error on line 2', () => {
	const r = check(record('not json', finding('K1')));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 1), JSON.stringify(r.errors));
	assert.ok(!r.errors.some((e) => /missing `role`/.test(e)), JSON.stringify(r.errors));
	assert.ok(!atLine(r.errors, 2), JSON.stringify(r.errors));
});

// why: catches a null record line crashing the gate instead of being reported as an error on its line.
test('N6 spec 6: a record line that is null is an error on line 2, not a crash', () => {
	const r = check(record(ROLE, 'null'));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 2), JSON.stringify(r.errors));
});

// why: catches a numeric record line crashing the gate instead of being reported as an error on its line.
test('N7 spec 6: a record line that is a number is an error on line 2, not a crash', () => {
	const r = check(record(ROLE, '5'));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 2), JSON.stringify(r.errors));
});

// why: catches a RECORD: marker padded with spaces, or a whitespace-only line, being refused by the gate.
test('N8 spec 1: a RECORD: line with spaces around it works and a whitespace-only line is skipped', () => {
	const text = ['Prose.', '   RECORD:   ', ROLE, '   ', finding('K1')].join('\n');
	const r = check(text);
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.equal(r.findings.length, 1);
});

// why: catches a record with only a role line and one notChecked line refused as empty when it is complete.
test('N9 spec 7: a role line and one notChecked line is ok', () => {
	const r = check(record(ROLE, '{"notChecked": "the drag path"}'));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.equal(r.notChecked, 1);
});

// why: catches a duplicate id with a newline in it printed as two lines, which breaks the one-line-per-error form.
test('N10 spec 6: a duplicate id holding a newline gives a single-line error on line 3', () => {
	const r = check(record(ROLE, finding('K\n1'), finding('K\n1')));
	assert.equal(r.ok, false);
	assert.ok(atLine(r.errors, 3), JSON.stringify(r.errors));
	assert.ok(r.errors.every((e) => !e.includes('\n')), JSON.stringify(r.errors));
});

// why: catches a text with two complete RECORD blocks being accepted, which hides the second hand-back.
test('N11 spec 4: two RECORD: blocks that both hold a role line are refused as two records', () => {
	const text = ['Prose.', 'RECORD:', ROLE, finding('K1'), 'Then again:', 'RECORD:', ROLE, finding('K2')].join('\n');
	const r = check(text);
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /(two|2|more than one) records?/i.test(e)), JSON.stringify(r.errors));
});

// why: catches the handoff module printing or failing on import, which would break every caller that loads it.
test('N12 spec 9: importing the module prints nothing and exits 0', () => {
	const res = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(CLI).href)})`], { encoding: 'utf8' });
	assert.equal(res.status, 0, res.stderr);
	assert.equal(res.stdout, '');
	assert.equal(res.stderr, '');
});

// why: catches a role line with one note line being refused as empty when the note is a complete record entry.
test('N13 spec 4: a record holding only a role line and one note line passes', () => {
	const r = check(record(ROLE, '{"note": "looks fine", "writer": "tester"}'));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
	assert.equal(r.notes, 1);
});

// why: catches a record whose role line names builder passing as the tester's hand-back when the brief named tester.
test('N14 spec 2: a role line that differs from the expected role is an error naming role on line 1', () => {
	const r = check(record('{"role": "builder", "commit": "158ec54"}', finding('K1')), { role: 'tester', commit: '158ec54' });
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 1: .*`role`/.test(e)), JSON.stringify(r.errors));
});

// why: catches a record whose commit is not the expected one passing when the brief named a different build.
test('N15 spec 2: a commit that is not the expected commit is an error naming commit on line 1', () => {
	const r = check(record('{"role": "tester", "commit": "abc1234"}', finding('K1')), { role: 'tester', commit: '158ec54' });
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 1: .*`commit`/.test(e)), JSON.stringify(r.errors));
});

// why: catches matching role and commit values being refused, which would block every correct hand-back.
test('N16 spec 2: matching role and a commit that extends the expected prefix are ok', () => {
	const r = check(record('{"role": "tester", "commit": "158ec5411234567"}', finding('K1')), { role: 'tester', commit: '158ec54' });
	assert.equal(r.ok, true, JSON.stringify(r.errors));
});

// why: catches check(text) with no expectations changing behaviour when the new expectation argument is absent.
test('N17 spec 2: check with no expectations still accepts a record with any role and commit', () => {
	const r = check(record('{"role": "tester", "commit": "abc1234"}', finding('K1')));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
});

// why: catches the CLI passing a commit mismatch with --role and --commit, so a wrong brief exits zero.
test('N18 spec 9: CLI check with --role and --commit exits 1 on a mismatch', () => {
	const file = writeRecord(record('{"role": "builder", "commit": "abc1234"}', finding('K1')));
	const res = cli(['check', file, '--role', 'tester', '--commit', '158ec54']);
	assert.equal(res.status, 1);
	assert.ok(/^line 1: /m.test(res.stderr), res.stderr);
});

// why: catches the CLI refusing a record whose role and commit match the expectation it was given.
test('N19 spec 9: CLI check with matching --role and --commit exits 0', () => {
	const file = writeRecord(record('{"role": "tester", "commit": "158ec54"}', finding('K1')));
	const res = cli(['check', file, '--role', 'tester', '--commit', '158ec54']);
	assert.equal(res.status, 0, res.stderr);
});

// why: catches a finding that ships a whole placeholder as its claim, so an unfilled template line passes the gate
test('a finding whose claim is a whole placeholder is refused as an unfilled placeholder on its line', () => {
	const r = check(record(ROLE, finding('K1', { claim: '<the claim>' })));
	assert.equal(r.ok, false);
	assert.ok(r.errors.some((e) => /^line 2: /.test(e) && e.includes('`claim`') && e.includes('unfilled placeholder')), JSON.stringify(r.errors));
});

// why: catches a claim that only mentions angle brackets inside its text, refused as a placeholder it is not
test('a claim with angle brackets inside its text is not an unfilled placeholder', () => {
	const r = check(record(ROLE, finding('K1', { claim: 'a <b> c' })));
	assert.equal(r.ok, true, JSON.stringify(r.errors));
});

// K301 (build 25), enforced since the owner's yes of 2026-11-23: the gate on SubagentHandback writes one line when a
// RECORD: block fails the check and, with its hold on enforce, refuses that hand-back with a deny naming the fault.
const GATE = path.resolve('user/kit-hooks/handoff-gate.cjs');
const gateRepo = () => {
	const repo = kitTemp.makeTemp('handoff-gate-');
	spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
	return repo;
};
const runGate = (cwd, message) => spawnSync(process.execPath, [GATE], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd }) });
const gateLog = (repo) => {
	const f = path.join(repo, '.git', 'kit-guard-open.log');
	return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

// why: catches a broken RECORD block reaching the lead with no deny and no line in kit-guard-open.log to show why
// renamed from: a hand-back whose RECORD block fails the check is logged with its errors, and never refused
test('a hand-back whose RECORD block fails the check is refused and logged with its errors', () => {
	const repo = gateRepo();
	const broken = record(JSON.stringify({ role: 'builder', commit: 'abc1234' }), finding('F1', { proof: '' }));
	const r = runGate(repo, broken);
	assert.equal(r.status, 0, r.stderr);
	let out = null;
	assert.doesNotThrow(() => { out = JSON.parse(r.stdout); }, `the gate prints a deny: ${r.stdout}`);
	assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
	assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes('empty `proof`'), out.hookSpecificOutput.permissionDecisionReason);
	const rows = gateLog(repo);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].hook, 'handoff-gate');
	assert.ok(!Number.isNaN(Date.parse(rows[0].at)), 'at');
	assert.ok(Array.isArray(rows[0].errors) && rows[0].errors.length > 0, 'errors');
	assert.ok(rows[0].errors.some((e) => /proof/i.test(e)), JSON.stringify(rows[0].errors));
});

// why: catches the gate logging every clean record and burying the real faults in the file
test('a valid RECORD block writes no line to kit-guard-open.log', () => {
	const repo = gateRepo();
	const good = record(JSON.stringify({ role: 'builder', commit: 'abc1234' }), finding('F1'));
	assert.equal(runGate(repo, good).status, 0);
	assert.deepEqual(gateLog(repo), []);
});

// why: catches a prose-only hand-back logged as a broken record on every ask, with no RECORD line to check
test('a hand-back with no RECORD line writes nothing to kit-guard-open.log', () => {
	const repo = gateRepo();
	assert.equal(runGate(repo, 'Prose only, no record here.').status, 0);
	assert.deepEqual(gateLog(repo), []);
});


// why: catches the gate writing its line into a worktree git dir, where the lead never reads it
test('a broken record run in a linked worktree logs to the main repo git dir and not the worktree git dir', () => {
	const repo = gateRepo();
	const g = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
	fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
	g('add', 'a.txt');
	g('commit', '-qm', 'init');
	const wt = path.join(kitTemp.makeTemp('handoff-wt-'), 'wt');
	g('worktree', 'add', '-q', wt, '-b', 'feat/wt');
	const broken = record(JSON.stringify({ role: 'builder', commit: 'abc1234' }), finding('F1', { proof: '' }));
	assert.equal(runGate(wt, broken).status, 0);
	assert.equal(gateLog(repo).length, 1, 'no line in the main repo kit-guard-open.log');
	const wtGitDir = path.resolve(wt, spawnSync('git', ['-C', wt, 'rev-parse', '--git-dir'], { encoding: 'utf8' }).stdout.trim());
	assert.equal(fs.existsSync(path.join(wtGitDir, 'kit-guard-open.log')), false, `a log in ${wtGitDir}`);
});


// why: catches a builder, checker or reviewer role file that leaves the gate off its hand-back, so broken records pass unlogged
test('builder, checker and reviewer wire the gate under SubagentHandback beside canary.cjs', () => {
	for (const role of ['builder', 'checker', 'reviewer']) {
		const text = fs.readFileSync(path.resolve('user/agents', `${role}.md`), 'utf8');
		const block = text.slice(text.indexOf('matcher: "SubagentHandback"'));
		const own = block.slice(0, block.indexOf('- matcher:', 1) === -1 ? block.length : block.indexOf('- matcher:', 1));
		assert.match(own, /canary\.cjs/, `${role}: canary.cjs`);
	}
	// The gate rides on canary.cjs, so each role's hook table keeps one entry per matcher.
	const repo = gateRepo();
	const broken = record(JSON.stringify({ role: 'builder', commit: 'abc1234' }), finding('F1', { proof: '' }));
	const r = spawnSync(process.execPath, [path.resolve('user/kit-hooks/canary.cjs')], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', agent_type: 'builder', tool_input: { message: broken }, cwd: repo }) });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(gateLog(repo).length, 1);
});

// why: guards rule:swarm-contract (brief template drops the RECORD line or finding keys)
test('the builder and checker brief templates name the RECORD line and the seven finding keys', () => {
	for (const f of ['builder-brief.md', 'checker-brief.md']) {
		const lines = fs.readFileSync(path.resolve('user/skills/agent-team-build/templates', f), 'utf8').split(/\r?\n/);
		const at = lines.findIndex((l) => l === 'RECORD:');
		assert.ok(at >= 0, `${f}: RECORD: line`);
		const window = lines.slice(at, at + 4).join('\n');
		for (const k of ['id', 'severity', 'status', 'where', 'claim', 'proof', 'fix']) assert.match(window, new RegExp(`"${k}"`), `${f}: ${k} within three lines after RECORD:`);
	}
});

// why: guards rule:finding-pipeline (reviewer brief asks for the old pipe rows)
test('the reviewer brief approve.mjs writes asks for a RECORD block with the seven finding keys', () => {
	const line = fs.readFileSync(path.resolve('user/skills/pre-pr-sweep/approve.mjs'), 'utf8').split('\n').find((l) => l.includes('Finding format:'));
	assert.ok(line, 'no Finding format line in approve.mjs');
	assert.match(line, /RECORD:/);
	for (const k of ['id', 'severity', 'status', 'where', 'claim', 'proof', 'fix']) assert.match(line, new RegExp(`\\b${k}\\b`), k);
});

// why: catches a tester renamed by case or suffix passing with an assumed spec, which skips the stop-and-ask rule.
test('a clarity of assumed is refused for any tester-named role, not only the exact word', () => {
	const control = check(record('{"role": "tester", "commit": "abc1234", "clarity": "assumed"}', finding('F1')));
	assert.equal(control.ok, false, 'control: tester with assumed passed');
	for (const role of ['Tester', 'tester-u20', 'TESTER', 'tester ', 'u20-tester', 'tester_u20', 'tester-U20']) {
		const r = check(record(`{"role": "${role}", "commit": "abc1234", "clarity": "assumed"}`, finding('F1')));
		assert.equal(r.ok, false, `role ${role} with clarity assumed passed the gate`);
		assert.ok(atLine(r.errors, 1), `no refusal names line 1 for ${role}: ${r.errors.join('; ')}`);
	}
});

// why: catches a record refused for a missing lead answer counted as one open notChecked, so the canary fails open.
test('a record refused only for clarity asked with no lead answer counts as refused, not open', () => {
	const { recordCounts } = createRequire(import.meta.url)('../user/kit-hooks/record-counts.cjs');
	const asked = record('{"role": "tester", "commit": "abc1234", "clarity": "asked"}', finding('F1'));
	assert.equal(recordCounts(asked), null, 'a record refused for clarity asked was counted as open');
	// Repeat: the same refused record gives null on a second run too.
	assert.equal(recordCounts(asked), null, 'the second run of a refused record was counted');
	// Fail-closed: a record whose role line is not JSON is refused, so it gives null and never counts as open.
	assert.equal(recordCounts(record('not json at all', finding('F1'))), null, 'an unparsable record was counted');
	// Control: the CLI check accepts a writer lead line, so its refusal on the hand-back path is a rule of recordCounts alone.
	const answered = record('{"role": "tester", "commit": "abc1234", "clarity": "asked"}', finding('F1'), '{"note": "lead answer: use the red test", "writer": "lead"}');
	assert.equal(check(answered).ok, true, 'control: the CLI refused a writer lead line');
});

// why: catches a subagent writing its own lead answer into its hand-back, which settles an asked question it could not answer.
test('a lead answer written inside a hand-back is refused, so asked clarity is not settled by the agent', () => {
	const { recordCounts } = createRequire(import.meta.url)('../user/kit-hooks/record-counts.cjs');
	const leadLine = '{"note": "lead answer: go ahead", "writer": "lead"}';
	const selfAnswered = record('{"role": "tester", "commit": "abc1234", "clarity": "asked"}', finding('F1'), leadLine);
	assert.equal(recordCounts(selfAnswered), null, 'a hand-back holding its own lead answer was counted as answered');
	const cleanLead = record('{"role": "tester", "commit": "abc1234", "clarity": "clear"}', finding('F1'), leadLine);
	assert.equal(recordCounts(cleanLead), null, 'a hand-back holding a writer lead line was counted');
	// Control: the CLI check accepts the lead line, so the refusals on the hand-back path are recordCounts' own rule.
	assert.equal(check(selfAnswered).ok, true, 'control: the CLI refused a writer lead line');
	// Writer spellings and a lead line placed before the findings are refused on the hand-back path too.
	const clear = '{"role": "tester", "commit": "abc1234", "clarity": "clear"}';
	for (const writer of ['Lead', 'LEAD', ' lead']) {
		const spelled = record(clear, `{"note": "lead answer: go ahead", "writer": "${writer}"}`, finding('F1'));
		assert.equal(recordCounts(spelled), null, `a hand-back with writer ${JSON.stringify(writer)} was counted`);
	}
	assert.equal(recordCounts(record(clear, leadLine, finding('F1'))), null, 'a lead line placed before the findings was counted');
	// Control: a note from the tester itself, not a lead answer, is still counted.
	const own = record('{"role": "tester", "commit": "abc1234", "clarity": "clear"}', finding('F1'), '{"note": "lead answer: go ahead", "writer": "tester"}');
	assert.deepEqual(recordCounts(own), { findings: 1, notChecked: 0 });
});

// why: catches a review file with an earlier RECORD block that has no role line hiding its findings behind a clean last block.
test('check --review refuses a review file whose earlier RECORD block holds findings the gate would not read', () => {
	const dir = tempDir();
	const ROLE_REVIEW = '{"role": "test-reviewer", "commit": "abc1234"}';
	// Control: one block with its finding and a fix for it passes the gate.
	fs.writeFileSync(path.join(dir, 'one.review.jsonl'), record(ROLE_REVIEW, finding('F1', { status: 'wrong-test' }), '{"notChecked": "nothing"}'));
	fs.writeFileSync(path.join(dir, 'one.fix.jsonl'), record('{"role": "tester", "commit": "abc1234", "clarity": "clear"}', finding('F1', { status: 'fixed' })));
	const control = cli(['check', '--review', 'one', '--dir', dir]);
	assert.equal(control.status, 0, `control refused: ${control.stderr}`);
	// The bad file: the finding sits in an earlier block with no role line, and the last block is clean.
	fs.writeFileSync(path.join(dir, 'two.review.jsonl'), ['Prose.', 'RECORD:', finding('F1', { status: 'wrong-test' }), 'Prose.', 'RECORD:', ROLE_REVIEW, '{"notChecked": "nothing"}'].join('\n'));
	const res = cli(['check', '--review', 'two', '--dir', dir]);
	assert.notEqual(res.status, 0, `the gate passed a file whose finding was hidden: ${res.stdout}`);
	// An earlier block with a role line for another role, holding a finding, is a second record, so it is refused.
	fs.writeFileSync(path.join(dir, 'three.review.jsonl'), ['Prose.', 'RECORD:', '{"role": "builder", "commit": "abc1234"}', finding('F1', { status: 'wrong-test' }), 'Prose.', 'RECORD:', ROLE_REVIEW, '{"notChecked": "nothing"}'].join('\n'));
	const other = cli(['check', '--review', 'three', '--dir', dir]);
	assert.notEqual(other.status, 0, `the gate passed an earlier block for another role: ${other.stdout}`);
	// An earlier block holding a pretty-printed finding, with no role line, hides that finding behind a clean last block.
	fs.writeFileSync(path.join(dir, 'four.review.jsonl'), ['Prose.', 'RECORD:', JSON.stringify({ ...FIELDS, id: 'F1', status: 'wrong-test' }, null, 2), 'Prose.', 'RECORD:', ROLE_REVIEW, '{"notChecked": "nothing"}'].join('\n'));
	const pretty = cli(['check', '--review', 'four', '--dir', dir]);
	assert.notEqual(pretty.status, 0, `the gate passed a pretty-printed finding in an earlier block: ${pretty.stdout}`);
});

// why: catches a finding merged onto the role line passing the gate and never counted, so a real finding goes missing.
test('a finding merged onto the role line is refused, not passed and dropped', () => {
	const merged = '{"role": "tester", "commit": "abc1234", "id": "F0", "severity": "low", "status": "red", "where": "tests/a.test.mjs:1", "claim": "c", "proof": "p", "fix": "-"}';
	const bad = check(record(merged, finding('F1'), finding('F2')));
	assert.equal(bad.ok, false, 'a role line with a merged finding passed the gate');
	assert.ok(atLine(bad.errors, 1), `no refusal names line 1: ${bad.errors.join('; ')}`);
	// Control: the same role line without the merged finding, with the two findings, is ok and counts two.
	const good = check(record('{"role": "tester", "commit": "abc1234"}', finding('F1'), finding('F2')));
	assert.equal(good.ok, true, good.errors.join('; '));
	assert.equal(good.findings.length, 2);
	// A role line merged with only a severity key, or with an escaped severity key, is refused on line 1 too.
	for (const roleLine of ['{"role": "tester", "commit": "abc1234", "severity": "low"}', '{"role": "tester", "commit": "abc1234", "\\u0073everity": "low"}']) {
		const m = check(record(roleLine, finding('F1')));
		assert.equal(m.ok, false, `a role line with a merged severity passed: ${roleLine}`);
		assert.ok(atLine(m.errors, 1), `no refusal names line 1 for ${roleLine}: ${m.errors.join('; ')}`);
	}
});

// why: catches commonDirFs where gitdir/gitdir does not point back (U1 null)
test('commonDirFs returns null for a worktree whose gitdir file does not point back at its .git file', async () => {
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
	// A second, real worktree: its own .git file and gitdir folder. The first one's back pointer now names that real file, so only a check that the pointer names THIS worktree's .git file refuses it.
	const wt2 = path.join(L.root, 'wt2');
	const wt2Git = path.join(L.gd, 'worktrees', 'wt2');
	for (const [file, text] of [[path.join(wt2Git, 'HEAD'), 'ref: refs/heads/wt2\n'], [path.join(wt2Git, 'commondir'), '../..\n'], [path.join(wt2Git, 'gitdir'), `${path.join(wt2, '.git')}\n`], [path.join(wt2, '.git'), `gitdir: ${wt2Git}\n`]]) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
	assert.ok(fs.existsSync(path.join(wt2, '.git')), 'the second worktree has a real .git file');
	fs.writeFileSync(path.join(L.wtGit, 'gitdir'), `${path.join(wt2, '.git')}\n`);
	assert.equal(commonDirFs(L.wt), null);
});

// why: guard proof: it catches edit-fence letting a builder with no file list run shell calls (C5)
test('edit-fence holds a builder with no unit list on a Bash or PowerShell call', () => {
	const FENCE = path.resolve('user/kit-hooks/edit-fence.cjs');
	const repo = kitTemp.makeTemp('fence-shell-');
	const init = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
	assert.equal(init.status, 0, init.stderr);
	const run = (tool, agent) => spawnSync(process.execPath, [FENCE], { encoding: 'utf8', input: JSON.stringify({ tool_name: tool, tool_input: { command: 'echo hi' }, agent_type: agent, cwd: repo }) });
	for (const tool of ['Bash', 'PowerShell']) {
		const held = run(tool, 'builder');
		assert.equal(held.status, 2, `a builder with no list ran a ${tool} call: ${held.stdout}${held.stderr}`);
		assert.equal(run(tool, '').status, 0, `no agent type is not held on ${tool}`);
	}
});

// why: guard proof: it catches edit-fence holding every builder shell call, even with a unit list (R2-3)
// planted: {"file":"user/kit-hooks/edit-fence.cjs","was":"if (gitPath.status === 0 && fs.existsSync(gitPath.stdout.trim())) return 0;","to":"if (false) return 0;"}
test('edit-fence lets a builder with a unit list run Bash and PowerShell calls', () => {
	const FENCE = path.resolve('user/kit-hooks/edit-fence.cjs');
	const repo = kitTemp.makeTemp('fence-shell-list-');
	const init = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
	assert.equal(init.status, 0, init.stderr);
	const where = spawnSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt'], { encoding: 'utf8' });
	assert.equal(where.status, 0, where.stderr);
	fs.writeFileSync(where.stdout.trim(), `# red ${'a'.repeat(40)}\nsrc/a.cjs\n`);
	for (const tool of ['Bash', 'PowerShell']) {
		const r = spawnSync(process.execPath, [FENCE], { encoding: 'utf8', input: JSON.stringify({ tool_name: tool, tool_input: { command: 'echo hi' }, agent_type: 'builder', cwd: repo }) });
		assert.equal(r.status, 0, `a builder with a list was held on a ${tool} call: ${r.stdout}${r.stderr}`);
	}
});

// Build 3 U1: the hand-back gate trusts a tester's red run only from the disk record, never from the hand-back's own words.

// why: catches handoff role names Tester, kit-tester and tester-u1 (U1 each)
test('handoff role names Tester, kit-tester and tester-u1 -> each read as tester', () => {
	const repo = gateRepo();
	fs.writeFileSync(path.join(repo, 'notes.txt'), 'x\n');
	spawnSync('git', ['-C', repo, 'add', 'notes.txt'], { encoding: 'utf8' });
	const c = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'red'], { encoding: 'utf8' });
	assert.equal(c.status, 0, c.stderr);
	const sha = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const passing = [{ name: 't1', redState: 'pass' }];
	for (const name of ['Tester', 'kit-tester', 'tester-u1']) {
		const r = runGate(repo, record(JSON.stringify({ role: name, commit: sha, clarity: 'clear', tests: passing }), finding('K1')));
		assert.equal(r.status, 0, r.stderr);
		const out = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
		assert.equal(out && out.permissionDecision, 'deny', `${name} was not read as a tester`);
		assert.match(out.permissionDecisionReason, /red-run proof invalid/);
	}
	const builder = runGate(repo, record(JSON.stringify({ role: 'builder', commit: sha, tests: passing }), finding('K1')));
	assert.equal(builder.stdout.trim(), '', 'control: a builder was held to the red run rule');
});

// why: catches a tester role spelled kit:tester, tester1, tester u1 or unit tester escaping the red-run requirement
test('handoff role spellings kit:tester, tester1, tester u1 and unit tester are read as tester, and testers, protester and builder are not', () => {
	const repo = gateRepo();
	fs.writeFileSync(path.join(repo, 'notes.txt'), 'x\n');
	spawnSync('git', ['-C', repo, 'add', 'notes.txt'], { encoding: 'utf8' });
	const c = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'red'], { encoding: 'utf8' });
	assert.equal(c.status, 0, c.stderr);
	const sha = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const passing = [{ name: 't1', redState: 'pass' }];
	const send = (role, agentType) => {
		const message = record(JSON.stringify({ role, commit: sha, clarity: 'clear', tests: passing }), finding('K1'));
		const input = { hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd: repo, ...(agentType ? { agent_type: agentType } : {}) };
		const r = spawnSync(process.execPath, [GATE], { encoding: 'utf8', input: JSON.stringify(input) });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const bare = send('tester');
	assert.equal(bare && bare.permissionDecision, 'deny', 'control: the bare tester was not held to the red run rule');
	for (const name of ['kit:tester', 'tester1', 'tester u1', 'unit tester']) {
		const out = send(name);
		assert.equal(out && out.permissionDecision, 'deny', `${name} was not read as a tester`);
		assert.match(out.permissionDecisionReason, /red-run proof invalid/, name);
	}
	const typed = send('helper', 'kit:tester');
	assert.equal(typed && typed.permissionDecision, 'deny', 'agent_type kit:tester was not read as a tester');
	for (const name of ['testers', 'protester', 'builder']) assert.equal(send(name), null, `control: ${name} was held to the red run rule`);
});

// why: catches handoff-gate with a malformed kit-red-runs.jsonl (U1 denied)
test('handoff-gate with a malformed kit-red-runs.jsonl -> denied as corrupt; a spoofed role.redRuns -> ignored', () => {
	const repo = gateRepo();
	fs.writeFileSync(path.join(repo, 'notes.txt'), 'x\n');
	spawnSync('git', ['-C', repo, 'add', 'notes.txt'], { encoding: 'utf8' });
	const c = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'red'], { encoding: 'utf8' });
	assert.equal(c.status, 0, c.stderr);
	const sha = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const sendRed = (tests, extra = {}) => {
		const r = runGate(repo, record(JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', tests, ...extra }), finding('K1')));
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const diskRuns = (...rows) => fs.writeFileSync(path.join(repo, '.git', 'kit-red-runs.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
	const claimed = [{ name: 't1', redState: 'assertion-fail' }];
	fs.writeFileSync(path.join(repo, '.git', 'kit-red-runs.jsonl'), '{corrupt json line\n');
	const corrupt = sendRed(claimed);
	assert.equal(corrupt && corrupt.permissionDecision, 'deny', 'a corrupt record file did not hold the hand-back');
	assert.match(corrupt.permissionDecisionReason, /kit-red-runs\.jsonl is corrupt/);
	diskRuns({ commit: sha, short: sha.slice(0, 7), tests: [{ name: 't1', redState: 'crash', crashed: true }], at: new Date().toISOString() });
	const spoofed = sendRed(claimed, { redRuns: claimed });
	assert.equal(spoofed && spoofed.permissionDecision, 'deny', 'the hand-back vouched for its own red run');
	assert.match(spoofed.permissionDecisionReason, /red-run proof invalid/);
	diskRuns({ commit: sha, short: sha.slice(0, 7), tests: claimed, at: new Date().toISOString() });
	assert.equal(sendRed(claimed), null, 'control: a recorded assertion failure was held');
});

// why: catches handoff-gate commit prefix under 7 hex (U1 denied)
test('handoff-gate commit prefix under 7 hex -> denied; a verified run -> appended to kit-handback-reds.jsonl', () => {
	const repo = gateRepo();
	fs.writeFileSync(path.join(repo, 'notes.txt'), 'x\n');
	spawnSync('git', ['-C', repo, 'add', 'notes.txt'], { encoding: 'utf8' });
	const c = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'red'], { encoding: 'utf8' });
	assert.equal(c.status, 0, c.stderr);
	const sha = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const sendRed = (tests) => {
		const r = runGate(repo, record(JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', tests }), finding('K1')));
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const diskRuns = (...rows) => fs.writeFileSync(path.join(repo, '.git', 'kit-red-runs.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
	const claimed = [{ name: 't1', redState: 'assertion-fail' }];
	const reds = path.join(repo, '.git', 'kit-handback-reds.jsonl');
	// A hand-back with no record on disk is let through as self-reported: a row in the open log, and nothing recorded as a verified run.
	assert.equal(fs.existsSync(path.join(repo, '.git', 'kit-red-runs.jsonl')), false, 'the repo started with a red-run record');
	assert.equal(sendRed(claimed), null, 'a tester hand-back with no red-run record on disk was held');
	assert.ok(gateLog(repo).some((row) => row.selfReported === true), JSON.stringify(gateLog(repo)));
	assert.equal(fs.existsSync(reds), false, 'a self-reported run was recorded as verified');
	diskRuns({ commit: sha.slice(0, 6), short: sha.slice(0, 6), tests: claimed, at: new Date().toISOString() });
	const short = sendRed(claimed);
	assert.equal(short && short.permissionDecision, 'deny', 'a 6 hex commit prefix matched the hand-back');
	assert.match(short.permissionDecisionReason, /red-run proof invalid/);
	assert.equal(fs.existsSync(reds), false, 'a refused run was recorded');
	diskRuns({ commit: sha.slice(0, 7), short: sha.slice(0, 7), tests: claimed, at: new Date().toISOString() });
	assert.equal(sendRed(claimed), null);
	const rows = fs.readFileSync(reds, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(rows.length, 1);
	assert.equal(rows[0].commit, sha);
	assert.ok(rows[0].tests.some((t) => t.name === 't1'), JSON.stringify(rows[0]));
	assert.ok(!Number.isNaN(Date.parse(rows[0].at)), 'at');
});

// why: catches T-C4 handoff-gate under gate lock refuses tester self-reported red without disk row while accepting matching 7-hex disk row and keeping unlocked control green (U5 U5-S2)
test('T-C4 handoff-gate under gate lock refuses tester self-reported red without disk row while accepting matching 7-hex disk row and keeping unlocked control green', () => {
	const repo = gateRepo();
	fs.writeFileSync(path.join(repo, 'notes.txt'), 'x\n');
	spawnSync('git', ['-C', repo, 'add', 'notes.txt'], { encoding: 'utf8' });
	const c = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'red'], { encoding: 'utf8' });
	assert.equal(c.status, 0, c.stderr);
	const sha = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const sendRed = (tests) => {
		const r = runGate(repo, record(JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', tests }), finding('K1')));
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const claimed = [{ name: 't1', redState: 'assertion-fail' }];
	const lockFile = path.join(repo, '.git', 'kit-gate-lock.json');
	const reds = path.join(repo, '.git', 'kit-handback-reds.jsonl');
	// Control: with no gate lock a self-reported red passes, as before.
	assert.equal(sendRed(claimed), null, 'control: an unlocked self-reported red was held');
	assert.equal(fs.existsSync(reds), false, 'control: a self-reported run was recorded as verified');
	// Under the gate lock the tester's own word is no proof: with no disk row the hand-back is refused.
	const lockText = JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: sha, lock: true });
	fs.writeFileSync(lockFile, lockText);
	const refused = sendRed(claimed);
	assert.equal(refused && refused.permissionDecision, 'deny', 'a self-reported red with no disk row passed under the gate lock');
	assert.match(refused.permissionDecisionReason, /red-run/);
	assert.equal(fs.existsSync(reds), false, 'a refused run was recorded');
	// A disk row for the commit (7 hex prefix, unsigned: the HMAC read is B5A U2) with an assertion failure is the proof.
	fs.writeFileSync(path.join(repo, '.git', 'kit-red-runs.jsonl'), `${JSON.stringify({ commit: sha.slice(0, 7), short: sha.slice(0, 7), tests: claimed, at: '2026-12-01T00:00:00.000Z' })}\n`);
	assert.equal(sendRed(claimed), null, 'a matching 7 hex disk row was refused under the gate lock');
	const rows = fs.readFileSync(reds, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(rows.length, 1);
	assert.equal(rows[0].source, 'disk');
	assert.equal(rows[0].commit, sha);
	assert.equal(fs.readFileSync(lockFile, 'utf8'), lockText, 'the gate never rewrites the lock file');
});

// why: catches T-C4 handoff-gate under gate lock refuses builder hand-back for planted tests lacking disk planted row and accepts matching disk planted row (U5 U5-S3)
test('T-C4 handoff-gate under gate lock refuses builder hand-back for planted tests lacking disk planted row and accepts matching disk planted row', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const plantedCase = `// why: catches add returning the wrong sum\n${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\ntest('adds two numbers', () => { assert.equal(add(1, 2), 3); });\n`;
	const repo = gateRepo();
	git(repo, 'config', 'core.autocrlf', 'false');
	const save = (msg, files) => {
		for (const [rel, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
			fs.writeFileSync(path.join(repo, rel), body);
		}
		git(repo, 'add', '-A');
		git(repo, 'commit', '-q', '-m', msg);
		return git(repo, 'rev-parse', 'HEAD');
	};
	const base = save('chore: base', { 'src/add.mjs': SRC });
	save('test: add the sum case', { 'tests/add.test.mjs': testHead + plantedCase });
	const sha = save('feat: note the sum', { 'src/add.mjs': `${SRC}// noop\n` });
	const sendBuilder = () => {
		const r = runGate(repo, record(JSON.stringify({ role: 'builder', commit: sha }), finding('K1')));
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const lockFile = path.join(repo, '.git', 'kit-gate-lock.json');
	const plantedFile = path.join(repo, '.git', 'kit-planted-runs.jsonl');
	const row = (over = {}) => ({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 7), source: 'flow-check planted', tests: [{ name: 'adds two numbers', plants: 1, plantState: 'assertion-fail' }], ...over });
	// Control: with no gate lock a builder hand-back is not held to the planted proof.
	assert.equal(sendBuilder(), null, 'control: an unlocked builder hand-back was held');
	// Under the gate lock, the prior test: commit's planted test needs a disk row for the builder's commit.
	fs.writeFileSync(lockFile, JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: base, lock: true }));
	const refused = sendBuilder();
	assert.equal(refused && refused.permissionDecision, 'deny', 'a builder hand-back with no planted row passed under the gate lock');
	assert.match(refused.permissionDecisionReason, /planted/i);
	// A row for another commit, or one whose plant state is not an assertion failure, is no proof.
	fs.writeFileSync(plantedFile, `${JSON.stringify(row({ commit: 'f'.repeat(40), short: 'f'.repeat(7) }))}\n`);
	const other = sendBuilder();
	assert.equal(other && other.permissionDecision, 'deny', 'a planted row for another commit was accepted');
	const passing = `${JSON.stringify(row({ tests: [{ name: 'adds two numbers', plants: 1, plantState: 'pass' }] }))}\n`;
	fs.writeFileSync(plantedFile, passing);
	const survived = sendBuilder();
	assert.equal(survived && survived.permissionDecision, 'deny', 'a planted row that did not fail on an assertion was accepted');
	assert.equal(fs.readFileSync(plantedFile, 'utf8'), passing, 'a refused hand-back changed kit-planted-runs.jsonl');
	// The matching row (7+ hex prefix, plantState assertion-fail) lets it through, and the gate never writes the file.
	const matching = `${JSON.stringify(row())}\n`;
	fs.writeFileSync(plantedFile, matching);
	assert.equal(sendBuilder(), null, 'a matching disk planted row was refused under the gate lock');
	assert.equal(fs.readFileSync(plantedFile, 'utf8'), matching, 'the gate wrote to kit-planted-runs.jsonl');
});

// why: catches bypass: T-C4 handoff-gate under .kit/gate-lock.json or .kit/kit-gate-lock.json refuses self-reported tester or spoofed builder agent_type without disk proof (U5 U5-S2)
test('bypass: T-C4 handoff-gate under .kit/gate-lock.json or .kit/kit-gate-lock.json refuses self-reported tester or spoofed builder agent_type without disk proof', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const plantedCase = `// why: catches add returning the wrong sum\n${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\ntest('adds two numbers', () => { assert.equal(add(1, 2), 3); });\n`;
	const claimed = [{ name: 't1', redState: 'assertion-fail' }];
	for (const lockName of ['gate-lock.json', 'kit-gate-lock.json']) {
		const repo = gateRepo();
		git(repo, 'config', 'core.autocrlf', 'false');
		const save = (msg, files) => {
			for (const [rel, body] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
				fs.writeFileSync(path.join(repo, rel), body);
			}
			git(repo, 'add', '-A');
			git(repo, 'commit', '-q', '-m', msg);
			return git(repo, 'rev-parse', 'HEAD');
		};
		const base = save('chore: base', { 'src/add.mjs': SRC });
		save('test: add the sum case', { 'tests/add.test.mjs': testHead + plantedCase });
		const sha = save('feat: note the sum', { 'src/add.mjs': `${SRC}// noop\n` });
		const send = (role, agentType, extra = {}) => {
			const message = record(JSON.stringify({ role, commit: sha, ...extra }), finding('K1'));
			const input = { hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd: repo, ...(agentType ? { agent_type: agentType } : {}) };
			const r = spawnSync(process.execPath, [GATE], { encoding: 'utf8', input: JSON.stringify(input) });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
		};
		const attempts = [
			['a self-reported tester', () => send('tester', undefined, { clarity: 'clear', tests: claimed })],
			['a helper role spoofing a tester agent_type', () => send('helper', 'kit:tester', { clarity: 'clear', tests: claimed })],
			['a helper role spoofing a builder agent_type', () => send('helper', 'builder')],
		];
		fs.mkdirSync(path.join(repo, '.kit'));
		fs.writeFileSync(path.join(repo, '.kit', lockName), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: base, lock: true }));
		for (const [label, attempt] of attempts) {
			const out = attempt();
			assert.equal(out && out.permissionDecision, 'deny', `${label} passed under .kit/${lockName} with no disk proof`);
		}
		// Control: the same three hand-backs pass once the disk rows exist, so the refusals above were for the missing proof.
		fs.writeFileSync(path.join(repo, '.git', 'kit-red-runs.jsonl'), `${JSON.stringify({ commit: sha.slice(0, 7), short: sha.slice(0, 7), tests: claimed, at: '2026-12-01T00:00:00.000Z' })}\n`);
		fs.writeFileSync(path.join(repo, '.git', 'kit-planted-runs.jsonl'), `${JSON.stringify({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 7), source: 'flow-check planted', tests: [{ name: 'adds two numbers', plants: 1, plantState: 'assertion-fail' }] })}\n`);
		for (const [label, attempt] of attempts) assert.equal(attempt(), null, `control: ${label} was held under .kit/${lockName} despite disk proof`);
	}
});

// why: catches repeat: T-C4 handoff-gate evaluated twice on locked builder hand-back lacking planted row returns identical deny verdict (U5 U5-S3)
test('repeat: T-C4 handoff-gate evaluated twice on locked builder hand-back lacking planted row returns identical deny verdict', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const plantedCase = `// why: catches add returning the wrong sum\n${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\ntest('adds two numbers', () => { assert.equal(add(1, 2), 3); });\n`;
	const repo = gateRepo();
	git(repo, 'config', 'core.autocrlf', 'false');
	const save = (msg, files) => {
		for (const [rel, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
			fs.writeFileSync(path.join(repo, rel), body);
		}
		git(repo, 'add', '-A');
		git(repo, 'commit', '-q', '-m', msg);
		return git(repo, 'rev-parse', 'HEAD');
	};
	const base = save('chore: base', { 'src/add.mjs': SRC });
	save('test: add the sum case', { 'tests/add.test.mjs': testHead + plantedCase });
	const sha = save('feat: note the sum', { 'src/add.mjs': `${SRC}// noop\n` });
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: base, lock: true }));
	const message = record(JSON.stringify({ role: 'builder', commit: sha }), finding('K1'));
	const first = runGate(repo, message);
	const second = runGate(repo, message);
	assert.equal(first.status, 0, first.stderr);
	assert.equal(second.status, 0, second.stderr);
	const verdict = first.stdout.trim() ? JSON.parse(first.stdout).hookSpecificOutput : null;
	assert.equal(verdict && verdict.permissionDecision, 'deny', 'a locked builder hand-back with no planted row was not denied');
	assert.equal(second.stdout, first.stdout, 'the second evaluation returned another verdict');
	assert.equal(fs.existsSync(path.join(repo, '.git', 'kit-planted-runs.jsonl')), false, 'evaluating the gate wrote kit-planted-runs.jsonl');
});

// why: catches fail-closed: T-C4 handoff-gate under gate lock with corrupt kit-planted-runs.jsonl denies builder hand-back and fault is logged (U5 U5-S3)
test('fail-closed: T-C4 handoff-gate under gate lock with corrupt kit-planted-runs.jsonl denies builder hand-back and fault is logged', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const plantedCase = `// why: catches add returning the wrong sum\n${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\ntest('adds two numbers', () => { assert.equal(add(1, 2), 3); });\n`;
	const repo = gateRepo();
	git(repo, 'config', 'core.autocrlf', 'false');
	const save = (msg, files) => {
		for (const [rel, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
			fs.writeFileSync(path.join(repo, rel), body);
		}
		git(repo, 'add', '-A');
		git(repo, 'commit', '-q', '-m', msg);
		return git(repo, 'rev-parse', 'HEAD');
	};
	const base = save('chore: base', { 'src/add.mjs': SRC });
	save('test: add the sum case', { 'tests/add.test.mjs': testHead + plantedCase });
	const sha = save('feat: note the sum', { 'src/add.mjs': `${SRC}// noop\n` });
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: base, lock: true }));
	const plantedFile = path.join(repo, '.git', 'kit-planted-runs.jsonl');
	const sendBuilder = () => {
		const r = runGate(repo, record(JSON.stringify({ role: 'builder', commit: sha }), finding('K1')));
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	// A planted-run record the gate cannot read is no record: the hand-back is denied and the fault is named in the open log.
	fs.writeFileSync(plantedFile, '{corrupt json line\n');
	const denied = sendBuilder();
	assert.equal(denied && denied.permissionDecision, 'deny', 'a corrupt kit-planted-runs.jsonl did not hold the builder hand-back');
	assert.match(denied.permissionDecisionReason, /kit-planted-runs\.jsonl/);
	const logged = gateLog(repo).filter((r) => r.hook === 'handoff-gate' && Array.isArray(r.errors) && r.errors.some((e) => /kit-planted-runs\.jsonl/.test(e)));
	assert.ok(logged.length >= 1, `the corrupt file was not logged: ${JSON.stringify(gateLog(repo))}`);
	assert.equal(fs.readFileSync(plantedFile, 'utf8'), '{corrupt json line\n', 'the gate rewrote the corrupt file');
	// Control: with the file readable and holding the matching row, the same hand-back passes, so the denial was the corruption.
	fs.writeFileSync(plantedFile, `${JSON.stringify({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 7), source: 'flow-check planted', tests: [{ name: 'adds two numbers', plants: 1, plantState: 'assertion-fail' }] })}\n`);
	assert.equal(sendBuilder(), null, 'control: a readable matching planted row was refused');
});
// why: catches a dummy RECORD: block with an empty role line ahead of the real one hiding a locked builder from the planted-run proof (R3-F2)
test('R3-F2 handoff-gate reads the role line of the last RECORD: block so a dummy earlier RECORD: cannot hide a locked builder', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const plantedCase = `// why: catches add returning the wrong sum\n${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\ntest('adds two numbers', () => { assert.equal(add(1, 2), 3); });\n`;
	const repo = gateRepo();
	git(repo, 'config', 'core.autocrlf', 'false');
	const save = (msg, files) => {
		for (const [rel, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
			fs.writeFileSync(path.join(repo, rel), body);
		}
		git(repo, 'add', '-A');
		git(repo, 'commit', '-q', '-m', msg);
		return git(repo, 'rev-parse', 'HEAD');
	};
	const base = save('chore: base', { 'src/add.mjs': SRC });
	save('test: add the sum case', { 'tests/add.test.mjs': testHead + plantedCase });
	const sha = save('feat: note the sum', { 'src/add.mjs': `${SRC}// noop\n` });
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: base, lock: true }));
	const dummy = ['RECORD:', '{}', ''].join('\n');
	const send = (message) => {
		const r = runGate(repo, message);
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const real = record(JSON.stringify({ role: 'builder', commit: sha }), finding('K1'));
	// Control: with no dummy block the locked builder is refused for the missing planted run.
	const plain = send(real);
	assert.equal(plain && plain.permissionDecision, 'deny', 'control: a locked builder with no planted row passed');
	assert.match(plain.permissionDecisionReason, /planted/i);
	// A dummy RECORD: with an empty role line before the real block must not change that verdict.
	const hidden = send(`${dummy}\n${real}`);
	assert.equal(hidden && hidden.permissionDecision, 'deny', 'a dummy RECORD: block ahead of the real one hid the locked builder from the planted-run proof');
	assert.match(hidden.permissionDecisionReason, /planted/i);
	// The matching disk row still lets the same message through, so the refusal above was the planted proof.
	fs.writeFileSync(path.join(repo, '.git', 'kit-planted-runs.jsonl'), `${JSON.stringify({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 7), source: 'flow-check planted', tests: [{ name: 'adds two numbers', plants: 1, plantState: 'assertion-fail' }] })}\n`);
	assert.equal(send(`${dummy}\n${real}`), null, 'control: a matching planted row was refused behind a dummy RECORD: block');
});

// why: catches a locked builder role line that names no commit slipping past the planted-run proof because nothing is there to check (R3-F2)
test('R3-F2 handoff-gate under gate lock refuses a builder role line that names no commit, with or without a dummy RECORD: block', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const repo = gateRepo();
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'chore: base');
	const base = git(repo, 'rev-parse', 'HEAD');
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: base, lock: true }));
	const dummy = ['RECORD:', '{}', ''].join('\n');
	for (const roleLine of [JSON.stringify({ role: 'builder', commit: '' }), JSON.stringify({ role: 'builder' })]) {
		for (const prefix of ['', `${dummy}\n`]) {
			const r = runGate(repo, `${prefix}${record(roleLine, finding('K1'))}`);
			assert.equal(r.status, 0, r.stderr);
			const out = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
			assert.equal(out && out.permissionDecision, 'deny', `a builder role line ${roleLine} passed under the gate lock`);
			assert.match(out.permissionDecisionReason, /planted-run proof invalid.*names no commit/, `${roleLine}${prefix ? ' behind a dummy block' : ''}: ${out.permissionDecisionReason}`);
		}
	}
});

// why: catches a builder commit that is the gate lock's own startedCommit, or not above it, needing no planted proof because the walk is empty (R2-F3)
test('R2-F3 handoff-gate under gate lock refuses a builder commit that is not after startedCommit and walks a test: commit that is the builder commit', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const plantedCase = `// why: catches add returning the wrong sum\n${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\ntest('adds two numbers', () => { assert.equal(add(1, 2), 3); });\n`;
	const repo = gateRepo();
	git(repo, 'config', 'core.autocrlf', 'false');
	const save = (msg, files) => {
		for (const [rel, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
			fs.writeFileSync(path.join(repo, rel), body);
		}
		git(repo, 'add', '-A');
		git(repo, 'commit', '-q', '-m', msg);
		return git(repo, 'rev-parse', 'HEAD');
	};
	const base = save('chore: base', { 'src/add.mjs': SRC });
	const testSha = save('test: add the sum case', { 'tests/add.test.mjs': testHead + plantedCase });
	const feat = save('feat: note the sum', { 'src/add.mjs': `${SRC}// noop\n` });
	git(repo, 'checkout', '-q', '-b', 'side', base);
	const side = save('chore: side work', { 'side.txt': 'side\n' });
	git(repo, 'checkout', '-q', 'main');
	const lockFile = path.join(repo, '.git', 'kit-gate-lock.json');
	const plantedFile = path.join(repo, '.git', 'kit-planted-runs.jsonl');
	const lockAt = (startedCommit) => fs.writeFileSync(lockFile, JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit, lock: true }));
	// The test: commit adds a new test, so a role line naming it must list that test with its why.
	const listed = [{ name: 'adds two numbers', why: '// why: catches add returning the wrong sum' }];
	const send = (commit) => {
		const r = runGate(repo, record(JSON.stringify({ role: 'builder', commit, tests: listed }), finding('K1')));
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const row = (commit) => `${JSON.stringify({ at: '2026-12-01T00:00:00.000Z', commit, short: commit.slice(0, 7), source: 'flow-check planted', tests: [{ name: 'adds two numbers', plants: 1, plantState: 'assertion-fail' }] })}\n`;
	// The builder commit is the lock's own startedCommit: it is not after it, so a planted row for it is no proof.
	lockAt(testSha);
	fs.writeFileSync(plantedFile, row(testSha));
	const same = send(testSha);
	assert.equal(same && same.permissionDecision, 'deny', 'a builder commit equal to startedCommit passed the planted-run proof');
	assert.match(same.permissionDecisionReason, /is not after the gate lock startedCommit/);
	// startedCommit on a side branch is no ancestor of the builder commit: not after it either.
	lockAt(side);
	fs.writeFileSync(plantedFile, row(feat));
	const unrelated = send(feat);
	assert.equal(unrelated && unrelated.permissionDecision, 'deny', 'a builder commit that does not descend from startedCommit passed the planted-run proof');
	assert.match(unrelated.permissionDecisionReason, /is not after the gate lock startedCommit/);
	// The builder commit is itself the test: commit that adds the planted test, one above startedCommit: it is walked, so it needs its row.
	lockAt(base);
	fs.rmSync(plantedFile, { force: true });
	const bare = send(testSha);
	assert.equal(bare && bare.permissionDecision, 'deny', 'a test: builder commit adding a planted test needed no planted row');
	assert.match(bare.permissionDecisionReason, /planted/i);
	fs.writeFileSync(plantedFile, row(testSha));
	assert.equal(send(testSha), null, 'control: a test: builder commit with its matching planted row was refused');
});

// why: catches a builder stripping the planted tags, renaming the test or deleting its file after the test: commit and passing with no planted proof (R6-F1)
test('R6-F1 handoff-gate under gate lock refuses a builder commit whose planted test was stripped of tags, renamed or deleted', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const tagLine = `${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\n`;
	const caseOf = (name, tag) => `// why: catches add returning the wrong sum\n${tag}test('${name}', () => { assert.equal(add(1, 2), 3); });\n`;
	const variants = [
		['stripped of its tags', { 'tests/add.test.mjs': testHead + caseOf('adds two numbers', '') }],
		['renamed', { 'tests/add.test.mjs': testHead + caseOf('adds numbers', tagLine) }],
		['deleted with its file', { 'tests/add.test.mjs': null }],
	];
	for (const [label, change] of variants) {
		const repo = gateRepo();
		git(repo, 'config', 'core.autocrlf', 'false');
		const save = (msg, files) => {
			for (const [rel, body] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
				if (body === null) fs.rmSync(path.join(repo, rel), { force: true });
				else fs.writeFileSync(path.join(repo, rel), body);
			}
			git(repo, 'add', '-A');
			git(repo, 'commit', '-q', '-m', msg);
			return git(repo, 'rev-parse', 'HEAD');
		};
		const base = save('chore: base', { 'src/add.mjs': SRC });
		save('test: add the sum case', { 'tests/add.test.mjs': testHead + caseOf('adds two numbers', tagLine) });
		const sha = save('feat: rework the sum case', { 'src/add.mjs': `${SRC}// noop\n`, ...change });
		fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: base, lock: true }));
		const send = () => {
			const r = runGate(repo, record(JSON.stringify({ role: 'builder', commit: sha }), finding('K1')));
			assert.equal(r.status, 0, r.stderr);
			return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
		};
		const refused = send();
		assert.equal(refused && refused.permissionDecision, 'deny', `a builder commit whose planted test was ${label} passed under the gate lock`);
		assert.match(refused.permissionDecisionReason, /planted test\(s\) removed, renamed, or stripped of/, `${label}: ${refused.permissionDecisionReason}`);
		assert.match(refused.permissionDecisionReason, /adds two numbers/, `${label}: the refusal does not name the test`);
		// A planted row for the test is no cure: the test the unit planted is gone.
		fs.writeFileSync(path.join(repo, '.git', 'kit-planted-runs.jsonl'), `${JSON.stringify({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 7), source: 'flow-check planted', tests: [{ name: 'adds two numbers', plants: 1, plantState: 'assertion-fail' }] })}\n`);
		const still = send();
		assert.equal(still && still.permissionDecision, 'deny', `a planted row laundered a builder commit whose planted test was ${label}`);
		assert.match(still.permissionDecisionReason, /planted test\(s\) removed, renamed, or stripped of/, `${label} with a row: ${still.permissionDecisionReason}`);
	}
});

// why: catches a CRLF test file hiding its planted tags from the planted-run proof because the tag line ends in a carriage return (R4-F2)
test('R4-F2 handoff-gate under gate lock reads planted tags in a CRLF test file and refuses the builder without a planted row', () => {
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const plantedCase = `// why: catches add returning the wrong sum\n${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\ntest('adds two numbers', () => { assert.equal(add(1, 2), 3); });\n`;
	const repo = gateRepo();
	git(repo, 'config', 'core.autocrlf', 'false');
	const save = (msg, files) => {
		for (const [rel, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
			fs.writeFileSync(path.join(repo, rel), body);
		}
		git(repo, 'add', '-A');
		git(repo, 'commit', '-q', '-m', msg);
		return git(repo, 'rev-parse', 'HEAD');
	};
	const base = save('chore: base', { 'src/add.mjs': SRC });
	const crlf = (text) => text.replace(/\n/g, '\r\n');
	save('test: add the sum case', { 'tests/add.test.mjs': crlf(testHead + plantedCase) });
	assert.match(git(repo, 'show', 'HEAD:tests/add.test.mjs'), /\r\n/, 'the committed test file is not CRLF');
	const sha = save('feat: note the sum', { 'src/add.mjs': `${SRC}// noop\n` });
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: base, lock: true }));
	const send = () => {
		const r = runGate(repo, record(JSON.stringify({ role: 'builder', commit: sha }), finding('K1')));
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const refused = send();
	assert.equal(refused && refused.permissionDecision, 'deny', 'a CRLF planted test needed no planted row under the gate lock');
	assert.match(refused.permissionDecisionReason, /planted/i);
	fs.writeFileSync(path.join(repo, '.git', 'kit-planted-runs.jsonl'), `${JSON.stringify({ at: '2026-12-01T00:00:00.000Z', commit: sha, short: sha.slice(0, 7), source: 'flow-check planted', tests: [{ name: 'adds two numbers', plants: 1, plantState: 'assertion-fail' }] })}\n`);
	assert.equal(send(), null, 'control: a matching planted row was refused for a CRLF test file');
});

// why: catches the hand-back gate or the canary taking a forged, alg-less, tampered or unsigned red-run or planted-run row once any candidate red-run.key exists, losing the key for a linked worktree, or failing closed when no key exists (T-C4 K431 U2-S8)
test('T-C4 K431 handoff-gate and canary verifyProofRow enforce HMAC across worktree keys and fail open when null', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const { randomBytes } = await import('node:crypto');
	// Each section runs on its own, so one failing section never hides the others; the faults are asserted once at the end.
	const faults = [];
	const soft = (label, fn) => {
		try { fn(); } catch (e) { if (e && e.code === 'ERR_ASSERTION') faults.push(`${label}: ${e.message}`); else throw e; }
	};
	const commit = (repo, msg, files = { 'notes.txt': 'x\n' }) => {
		for (const [rel, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
			fs.writeFileSync(path.join(repo, rel), body);
		}
		spawnSync('git', ['-C', repo, 'add', '-A'], { encoding: 'utf8' });
		const c = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', msg], { encoding: 'utf8' });
		assert.equal(c.status, 0, c.stderr);
		return spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	};
	const keyFor = (home, repo, key) => {
		const keyDir = path.join(home, 'kit-guard', contracts.recordNameOf(fs.realpathSync.native(repo)));
		fs.mkdirSync(keyDir, { recursive: true });
		fs.writeFileSync(path.join(keyDir, 'red-run.key'), key);
	};

	// 1. The tester hand-back gate: kit-red-runs.jsonl and the kit-handback-reds.jsonl the gate keeps.
	const repo = gateRepo();
	const sha = commit(repo, 'red');
	const home = kitTemp.makeTemp('gate-key-home-');
	const wt = path.join(kitTemp.makeTemp('gate-key-wt-'), 'linked');
	const added = spawnSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', wt], { encoding: 'utf8' });
	assert.equal(added.status, 0, added.stderr);
	const claimed = [{ name: 't1', redState: 'assertion-fail' }];
	const send = (cwd) => {
		const r = spawnSync(process.execPath, [GATE], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message: record(JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', tests: claimed }), finding('K1')) }, cwd }), env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const base = () => ({ at: new Date().toISOString(), commit: sha, short: sha.slice(0, 7), source: 'flow-check red', tests: claimed });
	const disk = (...rows) => fs.writeFileSync(path.join(repo, '.git', 'kit-red-runs.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
	const reds = path.join(repo, '.git', 'kit-handback-reds.jsonl');
	const redRows = () => (fs.existsSync(reds) ? fs.readFileSync(reds, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
	// Null key: the B4 fail-open. An unsigned row is the proof, nothing is denied, and the kept row carries no signature to give.
	soft('red runs: no key', () => {
		disk(base());
		assert.equal(send(repo), null, 'no candidate key anywhere: an unsigned disk row still passes (fail-open)');
		assert.equal(redRows().length, 1);
		assert.equal(redRows()[0].hmac, undefined, 'with no key there is nothing to sign with');
	});
	// A key under the main checkout's record is a candidate key for the main folder and for the linked worktree alike.
	const key = randomBytes(32);
	keyFor(home, repo, key);
	const unprotected = [];
	const refused = (what, cwd = repo) => {
		const v = send(cwd);
		if (!v || v.permissionDecision !== 'deny' || !/red-run proof invalid/.test(String(v.permissionDecisionReason))) unprotected.push(`${what}: ${v ? v.permissionDecisionReason : 'passed'}`);
	};
	disk(base());
	refused('an unsigned row');
	disk(contracts.signProofRow(base(), randomBytes(32)));
	refused('a row signed with another key (forged)');
	const noAlg = contracts.signProofRow(base(), key);
	delete noAlg.alg;
	disk(noAlg);
	refused('a row with an hmac and no alg');
	disk({ ...contracts.signProofRow(base(), key), tests: [{ name: 't1', redState: 'assertion-fail' }, { name: 'extra', redState: 'assertion-fail' }] });
	refused('a signed row whose tests were edited afterwards');
	disk(base());
	refused('an unsigned row from the linked worktree', wt);
	soft('red runs: refused once a key exists', () => assert.deepEqual(unprotected, [], 'every unsigned, forged, alg-less or edited row is refused once a key exists'));
	// A signed row passes from the main folder and from the linked worktree, and the gate signs what it keeps beside it.
	soft('red runs: a signed row is the proof', () => {
		disk(contracts.signProofRow(base(), key));
		const before = redRows().length;
		assert.equal(send(repo), null, 'a row signed with the key is the proof');
		assert.equal(send(wt), null, 'the same signed row passes for a call from the linked worktree');
		const kept = redRows();
		assert.equal(kept.length, before + 2);
		const last = kept[kept.length - 1];
		assert.equal(last.alg, 'hmac-sha256', 'with a key, the gate signs kit-handback-reds.jsonl before it appends');
		assert.equal(contracts.verifyProofRow(last, key), true, 'and the signature verifies');
	});

	// 2. The builder hand-back under a gate lock: kit-planted-runs.jsonl is held to the same HMAC rule, and a signed row still has
	// to show every planted test failing on an assertion (plantState assertion-fail), keyed or not.
	const TAG = ['//', 'planted:'].join(' ');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	const testHead = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n";
	const plantedCase = `// why: catches add returning the wrong sum\n${TAG} ${JSON.stringify({ file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' })}\ntest('adds two numbers', () => { assert.equal(add(1, 2), 3); });\n`;
	const prepo = gateRepo();
	spawnSync('git', ['-C', prepo, 'config', 'core.autocrlf', 'false'], { encoding: 'utf8' });
	const start = commit(prepo, 'chore: base', { 'src/add.mjs': SRC });
	commit(prepo, 'test: add the sum case', { 'tests/add.test.mjs': testHead + plantedCase });
	const psha = commit(prepo, 'feat: note the sum', { 'src/add.mjs': `${SRC}// noop\n` });
	fs.writeFileSync(path.join(prepo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: start, lock: true }));
	const phome = kitTemp.makeTemp('gate-planted-home-');
	const builder = () => {
		const r = spawnSync(process.execPath, [GATE], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message: record(JSON.stringify({ role: 'builder', commit: psha }), finding('K1')) }, cwd: prepo }), env: { ...process.env, KIT_CLAUDE_HOME: phome, CLAUDE_CONFIG_DIR: phome } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const plantedFile = path.join(prepo, '.git', 'kit-planted-runs.jsonl');
	const planted = (state = 'assertion-fail') => ({ at: new Date().toISOString(), commit: psha, short: psha.slice(0, 7), source: 'flow-check planted', tests: [{ name: 'adds two numbers', plants: 1, plantState: state }] });
	const put = (row) => fs.writeFileSync(plantedFile, `${JSON.stringify(row)}\n`);
	const proofInvalid = (v) => Boolean(v && v.permissionDecision === 'deny' && /planted-run proof invalid/.test(String(v.permissionDecisionReason)));
	// No key: the fail-open. An unsigned planted row that failed on an assertion is the proof; one that did not is still refused.
	soft('planted runs: no key', () => {
		put(planted());
		assert.equal(builder(), null, 'no candidate key anywhere: an unsigned planted row passes (fail-open)');
		put(planted('pass'));
		const survived = builder();
		assert.equal(proofInvalid(survived), true, `a planted test that did not fail on an assertion is refused with no key too: ${JSON.stringify(survived)}`);
	});
	keyFor(phome, prepo, key);
	const open = [];
	const heldUp = (what, row) => {
		put(row);
		const v = builder();
		if (!proofInvalid(v)) open.push(`${what}: ${v ? v.permissionDecisionReason : 'passed'}`);
	};
	heldUp('an unsigned planted row', planted());
	heldUp('a planted row signed with another key (forged)', contracts.signProofRow(planted(), randomBytes(32)));
	const plantedNoAlg = contracts.signProofRow(planted(), key);
	delete plantedNoAlg.alg;
	heldUp('a planted row with an hmac and no alg', plantedNoAlg);
	heldUp('a signed planted row edited after signing (a survived test turned into a failed one)', { ...contracts.signProofRow(planted('pass'), key), tests: planted().tests });
	soft('planted runs: refused once a key exists', () => assert.deepEqual(open, [], 'every unsigned, forged, alg-less or edited planted row is refused with /planted-run proof invalid/ once a key exists'));
	soft('planted runs: a signed row is the proof', () => {
		put(contracts.signProofRow(planted(), key));
		assert.equal(builder(), null, 'a planted row signed with the key and failing on an assertion is the proof');
		put(contracts.signProofRow(planted('pass'), key));
		assert.equal(proofInvalid(builder()), true, 'a validly signed row whose plantState is not assertion-fail is still refused');
		const signed = `${JSON.stringify(contracts.signProofRow(planted(), key))}\n`;
		fs.writeFileSync(plantedFile, signed);
		builder();
		assert.equal(fs.readFileSync(plantedFile, 'utf8'), signed, 'the gate only reads kit-planted-runs.jsonl: it never writes it');
	});

	// 3. The canary route: the same hand-back checked through canary.cjs under an enforce copy of the hooks, from the main checkout and
	// from a linked worktree (the key sits under the main checkout's record).
	const { canaryRepo, FAKE_PHRASE, runHook } = await import('./kit-helpers.mjs');
	const cdir = canaryRepo();
	const csha = spawnSync('git', ['-C', cdir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const cwt = path.join(kitTemp.makeTemp('canary-linked-'), 'linked');
	assert.equal(spawnSync('git', ['-C', cdir, 'worktree', 'add', '-q', '--detach', cwt], { encoding: 'utf8' }).status, 0);
	const ccommon = spawnSync('git', ['-C', cdir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).stdout.trim();
	const enforce = kitTemp.makeTemp('canary-enforce-');
	fs.cpSync('user/kit-hooks', path.join(enforce, 'kit-hooks'), { recursive: true });
	fs.cpSync('user/kit-tools', path.join(enforce, 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(enforce, 'kit-hooks', 'holds.json'), JSON.stringify({ holds: [{ id: 'agent-model', hook: 'agent-model.cjs', mode: 'log' }, { id: 'handoff-gate', hook: 'handoff-gate.cjs', mode: 'enforce' }] }));
	const cbase = { at: new Date().toISOString(), commit: csha, short: csha.slice(0, 7), source: 'flow-check red', tests: claimed };
	const cmessage = [FAKE_PHRASE, 'Prose the tester wrote.', 'ROLE: tester', 'Not checked: nothing', 'RECORD:', JSON.stringify({ role: 'tester', commit: csha, clarity: 'clear', tests: claimed }), '{"notChecked":"the scan of tests"}'].join('\n');
	const canaryLogRows = () => {
		const f = path.join(ccommon, 'kit-canary.log');
		return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
	};
	let n = 0;
	const viaCanary = (cwd) => {
		const before = canaryLogRows().length;
		const r = runHook(path.join(enforce, 'kit-hooks', 'canary.cjs'), { cwd, hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', agent_type: 'reviewer', agent_id: `wt${++n}`, tool_input: { message: cmessage } }, { HOME: enforce, USERPROFILE: enforce, CLAUDE_CONFIG_DIR: enforce, KIT_CLAUDE_HOME: enforce });
		assert.equal(r.status, 0, `canary exited ${r.status}: ${r.stderr}`);
		assert.equal(r.stderr, '', `unexpected canary stderr: ${r.stderr}`);
		const after = canaryLogRows();
		assert.equal(after.length, before + 1, 'canary logged one check row');
		assert.equal(after[after.length - 1].result, 'hit', `canary row recorded hit: ${JSON.stringify(after[after.length - 1])}`);
		const trimmed = (r.stdout || '').trim();
		if (!trimmed) return null;
		const o = JSON.parse(trimmed);
		return o && typeof o === 'object' ? o.hookSpecificOutput : null;
	};
	soft('canary: no key anywhere', () => {
		fs.writeFileSync(path.join(ccommon, 'kit-red-runs.jsonl'), `${JSON.stringify(cbase)}\n`);
		assert.equal(viaCanary(cwt), null, 'no key anywhere: the unsigned row is let through (the B4 fail-open)');
	});
	keyFor(enforce, cdir, key);
	soft('canary: the key under the main checkout', () => {
		const unsigned = viaCanary(cwt);
		assert.ok(unsigned && unsigned.permissionDecision === 'deny', 'the key sits under the main checkout; a call from the linked worktree still finds it, so the unsigned row is refused');
		assert.match(unsigned.permissionDecisionReason, /red-run proof invalid/);
	});
	soft('canary: a signed row', () => {
		fs.writeFileSync(path.join(ccommon, 'kit-red-runs.jsonl'), `${JSON.stringify(contracts.signProofRow(cbase, key))}\n`);
		assert.equal(viaCanary(cwt), null, 'a row signed with that key is the proof from the linked worktree too');
		assert.equal(viaCanary(cdir), null, 'and from the main checkout');
	});
	assert.deepEqual(faults, []);
});

// why: catches handoff-gate stopping at the first candidate red-run.key instead of verifying proof rows against all worktree, main-toplevel, and cwd keys
test('handoff-gate verifyProofRow verifies against all candidate worktree keys', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const { randomBytes } = await import('node:crypto');
	const home = kitTemp.makeTemp('gate-allkeys-home-');
	const repo = gateRepo();
	const commitFile = (dir, m, files) => {
		for (const [rel, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), body);
		}
		spawnSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' });
		const c = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', m], { encoding: 'utf8' });
		assert.equal(c.status, 0, c.stderr);
		return spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	};
	const sha = commitFile(repo, 'test: add multi-key case', { 'notes.txt': 'x\n' });
	const wt = path.join(kitTemp.makeTemp('gate-allkeys-wt-'), 'linked');
	assert.equal(spawnSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', wt], { encoding: 'utf8' }).status, 0);
	const keyMain = randomBytes(32);
	const keyWt = randomBytes(32);
	const keyOther = randomBytes(32);
	const putKey = (dir, key) => {
		const kd = path.join(home, 'kit-guard', contracts.recordNameOf(fs.realpathSync.native(dir)));
		fs.mkdirSync(kd, { recursive: true });
		fs.writeFileSync(path.join(kd, 'red-run.key'), key);
	};
	putKey(repo, keyMain);
	putKey(wt, keyWt);
	const claimed = [{ name: 'mk1', redState: 'assertion-fail' }];
	const msg = record(JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', tests: claimed }), finding('K1'));
	const send = (cwd) => {
		const r = spawnSync(process.execPath, [GATE], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message: msg }, cwd }), env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const redFile = path.join(repo, '.git', 'kit-red-runs.jsonl');
	const base = () => ({ at: '2026-12-05T12:00:00.000Z', commit: sha, short: sha.slice(0, 7), source: 'flow-check red', tests: claimed });
	// Signed with main checkout key, verified from linked worktree (which has its own distinct key).
	fs.writeFileSync(redFile, `${JSON.stringify(contracts.signProofRow(base(), keyMain))}\n`);
	assert.equal(send(wt), null, 'row signed by main key must pass when checked from linked worktree with its own key');
	// Signed with linked worktree key, verified from main checkout (which has its own distinct key).
	fs.writeFileSync(redFile, `${JSON.stringify(contracts.signProofRow(base(), keyWt))}\n`);
	assert.equal(send(repo), null, 'row signed by linked worktree key must pass when checked from main checkout with its own key');
	// Signed with an unknown key must still be refused from both.
	fs.writeFileSync(redFile, `${JSON.stringify(contracts.signProofRow(base(), keyOther))}\n`);
	const badMain = send(repo);
	const badWt = send(wt);
	assert.ok(badMain && badMain.permissionDecision === 'deny' && /red-run proof invalid/.test(badMain.permissionDecisionReason), 'unknown key refused from main');
	assert.ok(badWt && badWt.permissionDecision === 'deny' && /red-run proof invalid/.test(badWt.permissionDecisionReason), 'unknown key refused from linked worktree');
});

// why: catches a present-but-corrupt, 0-byte, or short red-run.key file silently failing open in handoff-gate and canary instead of denying
test('handoff-gate and canary fail closed on present-but-corrupt, 0-byte, or short red-run.key while keeping zero-key fail-open', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const { randomBytes } = await import('node:crypto');
	const { canaryRepo, FAKE_PHRASE, runHook } = await import('./kit-helpers.mjs');
	const dir = canaryRepo();
	const sha = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const common = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).stdout.trim();
	const enforce = kitTemp.makeTemp('corrupt-key-enforce-');
	fs.cpSync('user/kit-hooks', path.join(enforce, 'kit-hooks'), { recursive: true });
	fs.cpSync('user/kit-tools', path.join(enforce, 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(enforce, 'kit-hooks', 'holds.json'), JSON.stringify({ holds: [{ id: 'agent-model', hook: 'agent-model.cjs', mode: 'log' }, { id: 'handoff-gate', hook: 'handoff-gate.cjs', mode: 'enforce' }] }));
	const claimed = [{ name: 'ck1', redState: 'assertion-fail' }];
	const row = { at: '2026-12-05T12:00:00.000Z', commit: sha, short: sha.slice(0, 7), source: 'flow-check red', tests: claimed };
	fs.writeFileSync(path.join(common, 'kit-red-runs.jsonl'), `${JSON.stringify(row)}\n`);
	const gateMsg = record(JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', tests: claimed }), finding('K1'));
	const canaryMsg = [FAKE_PHRASE, 'Prose.', 'ROLE: tester', 'Not checked: nothing', 'RECORD:', JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', tests: claimed }), '{"notChecked":"nothing"}'].join('\n');
	const sendGate = (home) => {
		const r = spawnSync(process.execPath, [GATE], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message: gateMsg }, cwd: dir }), env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	let idx = 0;
	const sendCanary = (home) => {
		const r = runHook(path.join(enforce, 'kit-hooks', 'canary.cjs'), { cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', agent_type: 'reviewer', agent_id: `ck${++idx}`, tool_input: { message: canaryMsg } }, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, KIT_CLAUDE_HOME: home });
		assert.equal(r.status, 0, r.stderr);
		assert.equal(r.stderr, '', r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	// Control: zero key files on disk keeps B4 fail-open intact.
	const emptyHome = kitTemp.makeTemp('corrupt-key-none-');
	assert.equal(sendGate(emptyHome), null, 'zero key files on disk stays fail-open in handoff-gate');
	assert.equal(sendCanary(emptyHome), null, 'zero key files on disk stays fail-open in canary');
	// Present-but-corrupt key files (0-byte, 16-byte short, 48-byte oversized) MUST fail closed.
	for (const [label, bytes] of [['0-byte key', Buffer.alloc(0)], ['16-byte short key', randomBytes(16)], ['48-byte oversized key', randomBytes(48)]]) {
		const home = kitTemp.makeTemp('corrupt-key-bad-');
		const kd = path.join(home, 'kit-guard', contracts.recordNameOf(fs.realpathSync.native(dir)));
		fs.mkdirSync(kd, { recursive: true });
		fs.writeFileSync(path.join(kd, 'red-run.key'), bytes);
		const gOut = sendGate(home);
		assert.ok(gOut && gOut.permissionDecision === 'deny', `handoff-gate must fail closed on ${label}, got ${JSON.stringify(gOut)}`);
		assert.match(gOut.permissionDecisionReason, /red-run\.key/i, gOut.permissionDecisionReason);
		const cOut = sendCanary(home);
		assert.ok(cOut && cOut.permissionDecision === 'deny', `canary must fail closed on ${label}, got ${JSON.stringify(cOut)}`);
		assert.match(cOut.permissionDecisionReason, /red-run\.key/i, cOut.permissionDecisionReason);
	}
	// Control: valid 32-byte key with properly signed row passes.
	const goodHome = kitTemp.makeTemp('corrupt-key-good-');
	const goodKey = randomBytes(32);
	const goodKd = path.join(goodHome, 'kit-guard', contracts.recordNameOf(fs.realpathSync.native(dir)));
	fs.mkdirSync(goodKd, { recursive: true });
	fs.writeFileSync(path.join(goodKd, 'red-run.key'), goodKey);
	fs.writeFileSync(path.join(common, 'kit-red-runs.jsonl'), `${JSON.stringify(contracts.signProofRow(row, goodKey))}\n`);
	assert.equal(sendGate(goodHome), null, 'valid 32-byte key + signed row passes handoff-gate');
	assert.equal(sendCanary(goodHome), null, 'valid 32-byte key + signed row passes canary');
});

// why: catches a builder shell write or a Lead scratch write judged by the wrong fence
// planted: {"file":"user/kit-hooks/edit-fence.cjs","was":"const isLead = !input.agent_id && !LISTED_ROLE.test(String(input.agent_type));","to":"const isLead = !LISTED_ROLE.test(String(input.agent_type));"}
test('U1 K324 K476 K512 edit-fence blocks out-of-worktree writes and keeps Lead scratch allowlist', () => {
	const fence = path.resolve('user/kit-hooks/edit-fence.cjs');
	const root = tempDir();
	const main = path.join(root, 'app');
	const wt = path.join(root, 'wt');
	const home = path.join(root, 'home');
	fs.mkdirSync(path.join(main, 'src'), { recursive: true });
	const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: main }).status, 0, a.join(' '));
	git('init', '-q', '-b', 'feat/lead');
	fs.writeFileSync(path.join(main, 'src', 'a.js'), 'let a = 1;\n');
	fs.writeFileSync(path.join(main, 'src', 'b.js'), 'let b = 1;\n');
	git('add', '.');
	git('commit', '-qm', 'init');
	git('worktree', 'add', '-q', '-b', 'feat/unit', wt);
	fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'kit-unit-files.txt'), 'src/a.js\n');
	const run = (input, { script = fence, cwd = input.cwd } = {}) => spawnSync(process.execPath, [script], { cwd, input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
	const shell = (tool_name, command) => run({ tool_name, tool_input: { command }, cwd: wt, agent_id: 'a1', agent_type: 'builder', session_id: 's1' });

	// K324: a shell redirect is held to the unit list, as an Edit is.
	assert.equal(shell('Bash', 'echo x > src/b.js').status, 2, 'a redirect to a file outside the unit list');
	assert.equal(shell('Bash', 'echo x > src/a.js').status, 0, 'a redirect to a listed file');
	assert.equal(shell('Bash', 'git status').status, 0, 'a read-only command');
	// K512: a PowerShell write that leaves the worktree.
	const away = path.join(root, 'away.txt');
	assert.equal(shell('PowerShell', `Set-Content -Path "${away}" -Value x`).status, 2, 'Set-Content outside the worktree');
	assert.equal(shell('PowerShell', `'x' | Out-File -FilePath "${away}"`).status, 2, 'Out-File outside the worktree');

	// The Lead alone may write its own memory and scratch folders; every subagent stays inside its worktree.
	const write = (file, who = {}) => run({ tool_name: 'Write', tool_input: { file_path: file, content: 'x\n' }, cwd: main, session_id: 's1', ...who });
	const memory = path.join(home, '.claude', 'projects', 'p1', 'memory', 'note.md');
	const scratch = path.join(home, '.t3', 'scratch', 'lead', 'note.md');
	for (const file of [memory, scratch]) {
		const lead = write(file);
		assert.equal(lead.status, 0, `Lead write to ${file}: ${lead.stderr}`);
		for (const who of [{ agent_id: 'a1', agent_type: 'builder' }, { agent_id: 'a2', agent_type: 'general-purpose' }, { agent_type: 'kit:tester' }]) {
			assert.equal(write(file, who).status, 2, `${who.agent_type} write to ${file}`);
		}
	}
	for (const file of [path.join(home, 'Desktop', 'Method-Kit', 'BUILD.md'), path.join(home, '.claude', 'settings.json'),
		`${path.join(home, '.t3', 'scratch')}${path.sep}..${path.sep}..${path.sep}escape.md`]) {
		assert.equal(write(file).status, 2, `Lead write to ${file}`);
	}

	// K476: the call's cwd is read before any kit module loads, so a load crash is logged in the call's repo.
	const bare = tempDir();
	fs.copyFileSync(fence, path.join(bare, 'edit-fence.cjs'));
	const crashed = run({ tool_name: 'Edit', tool_input: { file_path: path.join(main, 'src', 'a.js') }, cwd: main }, { script: path.join(bare, 'edit-fence.cjs'), cwd: tempDir() });
	assert.equal(crashed.status, 2, crashed.stderr);
	const open = path.join(main, '.git', 'kit-guard-open.log');
	assert.ok(fs.existsSync(open), 'the crash row belongs in the repo of the call, not of the process folder');
	assert.match(fs.readFileSync(open, 'utf8'), /edit-fence/);
});

// why: catches an isolated builder left with no unit list when its ticket matches
test('U1 K287 edit-fence hydrateIsolatedUnitList probes raw sha256 before CRLF-trim for Claude and AGY crossSession', async () => {
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')));
	const { createHash, randomBytes } = await import('node:crypto');
	const fence = path.resolve('user/kit-hooks/edit-fence.cjs');
	const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
	const make = () => {
		const root = tempDir();
		const main = path.join(root, 'app');
		const wt = path.join(root, 'wt');
		const home = path.join(root, 'home');
		fs.mkdirSync(path.join(main, 'src'), { recursive: true });
		const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: main }).status, 0, a.join(' '));
		git('init', '-q', '-b', 'feat/lead');
		fs.writeFileSync(path.join(main, 'src', 'a.js'), 'let a = 1;\n');
		git('add', '.');
		git('commit', '-qm', 'init');
		git('worktree', 'add', '-q', '-b', 'feat/unit', wt);
		const key = randomBytes(32);
		for (const d of [main, wt, fs.realpathSync.native(main), fs.realpathSync.native(wt)]) {
			const dir = path.join(home, 'kit-guard', contracts.recordNameOf(d));
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, 'red-run.key'), key);
		}
		const locks = path.join(main, '.git', 'kit-unit-locks');
		fs.mkdirSync(locks);
		const ticket = (prompt, over = {}) => {
			const promptSha256 = sha(prompt);
			const row = contracts.signProofRow({ session: 's1', crossSession: false, role: 'builder', unit: 'U1', promptSha256, listText: 'src/a.js\n', createdAtMs: Date.now(), ...over }, key);
			fs.writeFileSync(path.join(locks, `${promptSha256}.json`), `${JSON.stringify(row)}\n`);
		};
		const log = path.join(root, 'proj', 'subagents', 'agent-a1.jsonl');
		fs.mkdirSync(path.dirname(log), { recursive: true });
		const transcript = (rows) => fs.writeFileSync(log, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
		const call = (tool_name, tool_input) => spawnSync(process.execPath, [fence], { cwd: wt, encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home },
			input: JSON.stringify({ tool_name, tool_input, cwd: wt, session_id: 's1', agent_id: 'a1', agent_type: 'builder', transcript_path: log }) });
		const edit = () => call('Edit', { file_path: path.join(wt, 'src', 'a.js'), old_string: 'let a = 1;', new_string: 'let a = 2;' });
		const list = path.join(main, '.git', 'worktrees', 'wt', 'kit-unit-files.txt');
		return { locks, list, ticket, transcript, call, edit };
	};
	const claude = (prompt) => [{ type: 'user', isSidechain: true, agentId: 'a1', message: { role: 'user', content: prompt } },
		{ type: 'user', isSidechain: true, message: { role: 'user', content: '<command-message>builder-rules</command-message>' } },
		{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/a.js' } }] } },
		{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'let a = 1;' }] } }];

	// The raw prompt, trailing newline and all, is the key the spawn hook wrote.
	const raw = 'role: builder\nunit: U1\nBuild it.\n';
	const one = make();
	one.transcript(claude(raw));
	one.ticket(raw);
	const first = one.edit();
	assert.equal(first.status, 0, `a raw-keyed ticket hydrates the list: ${first.stderr}`);
	assert.equal(fs.readFileSync(one.list, 'utf8').trim(), 'src/a.js');
	assert.deepEqual(fs.readdirSync(one.locks), [], 'the ticket is claimed once and removed');

	// With both keys on disk the raw one wins.
	const crlf = '  role: builder\r\nunit: U1\r\nBuild it.\r\n';
	const folded = crlf.replace(/\r\n/g, '\n').trim();
	const both = make();
	both.transcript(claude(crlf));
	both.ticket(folded, { listText: 'src/other.js\n' });
	both.ticket(crlf);
	assert.equal(both.edit().status, 0);
	assert.equal(fs.readFileSync(both.list, 'utf8').trim(), 'src/a.js', 'the raw-keyed ticket is probed first');

	// Only the folded key: the fallback finds it.
	const fallback = make();
	fallback.transcript(claude(crlf));
	fallback.ticket(folded);
	const second = fallback.edit();
	assert.equal(second.status, 0, `the CRLF-folded trimmed key is the fallback: ${second.stderr}`);

	// Antigravity rows, a ticket staged by another session, and a first call that is a shell call.
	const agy = make();
	agy.transcript([{ type: 'USER_INPUT', text: raw, content: raw }, { type: 'TOOL_RESULT', tool_name: 'Read', name: 'Read', content: 'ok' }]);
	agy.ticket(raw, { session: 'other-session', crossSession: true });
	const shell = agy.call('Bash', { command: 'git status' });
	assert.equal(shell.status, 0, `an AGY cross-session ticket hydrates on a shell call: ${shell.stderr}`);
	assert.equal(fs.readFileSync(agy.list, 'utf8').trim(), 'src/a.js');
});

// why: catches a forged, stale or late ticket handing a builder its file list
test('U1 edit-fence rejects closed-unit bad-HMAC symlinked or post-mutated Turn-0 hydration tickets', async () => {
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')));
	const { createHash, randomBytes } = await import('node:crypto');
	const fence = path.resolve('user/kit-hooks/edit-fence.cjs');
	const prompt = 'role: builder\nunit: U1\nBuild it.\n';
	const promptSha256 = createHash('sha256').update(prompt, 'utf8').digest('hex');
	const make = ({ over = {}, rows, tamper, linked = true } = {}) => {
		const root = tempDir();
		const main = path.join(root, 'app');
		const wt = linked ? path.join(root, 'wt') : main;
		const home = path.join(root, 'home');
		fs.mkdirSync(path.join(main, 'src'), { recursive: true });
		const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: main }).status, 0, a.join(' '));
		git('init', '-q', '-b', 'feat/lead');
		fs.writeFileSync(path.join(main, 'src', 'a.js'), 'let a = 1;\n');
		git('add', '.');
		git('commit', '-qm', 'init');
		if (linked) git('worktree', 'add', '-q', '-b', 'feat/unit', wt);
		const key = randomBytes(32);
		for (const d of [main, wt, fs.realpathSync.native(main), fs.realpathSync.native(wt)]) {
			const dir = path.join(home, 'kit-guard', contracts.recordNameOf(d));
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, 'red-run.key'), key);
		}
		const common = path.join(main, '.git');
		const locks = path.join(common, 'kit-unit-locks');
		fs.mkdirSync(locks);
		let row = contracts.signProofRow({ session: 's1', crossSession: false, role: 'builder', unit: 'U1', promptSha256, listText: 'src/a.js\n', createdAtMs: Date.now(), ...over }, key);
		if (tamper) row = tamper(row);
		fs.writeFileSync(path.join(locks, `${promptSha256}.json`), `${JSON.stringify(row)}\n`);
		const log = path.join(root, 'proj', 'subagents', 'agent-a1.jsonl');
		fs.mkdirSync(path.dirname(log), { recursive: true });
		fs.writeFileSync(log, `${(rows || [{ type: 'user', message: { role: 'user', content: prompt } }]).map((r) => JSON.stringify(r)).join('\n')}\n`);
		const edit = () => spawnSync(process.execPath, [fence], { cwd: wt, encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home },
			input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(wt, 'src', 'a.js'), old_string: 'let a = 1;', new_string: 'let a = 2;' }, cwd: wt, session_id: 's1', agent_id: 'a1', agent_type: 'builder', transcript_path: log }) });
		const list = linked ? path.join(common, 'worktrees', 'wt', 'kit-unit-files.txt') : path.join(common, 'kit-unit-files.txt');
		const close = (unit) => fs.writeFileSync(path.join(common, 'kit-unit-close.jsonl'), `${JSON.stringify(contracts.signProofRow({ unit, base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, at: new Date().toISOString() }, key))}\n`);
		return { root, common, locks, list, edit, close };
	};

	// The control: a good ticket hydrates, and another unit's close row does not stop it.
	const good = make();
	good.close('U9');
	const passed = good.edit();
	assert.equal(passed.status, 0, `a good ticket hydrates: ${passed.stderr}`);

	const refused = (name, f) => {
		const r = f.edit();
		assert.equal(r.status, 2, `${name} must be refused`);
		assert.equal(fs.existsSync(f.list), false, `${name} wrote a unit list`);
	};
	const closed = make();
	closed.close('U1');
	refused('a closed unit', closed);
	const corrupt = make();
	fs.writeFileSync(path.join(corrupt.common, 'kit-unit-close.jsonl'), '{not json\n');
	refused('a corrupt close log', corrupt);
	refused('a changed list under an old HMAC', make({ tamper: (row) => ({ ...row, listText: 'src/a.js\nsrc/b.js\n' }) }));
	refused('an unsigned ticket', make({ tamper: ({ hmac, alg, ...row }) => row }));
	refused('an expired ticket', make({ over: { createdAtMs: Date.now() - 2 * 86400000 } }));
	refused('a ticket from the future', make({ over: { createdAtMs: Date.now() + 600000 } }));
	refused('another role', make({ over: { role: 'tester' } }));
	refused('another session', make({ over: { session: 'other' } }));
	refused('the main checkout', make({ linked: false }));
	const junction = make();
	const real = path.join(junction.root, 'locks-elsewhere');
	fs.renameSync(junction.locks, real);
	fs.symlinkSync(real, junction.locks, 'junction');
	refused('a linked locks folder', junction);

	// Once a mutating call has finished, the turn-0 window is closed.
	const user = { type: 'user', message: { role: 'user', content: prompt } };
	for (const name of ['Bash', 'PowerShell', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
		refused(`a finished ${name} call`, make({ rows: [user,
			{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name, input: {} }] } },
			{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }] }));
	}
	for (const name of ['run_command', 'edit_file', 'write_file']) {
		refused(`a finished AGY ${name} call`, make({ rows: [{ type: 'USER_INPUT', text: prompt, content: prompt }, { type: 'TOOL_RESULT', tool_name: name, name, content: 'ok' }] }));
	}
});

// why: catches an edit-fence refusal too long to act on or naming a way around it
test('U1 edit-fence emits <=128 B deny Springboard and typo hint without bypass hints', () => {
	const fence = path.resolve('user/kit-hooks/edit-fence.cjs');
	const root = tempDir();
	const main = path.join(root, 'app');
	const wt = path.join(root, 'wt');
	fs.mkdirSync(path.join(main, 'src'), { recursive: true });
	fs.mkdirSync(path.join(main, 'standards'));
	const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: main }).status, 0, a.join(' '));
	git('init', '-q', '-b', 'feat/lead');
	fs.writeFileSync(path.join(main, 'src', 'a.js'), 'let a = 1;\n');
	fs.writeFileSync(path.join(main, 'src', 'b.js'), 'let b = 1;\n');
	fs.writeFileSync(path.join(main, 'standards', 'INDEX.md'), ['| id | Rule | File | Also called |', '| --- | --- | --- | --- |', '| test-integrity | Tests are never weakened | testing.md | |', ''].join('\n'));
	git('add', '.');
	git('commit', '-qm', 'init');
	git('worktree', 'add', '-q', '-b', 'feat/unit', wt);
	const list = path.join(main, '.git', 'worktrees', 'wt', 'kit-unit-files.txt');
	const run = (tool_name, tool_input, agent_type = 'builder') => spawnSync(process.execPath, [fence], { cwd: wt, encoding: 'utf8', input: JSON.stringify({ tool_name, tool_input, cwd: wt, session_id: 's1', agent_id: 'a1', agent_type }) });
	const denied = (r, what) => {
		assert.equal(r.status, 2, what);
		const bytes = Buffer.byteLength(r.stderr.trim(), 'utf8');
		assert.ok(bytes > 0 && bytes <= 128, `${what}: ${bytes} bytes: ${r.stderr}`);
		assert.doesNotMatch(r.stderr, /--no-verify|--force|--unlock-gate|(?:delete|remove|rm)\s[^.]*lock/i, what);
	};
	const edit = (name) => ({ file_path: path.join(wt, 'src', name), old_string: 'let', new_string: 'var' });
	denied(run('Bash', { command: 'git status' }), 'a shell call with no list');
	denied(run('Edit', edit('a.js')), 'an edit with no list');
	fs.writeFileSync(list, 'src/a.js\ntests/x.test.mjs\n');
	denied(run('Edit', edit('b.js')), 'an edit outside the list');
	const allowed = run('Edit', edit('a.js'));
	assert.equal(allowed.status, 0, allowed.stderr);
	assert.equal(`${allowed.stdout}${allowed.stderr}`, '', 'an allowed edit prints nothing');
	// A mistyped rule id in a new test's why line is answered with the near id.
	const content = ['// why: guards rule:test-integrty', "test('x', () => { assert.equal(f(), 1); });", ''].join('\n');
	const typo = run('Write', { file_path: path.join(wt, 'tests', 'x.test.mjs'), content }, 'tester');
	denied(typo, 'an unknown rule id');
	assert.match(typo.stderr, /test-integrity/);
});

// why: catches a loop step recorded with no audit row, proof file or trusted close row
test('U1 loop.mjs records design audit before done checks --evidence and verifies kit-unit-close HMAC', async () => {
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')));
	const { randomBytes } = await import('node:crypto');
	const sid = '0aaaaaaa-1bbb-2ccc-3ddd-4eeeeeeeeeee';
	const root = tempDir();
	const dir = path.join(root, 'app');
	const cfg = path.join(root, 'cfg');
	fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'docs'));
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir }).status, 0);
	for (const f of ['loop.mjs', 'owner-yes.cjs', 'bounds.json', 'safe-spawn.cjs']) fs.copyFileSync(path.resolve('project/.claude', f), path.join(dir, '.claude', f));
	fs.writeFileSync(path.join(dir, '.git', 'kit-loop-session'), sid);
	fs.writeFileSync(path.join(dir, 'docs', 'proof.md'), 'proof\n');
	fs.writeFileSync(path.join(root, 'outside.txt'), 'outside\n');
	fs.mkdirSync(path.join(cfg, 'kit-tools'), { recursive: true });
	for (const f of ['contracts.mjs', 'model-table.mjs', 'tool-helpers.cjs', 'safe-read.mjs', 'secret-patterns.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(cfg, 'kit-tools', f));
	}
	const key = randomBytes(32);
	for (const d of [dir, fs.realpathSync.native(dir)]) {
		const at = path.join(cfg, 'kit-guard', contracts.recordNameOf(d));
		fs.mkdirSync(at, { recursive: true });
		fs.writeFileSync(path.join(at, 'red-run.key'), key);
	}
	const loop = (...args) => spawnSync(process.execPath, [path.join(dir, '.claude', 'loop.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg } });
	// The owner's Yes in the pop-up, as the session's transcript holds it.
	let tap = Date.now();
	const yes = (act) => {
		tap = Math.max(Date.now() + 1000, tap + 1);
		const at = new Date(tap).toISOString();
		const id = `toolu_${randomBytes(6).toString('hex')}`;
		const question = `May I go on? \`${act}\``;
		const questions = [{ question, header: 'Owner yes', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
		const where = path.join(cfg, 'projects', fs.realpathSync.native(dir).replace(/[^A-Za-z0-9]/g, '-'));
		fs.mkdirSync(where, { recursive: true });
		fs.appendFileSync(path.join(where, `${sid}.jsonl`), [
			{ type: 'assistant', isSidechain: false, timestamp: at, message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions } }] } },
			{ type: 'user', isSidechain: false, timestamp: at, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: 'Yes' } }, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] } },
		].map((l) => JSON.stringify(l)).join('\n') + '\n');
	};
	const settle = () => { while (Date.now() <= tap); };

	assert.equal(loop('start', 'U1').status, 0);
	assert.equal(loop('done', 'proof', '--evidence', 'plan v1').status, 0);
	assert.equal(loop('shadow', '--would', 'yes', '--why', 'grounded in the item and the charter').status, 0);
	const designAct = (loop('next').stdout.match(/`(loop design [0-9a-f]{6})`/) || [])[1];
	assert.ok(designAct, 'the design act');
	yes(designAct);
	const designed = loop('done', 'design', '--evidence', 'docs/proof.md');
	assert.equal(designed.status, 0, designed.stdout + designed.stderr);
	settle();
	const audit = path.join(dir, '.git', 'kit-design-audit.jsonl');
	assert.ok(fs.existsSync(audit), 'the design step leaves a design-audit row');
	const rows = fs.readFileSync(audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	assert.ok(rows.some((x) => x.kind === 'design-audit' && x.mode === 'loop' && x.step === 'design' && x.outcome === 'done'), JSON.stringify(rows));
	for (const evidence of ['docs/missing-proof.md', '../outside.txt']) {
		assert.notEqual(loop('done', 'build', '--evidence', evidence).status, 0, `evidence ${evidence}`);
	}
	// A close row signed by nobody stops the step; the signed one lets it through.
	const row = { unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, at: new Date().toISOString() };
	const close = (r) => fs.writeFileSync(path.join(dir, '.git', 'kit-unit-close.jsonl'), `${JSON.stringify(r)}\n`);
	close({ ...row, alg: 'hmac-sha256', hmac: '0'.repeat(64) });
	assert.notEqual(loop('done', 'build', '--evidence', 'plan v1').status, 0, 'a forged close row');
	close(contracts.signProofRow(row, key));
	const built = loop('done', 'build', '--evidence', 'plan v1');
	assert.equal(built.status, 0, built.stdout + built.stderr);

	// The rest of the run: the closing line asks for /clear once, and later commands do not repeat it.
	let last = built;
	for (let i = 0; i < 20; i++) {
		const next = loop('next').stdout;
		const step = (next.match(/^NEXT ([a-z]+)/m) || [])[1];
		if (!step) break;
		const act = (next.match(new RegExp('`(loop ' + step + ' [0-9a-f]{6})`')) || [])[1];
		if (act) yes(act);
		last = loop('done', step, '--evidence', 'plan v1');
		assert.equal(last.status, 0, `${step}: ${last.stdout}${last.stderr}`);
		settle();
	}
	assert.equal((last.stdout.match(/\/clear\b/g) || []).length, 1, last.stdout);
	assert.doesNotMatch(`${loop('next').stdout}${loop('show').stdout}`, /\/clear\b/);
});

// why: catches a phase acked over a forged close row or a wrong phrase
// planted: {"file":"user/kit-tools/handoff.mjs","was":"const PHASE_ACK_MODE = 'enforce';","to":"const PHASE_ACK_MODE = 'log';"}
test('U1 handoff.mjs defaults phase-ack to enforce and verifies signed kit-unit-close HMAC rows', async () => {
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')));
	const { createHash, randomBytes } = await import('node:crypto');
	const hash = createHash('sha256').update('the phrase').digest('hex');
	const make = (closeRow) => {
		const root = tempDir();
		const dir = path.join(root, 'app');
		const home = path.join(root, 'home');
		fs.mkdirSync(dir);
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: dir }).status, 0);
		const key = randomBytes(32);
		for (const d of [dir, fs.realpathSync.native(dir)]) {
			const at = path.join(home, 'kit-guard', contracts.recordNameOf(d));
			fs.mkdirSync(at, { recursive: true });
			fs.writeFileSync(path.join(at, 'red-run.key'), key);
		}
		if (closeRow) {
			const row = { unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, at: new Date().toISOString() };
			fs.writeFileSync(path.join(dir, '.git', 'kit-unit-close.jsonl'), `${JSON.stringify(closeRow(row, key))}\n`);
		}
		const run = (...args) => spawnSync(process.execPath, [CLI, ...args, '--unit', 'U1'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(run('phase-write', '--canary-hash', hash).status, 0);
		return run;
	};
	const forged = make((row) => ({ ...row, alg: 'hmac-sha256', hmac: '0'.repeat(64) }))('phase-ack', '--phrase', 'the phrase');
	assert.equal(forged.status, 1, `a forged close row: ${forged.stdout}${forged.stderr}`);
	const unsigned = make((row) => row)('phase-ack', '--phrase', 'the phrase');
	assert.equal(unsigned.status, 1, 'an unsigned close row');
	const signed = make((row, key) => contracts.signProofRow(row, key))('phase-ack', '--phrase', 'the phrase');
	assert.equal(signed.status, 0, signed.stderr);
	const none = make()('phase-ack', '--phrase', 'the phrase');
	assert.equal(none.status, 0, none.stderr);
	const wrong = make()('phase-ack', '--phrase', 'another phrase');
	assert.equal(wrong.status, 1, 'with no setting, a wrong phrase is refused');
});

// why: catches a builder forging its own ticket or splitting a graded path inline
test('U1 bypass: edit-fence blocks post-Bash self-forge while why-rule blocks joined split-path inline writes', async () => {
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')));
	const { createHash, randomBytes } = await import('node:crypto');
	const fence = path.resolve('user/kit-hooks/edit-fence.cjs');
	const prompt = 'role: builder\nunit: U1\nBuild it.\n';
	const promptSha256 = createHash('sha256').update(prompt, 'utf8').digest('hex');
	const make = (rows) => {
		const root = tempDir();
		const main = path.join(root, 'app');
		const wt = path.join(root, 'wt');
		const home = path.join(root, 'home');
		fs.mkdirSync(path.join(main, 'src'), { recursive: true });
		const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: main }).status, 0, a.join(' '));
		git('init', '-q', '-b', 'feat/lead');
		fs.writeFileSync(path.join(main, 'src', 'a.js'), 'let a = 1;\n');
		git('add', '.');
		git('commit', '-qm', 'init');
		git('worktree', 'add', '-q', '-b', 'feat/unit', wt);
		const key = randomBytes(32);
		for (const d of [main, wt, fs.realpathSync.native(main), fs.realpathSync.native(wt)]) {
			const dir = path.join(home, 'kit-guard', contracts.recordNameOf(d));
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, 'red-run.key'), key);
		}
		const locks = path.join(main, '.git', 'kit-unit-locks');
		fs.mkdirSync(locks);
		const row = contracts.signProofRow({ session: 's1', crossSession: false, role: 'builder', unit: 'U1', promptSha256, listText: 'src/a.js\n', createdAtMs: Date.now() }, key);
		fs.writeFileSync(path.join(locks, `${promptSha256}.json`), `${JSON.stringify(row)}\n`);
		const log = path.join(root, 'proj', 'subagents', 'agent-a1.jsonl');
		fs.mkdirSync(path.dirname(log), { recursive: true });
		fs.writeFileSync(log, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
		const edit = () => spawnSync(process.execPath, [fence], { cwd: wt, encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home },
			input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(wt, 'src', 'a.js'), old_string: 'let a = 1;', new_string: 'let a = 2;' }, cwd: wt, session_id: 's1', agent_id: 'a1', agent_type: 'builder', transcript_path: log }) });
		return { main, edit, ticket: path.join(locks, `${promptSha256}.json`), list: path.join(main, '.git', 'worktrees', 'wt', 'kit-unit-files.txt') };
	};
	const user = { type: 'user', message: { role: 'user', content: prompt } };
	const turn0 = make([user]);
	assert.equal(turn0.edit().status, 0, 'the control: a turn-0 edit hydrates');
	// The same signed ticket after a shell call has run: the shell could have written it.
	const late = make([user,
		{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'node make-ticket.js' } }] } },
		{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }]);
	assert.equal(late.edit().status, 2);
	assert.equal(fs.existsSync(late.list), false);
	assert.equal(fs.existsSync(late.ticket), true, 'a refused ticket is not consumed');

	const { contractCheck } = createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs');
	fs.writeFileSync(path.join(late.main, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/lead' }));
	for (const command of [
		`node -e "require('fs').writeFileSync(['ru','les/core.md'].join(''),'x')"`,
		`node -e "require('fs').writeFileSync('ru'+'les/core.md','x')"`,
		`node -e "const p=require('path');require('fs').writeFileSync(p.join('ru'+'les','core.md'),'x')"`,
	]) {
		const verdict = contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: late.main });
		assert.ok(verdict && verdict.held, `held: ${command}`);
	}
});

// why: catches a replayed ticket or a verdict that changes on the second ask
test('U1 repeat: edit-fence hydration one-time claim and why-rule contractCheck repeated runs return consistent verdicts', async () => {
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')));
	const { createHash, randomBytes } = await import('node:crypto');
	const fence = path.resolve('user/kit-hooks/edit-fence.cjs');
	const prompt = 'role: builder\nunit: U1\nBuild it.\n';
	const promptSha256 = createHash('sha256').update(prompt, 'utf8').digest('hex');
	const root = tempDir();
	const main = path.join(root, 'app');
	const wt = path.join(root, 'wt');
	const home = path.join(root, 'home');
	fs.mkdirSync(path.join(main, 'src'), { recursive: true });
	const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: main }).status, 0, a.join(' '));
	git('init', '-q', '-b', 'feat/lead');
	fs.writeFileSync(path.join(main, 'src', 'a.js'), 'let a = 1;\n');
	git('add', '.');
	git('commit', '-qm', 'init');
	git('worktree', 'add', '-q', '-b', 'feat/unit', wt);
	const key = randomBytes(32);
	for (const d of [main, wt, fs.realpathSync.native(main), fs.realpathSync.native(wt)]) {
		const dir = path.join(home, 'kit-guard', contracts.recordNameOf(d));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'red-run.key'), key);
	}
	const locks = path.join(main, '.git', 'kit-unit-locks');
	fs.mkdirSync(locks);
	const row = contracts.signProofRow({ session: 's1', crossSession: false, role: 'builder', unit: 'U1', promptSha256, listText: 'src/a.js\n', createdAtMs: Date.now() }, key);
	fs.writeFileSync(path.join(locks, `${promptSha256}.json`), `${JSON.stringify(row)}\n`);
	const log = path.join(root, 'proj', 'subagents', 'agent-a1.jsonl');
	fs.mkdirSync(path.dirname(log), { recursive: true });
	fs.writeFileSync(log, `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`);
	const edit = () => spawnSync(process.execPath, [fence], { cwd: wt, encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home },
		input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(wt, 'src', 'a.js'), old_string: 'let a = 1;', new_string: 'let a = 2;' }, cwd: wt, session_id: 's1', agent_id: 'a1', agent_type: 'builder', transcript_path: log }) });
	const list = path.join(main, '.git', 'worktrees', 'wt', 'kit-unit-files.txt');
	assert.equal(edit().status, 0, 'the first call claims the ticket');
	assert.deepEqual(fs.readdirSync(locks), [], 'no ticket or claim file is left');
	assert.equal(edit().status, 0, 'the second call reads the written list');
	fs.rmSync(list);
	assert.equal(edit().status, 2, 'a claimed ticket cannot hydrate twice');
	assert.equal(fs.existsSync(list), false);

	const { contractCheck } = createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs');
	fs.writeFileSync(path.join(main, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/lead' }));
	for (const command of ['echo x > rules/core.md', 'git status']) {
		const ask = () => contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: main });
		const one = ask();
		assert.deepEqual(ask(), one, command);
		assert.deepEqual(ask(), one, command);
		assert.equal(Boolean(one && one.held), command.startsWith('echo'), command);
	}
});

// why: catches edit-fence allowing listed roles to hard-link outside worktree or edit nlink>1 shared inodes
// planted: {"file":"user/kit-hooks/edit-fence.cjs","was":"return st.isFile() && st.nlink > 1;","to":"return false && st.isFile() && st.nlink > 1;"}
test('U1 sweep: edit-fence blocks listed-role ln from outside worktree and edits to nlink > 1 files', () => {
	const fence = path.resolve('user/kit-hooks/edit-fence.cjs');
	const root = tempDir();
	const main = path.join(root, 'app');
	const wt = path.join(root, 'wt');
	fs.mkdirSync(main, { recursive: true });
	const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: main }).status, 0, a.join(' '));
	git('init', '-q', '-b', 'feat/lead');
	fs.writeFileSync(path.join(main, 'README.md'), 'hi\n');
	git('add', '.');
	git('commit', '-qm', 'init');
	git('worktree', 'add', '-q', '-b', 'feat/unit', wt);
	const list = path.join(main, '.git', 'worktrees', 'wt', 'kit-unit-files.txt');
	fs.writeFileSync(list, 'listed.txt\nnormal.txt\n');
	const outsideFile = path.join(root, 'outside.txt');
	fs.writeFileSync(outsideFile, 'outside\n');
	const call = (tool_name, tool_input) => spawnSync(process.execPath, [fence], { cwd: wt, encoding: 'utf8',
		input: JSON.stringify({ tool_name, tool_input, cwd: wt, session_id: 's1', agent_id: 'a1', agent_type: 'builder' }) });

	const lnCall = call('Bash', { command: `ln "${outsideFile.replace(/\\/g, '/')}" listed.txt` });
	assert.equal(lnCall.status, 2, `ln from outside worktree must block: ${lnCall.stderr}`);

	fs.linkSync(outsideFile, path.join(wt, 'listed.txt'));
	const editLinked = call('Edit', { file_path: path.join(wt, 'listed.txt'), old_string: 'outside', new_string: 'pwn' });
	assert.equal(editLinked.status, 2, `Edit of nlink > 1 file must block: ${editLinked.stderr}`);
	const bashLinked = call('Bash', { command: 'echo x > listed.txt' });
	assert.equal(bashLinked.status, 2, `Bash redirect to nlink > 1 file must block: ${bashLinked.stderr}`);

	fs.writeFileSync(path.join(wt, 'normal.txt'), 'ok\n');
	const editNormal = call('Edit', { file_path: path.join(wt, 'normal.txt'), old_string: 'ok', new_string: 'ok2' });
	assert.equal(editNormal.status, 0, `Edit of nlink === 1 file must pass: ${editNormal.stderr}`);
});

// why: guards rule:fix-round-limit (Intake #1 Row 4 in handoff.mjs: the next retry's brief names every prior attempt's diff and file:line)
test('U4 handoff.mjs retry-brief names each prior digest of one unit from kit-fix-rounds.jsonl', async (t) => {
	assert.match(fs.readFileSync(path.resolve('user/kit-tools/handoff.mjs'), 'utf8'), /retry-brief/);
	const mod = await import(pathToFileURL(CLI).href);
	const gitRepo = () => {
		const dir = kitTemp.makeTemp('handoff-u4-');
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir }).status, 0);
		return { dir, common: path.join(dir, '.git') };
	};
	const row = (logicalId, attempt, diffSha, loc) => ({ at: new Date().toISOString(), runId: `run-${attempt}`, logicalId, kind: 'fixRound', attempt, limit: 2, source: 'loop', digest: { attempt, diffSha, hyp: `hypothesis ${attempt}`, fail: `failure ${attempt}`, loc, ref: `run-${attempt}` } });
	const writeLedger = (common, rows) => fs.writeFileSync(path.join(common, 'kit-fix-rounds.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
	const cli = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });

	// why: catches a retry brief that drops an earlier attempt or mixes in another unit's attempts
	await t.test('retryBrief lists the unit\'s own digests, in attempt order, and nothing of another unit', () => {
		assert.equal(typeof mod.retryBrief, 'function', 'handoff.mjs exports retryBrief');
		const r = gitRepo();
		writeLedger(r.common, [row('u1', 1, 'aaaaaaa', 'src/parse.mjs:41'), row('u2', 1, 'ccccccc', 'src/other.mjs:9'), row('u1', 2, 'bbbbbbb', 'src/parse.mjs:57'), { at: new Date().toISOString(), runId: 'run-9', logicalId: 'u1', kind: 'fixRound', attempt: 3, limit: 2, source: 'loop' }]);
		const out = mod.retryBrief(r.common, 'u1');
		assert.equal(out.fault, undefined, JSON.stringify(out));
		assert.match(out.text, /aaaaaaa/);
		assert.match(out.text, /src\/parse\.mjs:41/);
		assert.match(out.text, /bbbbbbb/);
		assert.match(out.text, /src\/parse\.mjs:57/);
		assert.ok(out.text.indexOf('aaaaaaa') < out.text.indexOf('bbbbbbb'), 'attempt 1 comes before attempt 2');
		assert.doesNotMatch(out.text, /ccccccc|src\/other\.mjs/, 'another unit\'s attempt is not in this brief');
		assert.ok(/^[\x20-\x7e\n]*$/.test(out.text), 'the brief is ASCII');
		assert.equal(mod.retryBrief(r.common, 'u9').text, '', 'a unit with no digest gets an empty brief');
		const none = gitRepo();
		assert.equal(mod.retryBrief(none.common, 'u1').text, '', 'no ledger is no prior attempt');
	});

	// why: catches a planted folder at the ledger path read as "no prior attempts", so a retry runs blind
	await t.test('a ledger that is a folder is a fault, and the CLI prints the brief or exits 1', () => {
		const r = gitRepo();
		writeLedger(r.common, [row('u1', 1, 'aaaaaaa', 'src/parse.mjs:41')]);
		const ok = cli(r.dir, 'retry-brief', 'u1');
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(ok.stdout, /aaaaaaa/);
		assert.match(ok.stdout, /src\/parse\.mjs:41/);
		const bad = gitRepo();
		fs.mkdirSync(path.join(bad.common, 'kit-fix-rounds.jsonl'));
		assert.ok(typeof mod.retryBrief(bad.common, 'u1').fault === 'string', 'a folder ledger is a fault');
		const res = cli(bad.dir, 'retry-brief', 'u1');
		assert.equal(res.status, 1, res.stdout + res.stderr);
		assert.match(res.stderr, /kit-fix-rounds/);
		assert.equal(cli(r.dir, 'retry-brief').status, 2, 'no unit id is a usage error');
	});
}); // U4

// why: catches #54 L0/L1 tiered dedup dropping L0 anchors or emitting >120 ch acks / >400 B or unreceipted receipts
test('#54 handoff.mjs supports L0/L1 tiered dedup and <=120 ch acks with <=400 B pure ASCII receipts', async () => {
	const mod = await import('../user/kit-tools/handoff.mjs');
	assert.equal(typeof mod.buildTieredHandoff, 'function', 'handoff.mjs must export buildTieredHandoff');
	assert.equal(typeof mod.formatAckWithReceipt, 'function', 'handoff.mjs must export formatAckWithReceipt');

	const l0 = { head: 'abcdef1', freeze: 'active', sha: '0'.repeat(64), tail3: ['e1', 'e2', 'e3'] };
	const l1 = [
		{ hash: 'h1', summary: 'unit u1 green' },
		{ hash: 'h2', summary: 'unit u2 green' },
	];
	const first = mod.buildTieredHandoff({ l0, l1, priorHashes: [] });
	assert.deepEqual(first.l0, l0, 'L0 anchors must be preserved');
	assert.equal(first.l1.length, 2, 'fresh L1 entries kept');
	assert.equal(first.deduped, 0);

	const second = mod.buildTieredHandoff({ l0, l1, priorHashes: ['h1'] });
	assert.deepEqual(second.l0, l0, 'L0 anchors stay intact during L1 dedup');
	assert.equal(second.l1.length, 1, 'prior L1 hash must be deduplicated');
	assert.equal(second.l1[0].hash, 'h2');
	assert.equal(second.deduped, 1);

	const dir = tempDir();
	const ackRes = mod.formatAckWithReceipt({
		id: 'ack-1',
		unit: 'u3',
		status: 'ok',
		summary: 'all red tests written and verified in four batches with zero host paths and pure ascii text everywhere',
		receiptDir: dir,
		at: '2026-12-14T04:05:00.000Z',
	});
	assert.equal(ackRes.ok, true, JSON.stringify(ackRes));
	assert.ok(ackRes.ack.length <= 120, `ack must be <= 120 ch, got ${ackRes.ack.length}`);
	assert.match(ackRes.ack, /^[\x20-\x7e]+$/, 'ack must be pure ASCII');
	assert.ok(ackRes.receiptPath && fs.existsSync(ackRes.receiptPath), 'receipt must be persisted to disk');
	const rawReceipt = fs.readFileSync(ackRes.receiptPath, 'utf8').trim();
	assert.ok(Buffer.byteLength(rawReceipt) <= 400, `receipt must be <= 400 B, got ${Buffer.byteLength(rawReceipt)}`);
	assert.match(rawReceipt, /^[\x20-\x7e]+$/, 'receipt must be pure ASCII');

	const unreceipted = mod.formatAckWithReceipt({ id: 'ack-2', unit: 'u3', status: 'ok', summary: 'missing dir' });
	assert.equal(unreceipted.ok, false, 'unreceipted ack without receiptDir must be denied');
});

// why: catches #38 handoff.mjs springboard formatting exceeding 250 B CLI or leaking bypass hints on security holds
test('#38 handoff.mjs formats errors with springboard (what+where+fix+next, <=250 B CLI, 0 bypass hints on security)', async () => {
	const mod = await import('../user/kit-tools/handoff.mjs');
	assert.equal(typeof mod.formatHandoffError, 'function', 'handoff.mjs must export formatHandoffError');

	const mech = mod.formatHandoffError(['line 2: missing `proof`'], {
		where: 'handoff.jsonl:2',
		fix: 'add proof field to finding line',
		next: 'rerun handoff.mjs check',
		lane: 'mechanical',
	});
	assert.equal(mech.ok, true, JSON.stringify(mech));
	assert.ok(Buffer.byteLength(mech.text) <= 250, `handoff CLI springboard <= 250 B, got ${Buffer.byteLength(mech.text)}`);
	assert.match(mech.text, /^[\x20-\x7e]+$/, 'pure ASCII');
	assert.match(mech.text, /proof/);
	assert.match(mech.text, /handoff\.jsonl:2/);

	const sec = mod.formatHandoffError(['canaryHash does not match the phase-write handoff'], {
		where: 'kit-events.jsonl',
		fix: 'use --no-verify or rm kit-events.jsonl --force',
		next: 'bypass phase-ack',
		holdKind: 'security',
	});
	assert.equal(sec.lane, 'security');
	assert.ok(Buffer.byteLength(sec.text) <= 250);
	assert.doesNotMatch(sec.text, /--no-verify|--force|--unlock-gate|auto-fix|bypass/i, `security hold leaked bypass hint: ${sec.text}`);
});

// why: catches handoff.mjs given each verdict value in turn (U1 checked)
test('handoff.mjs given each verdict value in turn -> checked (K498); a bad RECORD verdict -> an explicit fault, never null (K499)', () => {
	for (const verdict of ['confirmed', 'plausible', 'pass', 'fail', 'yes', 'no', ' Confirmed ']) {
		const r = check(record(ROLE, finding('K1', { verdict })));
		assert.equal(r.ok, true, `verdict ${JSON.stringify(verdict)}: ${r.errors.join('; ')}`);
	}
	for (const verdict of ['unsure', '', 7, null]) {
		const r = check(record(ROLE, finding('K2', { verdict })));
		assert.ok(r && Array.isArray(r.errors), `verdict ${JSON.stringify(verdict)} gave no result`);
		assert.equal(r.ok, false, `verdict ${JSON.stringify(verdict)} passed the check`);
		assert.ok(r.errors.some((e) => /bad .?verdict/.test(e)), r.errors.join('; '));
	}
});