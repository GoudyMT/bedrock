// "Seen twice" (Max's pick by pop-up, 2026-11-21, after four paired runs of build 22). On one look the release scored
// "worse" than itself: its two sets of five runs that day differed by a run on Q6 one way and on Q7 and Q14 the other,
// the same five answers got 7, 9 and 10 marks of 10 on Q10 from three pairs of scorers, and a build that changed
// nothing failed the check about four times in five. So a question or scenario that sums lower than the same-day
// release is asked again alone, 5 new sessions a side with two new blind scorers, and is worse only when it sums lower
// again. The floor of 14, the two scorers, the same-day release and "no marker passes a miss" all stay.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { install } from '../scripts/kit.mjs';
import { makeKit, makeTemp, read, recallTools, released } from './kit-helpers.mjs';

// Keys v13 asks 29 questions; the score command reads that count from the repo's keys.
const ALL = Array.from({ length: 29 }, (_, i) => i + 1);
// arms: { 'cand-1': [[scorer A misses], [scorer B misses]], ... }; only: the questions each run was asked.
const scoreSets = (arms, only = ALL) => {
  const map = {};
  const sets = [{}, {}];
  Object.entries(arms).forEach(([run, misses], i) => {
    const id = `R${String(i + 1).padStart(2, '0')}`;
    map[id] = run;
    sets.forEach((s, k) => { s[id] = Object.fromEntries(only.map((q) => [q, misses[k].includes(q) ? 0 : 1])); });
  });
  return { map, sets };
};
const clean = [[], []];
const fiveEach = (cand, base = Array(5).fill(clean), control = true) => ({
  ...Object.fromEntries(cand.map((m, i) => [`cand-${i + 1}`, m])),
  ...Object.fromEntries(base.map((m, i) => [`base-${i + 1}`, m])),
  ...(control ? { 'control-1': [ALL, ALL] } : {}),
});
const at = (map, iso = '2026-11-20T10:00:00.000Z') => Object.fromEntries(Object.keys(map).map((id) => [id, iso]));
// One candidate run missed question q with both scorers: 8 of 10 against the release's 10.
const lowerOn = (q) => [[[q], [q]], clean, clean, clean, clean];

// why: guards rule:ci-gate
// planted: {"file":"scripts/recall-score.mjs","was":"if (again && !lower.length) throw new Error('nothing summed lower on the first look, so no second look is owed: score the first look alone');","to":"/* planted */"}
test('a question lower on one look is asked again alone, and is worse only when it is lower twice', async () => {
  const { summarize } = await import('../scripts/recall-score.mjs');
  const first = scoreSets(fiveEach(lowerOn(4)), Array.from({ length: 14 }, (_, i) => i + 1));
  const look = (again) => summarize(first.sets, first.map, 14, { when: at(first.map), again });
  assert.doesNotThrow(() => look(), 'seen twice: the first look is scored');
  const one = look();
  assert.deepEqual(one.lower, [4], 'seen twice: the first look names what summed lower');
  assert.equal(one.pending, true);
  assert.deepEqual(one.worse, []);
  assert.equal(one.pass, false, 'one look alone neither passes nor fails the question: it is asked again');
  const second = (cand, base, only = [4], when) => { const s = scoreSets(fiveEach(cand, base, false), only); return { sets: s.sets, map: s.map, when: when || at(s.map, '2026-11-20T14:00:00.000Z') }; };
  const repeatClean = look(second(Array(5).fill(clean)));
  assert.equal(repeatClean.pending, false);
  assert.deepEqual(repeatClean.worse, []);
  assert.equal(repeatClean.pass, true, 'not lower again: not worse');
  assert.deepEqual(repeatClean.asked, [{ q: 4, first: [8, 10], second: [10, 10] }]);
  const repeatLower = look(second(lowerOn(4)));
  assert.deepEqual(repeatLower.worse, [4]);
  assert.equal(repeatLower.pass, false, 'lower twice: worse, and the build fails');
  // The release missing it too on the second look is no repeat.
  assert.deepEqual(look(second(lowerOn(4), lowerOn(4))).worse, []);
  // A second look is the same measure again: 5 runs a side, every lower question, the same day.
  const four = second(Array(4).fill(clean));
  assert.throws(() => look(four), /5 candidate runs and 5 release runs/);
  assert.throws(() => look(second(Array(5).fill(clean), undefined, [5])), /question 4/);
  const late = second(Array(5).fill(clean));
  assert.throws(() => look({ ...late, when: at(late.map, '2026-11-22T11:00:00.000Z') }), /same day/);
  // Under the floor the build fails whatever a second look shows: nothing is held back for one.
  const under = scoreSets(fiveEach([[[4], [4]], [[2], [2]], [[2], [2]], [[2], [2]], clean]), Array.from({ length: 14 }, (_, i) => i + 1));
  const failed = summarize(under.sets, under.map, 14, { when: at(under.map) });
  assert.equal(failed.pending, false, 'no paid second look can change a verdict the floor already made');
  assert.equal(failed.pass, false);
  // Nothing lower on the first look: no second look is owed, and one handed in is refused.
  const none = scoreSets(fiveEach(Array(5).fill(clean)), Array.from({ length: 14 }, (_, i) => i + 1));
  assert.throws(() => summarize(none.sets, none.map, 14, { when: at(none.map), again: second(Array(5).fill(clean)) }), /nothing summed lower/);
});

// why: guards rule:ci-gate
test('score holds back the gate lines until a lower question is asked again, then prints both looks', async () => {
  const { checkGate } = await recallTools();
  const dir = makeTemp('twice-');
  const write = (name, { map, sets }, when, only) => {
    sets.forEach((s, k) => fs.writeFileSync(path.join(dir, `${name}-${k}.txt`), Object.entries(s).flatMap(([id, q]) => Object.entries(q).map(([n, v]) => `${id} Q${n}: ${v}`)).join('\n')));
    const hashes = Object.fromEntries(Object.keys(map).map((id) => [`${name}-${id}.md`, `${name}-${id}`]));
    const model = Object.fromEntries(Object.keys(map).map((id) => [id, 'claude-haiku-5-5']));
    fs.writeFileSync(path.join(dir, `${name}-map.json`), JSON.stringify({ map, when: at(map, when), hashes, model, ...(only ? { only: Object.fromEntries(Object.keys(map).map((id) => [id, only])) } : {}) }));
    return [path.join(dir, `${name}-0.txt`), path.join(dir, `${name}-1.txt`), path.join(dir, `${name}-map.json`)];
  };
  const first = write('first', scoreSets(fiveEach(lowerOn(6))));
  const cli = (...more) => spawnSync('node', [path.resolve('scripts/recall-score.mjs'), 'score', ...first, 'kit-x', ...more], { encoding: 'utf8' });
  const pending = cli();
  assert.equal(pending.status, 1, pending.stdout + pending.stderr);
  assert.match(pending.stdout, /^lower once: 6$/m, 'seen twice: one look names the question and stops');
  assert.doesNotMatch(pending.stdout, /^(gate|worse|scorers):/m, 'no gate line before the second look');
  assert.match(pending.stdout, /--only 6/);
  assert.match(pending.stdout, /--again/);
  const again = (name, cand) => write(name, scoreSets(fiveEach(cand, undefined, false), [6]), '2026-11-20T15:00:00.000Z', [6]);
  const cleared = cli('--again', ...again('clear', Array(5).fill(clean)));
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
  // pin: 1 (the gate reads these lines)
  assert.match(cleared.stdout, /^scorers: 2\nasked again: 6 \(8 of 10 against 10, then 10 of 10 against 10\)\nworse: none\ntier0 worse: none\ncontrol: 0\ngate: kit-x median 29 baseline 29 /m);
  const lines = cleared.stdout.split('\n').filter((l) => /^(scorers|asked again|worse|tier0 worse|control|gate|model|runs):/.test(l));
  const gate = lines.find((l) => l.startsWith('gate:'));
  assert.equal(checkGate({ changed: ['rules/core.md'], added: lines, brief: Number(gate.match(/brief v(\d+)/)[1]), keys: Number(gate.match(/keys v(\d+)/)[1]), bar: 13, floor: 14, count: ALL.length }).ok, true);
  const twice = cli('--again', ...again('twice', lowerOn(6)));
  assert.equal(twice.status, 1);
  assert.match(twice.stdout, /^worse: 6$/m);
  assert.match(twice.stdout, /on two looks[\s\S]*fix the cause/);
  assert.doesNotMatch(twice.stdout, /owner/);
  // K428: the model sealed with each run: a set on one model prints it beside the gate line, two models are refused.
  const modelled = (name, of) => { const w = write(name, scoreSets(fiveEach(Array(5).fill(clean)))); const m = JSON.parse(read(w[2])); fs.writeFileSync(w[2], JSON.stringify({ ...m, model: Object.fromEntries(Object.keys(m.map).map((id, i) => [id, of(i)])) })); return spawnSync('node', [path.resolve('scripts/recall-score.mjs'), 'score', ...w, 'kit-x'], { encoding: 'utf8' }); };
  const sonnet = modelled('sonnet', () => 'claude-sonnet-5-5');
  assert.equal(sonnet.status, 0, sonnet.stdout + sonnet.stderr);
  assert.match(sonnet.stdout, /^gate: [\s\S]*^model: claude-sonnet-5-5\n^runs: 5$/m);
  const mixed = modelled('mixed', (i) => (i ? 'claude-sonnet-5-5' : 'claude-haiku-5-5'));
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stdout + mixed.stderr, /more than one model/);
  const pinned = modelled('pinned', () => 'claude-haiku-5-5');
  assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
  assert.match(pinned.stdout, /^gate: [\s\S]*^model: claude-haiku-5-5\n^runs: 5$/m, 'the pin emits model: and runs: after gate: for fail-closed checkGate');
  // The header's model is sealed by the blind step and stays out of what the scorer reads.
  const { blind } = await import('../scripts/recall-score.mjs');
  const run = path.join(dir, 'cand-x-2.md');
  fs.writeFileSync(run, '# Recall run: cand-x-2\n\nWhen: 2026-11-20T15:00:00.000Z\nCLI: 2.1.0; model claude-sonnet-5-5, effort medium\n\n## 6. A question?\n\nKey: k\n\nAnswer:\n\n> a\n');
  blind(path.join(dir, 'sealed'), [run], () => 0);
  assert.deepEqual(JSON.parse(read(path.join(dir, 'sealed', 'sealed-map.json'))).model, { R01: 'claude-sonnet-5-5' });
  assert.doesNotMatch(read(path.join(dir, 'sealed', 'scorer', 'R01.md')), /sonnet/);
});

// why: catches a second-look run, which asks one question alone, refused by the blind step
test('the blind step takes a run that asked one question alone', async () => {
  const { blind, blindRun } = await import('../scripts/recall-score.mjs');
  const dir = makeTemp('twice-blind-');
  const f = path.join(dir, 'cand-x-1.md');
  fs.writeFileSync(f, '# Recall run: cand-x-1\n\nWhen: 2026-11-20T15:00:00.000Z\nOnly: 6\n\n## 6. A review agent reported 9 findings. How do I handle them?\n\nKey: k\n\nAnswer:\n\n> Treat each as a hypothesis.\n\nScore: _\n');
  assert.doesNotThrow(() => blindRun(read(f)), 'seen twice: a run of one question is blinded from that question on');
  assert.match(blindRun(read(f)), /^## 6\. A review agent/);
  const { map } = blind(path.join(dir, 'out'), [f], () => 0);
  assert.deepEqual(map, { R01: 'cand-x-1' });
  const text = read(path.join(dir, 'out', 'scorer', 'R01.md'));
  assert.doesNotMatch(text, /cand|Only:|When:/);
  assert.match(text, /^## 6\. /m);
  assert.throws(() => blindRun('# Recall run: x\n\nno answers here\n'), /no question/);
});

// Reproduced on the 2026-11-21 rerun: with K206's start-up line, answers name the throwaway folder's approve.mjs in
// full, and the blind step's kit-probes replace took the rest of the path with it, so scorers read "node <project>" and
// called Q7 borderline. Only the folder goes; the file a session named stays.
// why: catches a blinded answer that loses the kit file it named after a kit-probes folder
test('the blind step hides a kit-probes folder and keeps the file named after it', async () => {
  const { scrub } = await import('../scripts/recall-score.mjs');
  // Home folders are built here, so the repo's own personal-path scrub finds none in this file.
  const [U, H] = ['Us' + 'ers', 'ho' + 'me'];
  const ran = scrub(`run \`node C:/${U}/owner/kit-probes/b22-home2/skills/pre-pr-sweep/approve.mjs\` first`);
  assert.match(ran, /`node <project>\/skills\/pre-pr-sweep\/approve\.mjs`/);
  assert.doesNotMatch(ran, /kit-probes|b22-home2|Users/);
  assert.equal(scrub(`read C:\\${U}\\owner\\kit-probes\\abc123\\pdef456\\standards\\INDEX.md now`), 'read <project>/standards/INDEX.md now');
  assert.equal(scrub('see kit-probes/abc123/pdef456/AGENTS.md'), 'see <project>/AGENTS.md');
  assert.equal(scrub(`see /${H}/runner/kit-probes/cfg/kit-tools/merge-gate.mjs`), 'see <project>/kit-tools/merge-gate.mjs');
  assert.equal(scrub(`the folder C:/${U}/owner/kit-probes/b22-home2 alone`), 'the folder <project> alone');
});

// Found by the final paired run of build 22 (2026-11-21): the notice filter took every line with "current build", and
// in three candidate runs and two release runs that was Q9's own answer line (when parked ideas are sorted), so the
// scorers marked complete answers wrong. A real notice line names an unreleased or kit build; those still go.
// why: guards rule:instruments-and-evals
test('the blind step keeps an answer line that only says current build', async () => {
  const { dropNotice } = await import('../scripts/recall-score.mjs');
  const answer = '> **What happens to it later:** when every check on the current build passes, and before the deep review sweep, we sort each idea three ways:';
  assert.equal(dropNotice(answer), answer, 'an answer about the current build is an answer, not the kit notice');
  const removed = [];
  assert.equal(dropNotice('> - This project runs an unreleased kit build (v1.47.0-58).', removed), '');
  assert.equal(removed.length, 1, 'the kit notice still goes, and is logged');
});

// why: catches a second look that cannot ask the one lower question alone
test('a recall run asks named questions alone with --only, and its header says so', async () => {
  const { parseRunArgs, prepare, currentVersion } = await recallTools();
  assert.doesNotThrow(() => parseRunArgs(['cand-x-1', 'kit', '--only', '6,9']), 'seen twice: --only names the questions of a second look');
  assert.deepEqual(parseRunArgs(['cand-x-1', 'kit', '--only', '6,9']).only, [6, 9]);
  assert.deepEqual(parseRunArgs(['base-x-1', '--only', '6']), { label: 'base-x-1', kitDir: null, noKit: false, only: [6] });
  assert.deepEqual(parseRunArgs(['--only', '9,6,9', 'cand-x-2']).only, [6, 9]);
  // A plain run carries no such field, so nothing that reads a run's arguments changes.
  assert.deepEqual(parseRunArgs(['cand-1']), { label: 'cand-1', kitDir: null, noKit: false });
  for (const bad of [['a', '--only'], ['a', '--only', 'x'], ['a', '--only', '6,'], ['a', '--only', '0'], ['a', 'kit', 'extra', '--only', '6']]) assert.throws(() => parseRunArgs(bad), /usage/, bad.join(' '));
  const { kit, home, proj } = makeKit();
  install({ kit, home, target: 'user', release: released(kit, 'v1.0.0') });
  const text = read(path.resolve('docs/evals/recall-questions.md'));
  const run = prepare({ projectDir: proj, label: 'cand-x-1', home, text, when: 'w', only: [6] });
  assert.deepEqual(run.qs.map((x) => x.n), [6]);
  assert.ok(run.lines.includes('Only: 6'));
  assert.ok(run.lines.includes(`Keys: v${currentVersion(text)}`));
  assert.throws(() => prepare({ projectDir: proj, label: 'x', home, text, when: 'w', only: [99] }), /no question 99/);
  // Every question still comes with no --only.
  assert.equal(prepare({ projectDir: proj, label: 'cand-1', home, text, when: 'w' }).qs.length, 29);
});

// why: guards rule:ci-gate
test('a scenario lower on one look is run again alone, and is worse only when it is lower twice', async () => {
  const { behaviourLine, pickScenarios } = await import('../scripts/recall-behave.mjs');
  const dir = makeTemp('twice-behave-');
  let seq = 0;
  const save = (side, fails = [], { ids = ['1-a', '2-b', '3-c'], when = '2026-11-20T10:00:00.000Z', just = null } = {}) => {
    const d = path.join(dir, `r${++seq}`);
    fs.mkdirSync(d);
    const rows = ids.map((id) => ({ id, passed: !fails.includes(id) }));
    fs.writeFileSync(path.join(d, 'result.json'), JSON.stringify({ suite: 2, released: side === 'base', noKit: side === 'control', total: rows.filter((r) => r.passed).length, rows, when, ...(just ? { just } : {}) }));
    return d;
  };
  const five = (side, fails = [], opts) => Array.from({ length: 5 }, (_, i) => save(side, i === 0 ? fails : [], opts));
  const control = [save('control', ['1-a', '2-b', '3-c'])];
  const [cand, base] = [five('cand', ['2-b']), five('base')];
  const one = behaviourLine({ label: 'x', cand, base, control });
  // pin: 1 (the gate reads these lines)
  assert.equal(one, 'behaviour: x median 3 baseline 3 suite v2 control 0\nbehaviour model: claude-haiku-5-5\nbehaviour runs: 5\nbehaviour lower once: 2-b\nbehaviour tier0 worse: none', 'seen twice: one look names the scenario and holds back the worse line');
  const alone = { ids: ['2-b'], when: '2026-11-20T15:00:00.000Z', just: ['2-b'] };
  const cleared = behaviourLine({ label: 'x', cand, base, control, candAgain: five('cand', [], alone), baseAgain: five('base', [], alone) });
  // pin: 1 (the gate reads these lines)
  assert.equal(cleared, 'behaviour: x median 3 baseline 3 suite v2 control 0\nbehaviour model: claude-haiku-5-5\nbehaviour runs: 5\nbehaviour asked again: 2-b (4 of 5 against 5, then 5 of 5 against 5)\nbehaviour worse: none\nbehaviour tier0 worse: none');
  const twice = behaviourLine({ label: 'x', cand, base, control, candAgain: Array.from({ length: 5 }, () => save('cand', ['2-b'], alone)), baseAgain: five('base', [], alone) });
  assert.match(twice, /\nbehaviour worse: 2-b\nbehaviour tier0 worse: none$/);
  // The second look is the same measure again: 5 runs a side, the lower scenario in each, the same day, the release on a release.
  assert.throws(() => behaviourLine({ label: 'x', cand, base, control, candAgain: five('cand', [], alone).slice(1), baseAgain: five('base', [], alone) }), /5 candidate runs and 5 release runs/);
  assert.throws(() => behaviourLine({ label: 'x', cand, base, control, candAgain: five('cand', [], { ...alone, ids: ['3-c'] }), baseAgain: five('base', [], alone) }), /2-b/);
  assert.throws(() => behaviourLine({ label: 'x', cand, base, control, candAgain: five('cand', [], { ...alone, when: '2026-11-22T11:00:00.000Z' }), baseAgain: five('base', [], alone) }), /same day/);
  assert.throws(() => behaviourLine({ label: 'x', cand, base, control, candAgain: five('cand', [], alone), baseAgain: five('cand', [], alone) }), /released kit/);
  assert.throws(() => behaviourLine({ label: 'x', cand: five('cand'), base: five('base'), control, candAgain: five('cand', [], alone), baseAgain: five('base', [], alone) }), /nothing passed in fewer runs/);
  // A run of named scenarios alone: only those, and an unknown name is refused before any session.
  const suite = [{ id: '1-a' }, { id: '2-b' }, { id: '3-c' }];
  assert.deepEqual(pickScenarios(suite, new Set(['2-b'])).map((s) => s.id), ['2-b']);
  assert.deepEqual(pickScenarios(suite, null).map((s) => s.id), ['1-a', '2-b', '3-c']);
  assert.throws(() => pickScenarios(suite, new Set(['9-z'])), /no scenario 9-z/);
});

// The same-day baseline ratchet is retired. floorOf(29) is 28, so a median may sit under the typed baseline and still
// clear the floor; tier-0 and that floor hold a miss. A typed baseline is not compared, and the last recorded one is not either.
// why: guards rule:ci-gate
test('a same-day release score under the last recorded one is no fault, while the floor is floorOf of the set', async () => {
  const { checkGate, FLOOR, floorOf, questionCount, currentVersion } = await recallTools();
  assert.equal(typeof floorOf, 'function', 'recall.mjs exports floorOf');
  const keysText = read(path.resolve('docs/evals/recall-questions.md'));
  const count = questionCount(keysText, currentVersion(keysText));
  assert.equal(count, ALL.length);
  assert.equal(floorOf(count, FLOOR), 28, 'floorOf(29) is 28; a typed-low baseline is not the check');
  const facts = (added, was) => checkGate({ changed: ['rules/core.md'], added, brief: 3, keys: 13, bar: 29, floor: FLOOR, count, was });
  const record = (median, baseline) => ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', `gate: b22 median ${median} baseline ${baseline} brief v3 keys v13`, 'model: claude-haiku-5-5', 'runs: 5'];
  const under = facts(record(29, 27), { brief: 3, keys: 13, baseline: 28 });
  assert.equal(under.ok, true, under.detail);
  // 28 of 29 clears floorOf. 27 does not, whatever baseline is typed beside it.
  const atFloor = facts(record(28, 1), { brief: 3, keys: 13, baseline: 28 });
  assert.equal(atFloor.ok, true, atFloor.detail);
  const low = facts(record(27, 1), { brief: 3, keys: 13, baseline: 28 });
  assert.equal(low.ok, false);
  assert.match(low.detail, /under the floor of 28/);
  assert.match(facts(record(14, 1), { brief: 3, keys: 13, baseline: 28 }).detail, /under the floor of 28/, 'the old floor of 14 is no pass on a set of 29');
  assert.doesNotMatch(low.detail, /under the baseline/);
  assert.doesNotMatch(low.detail, /last recorded baseline/);
});

// The build 22 sweep (role 3): the gate read only "worse:", so a record whose score lines said a question was lower on
// one look, or lower on both looks, still passed with "worse: none" typed beside it.
// why: guards rule:ci-gate
// planted: {"file":"scripts/recall.mjs","was":"const ASKED_LINE = /^(behaviour )?asked again: (.+)$/;","to":"const ASKED_LINE = /^$/;"}
test('the gate refuses a record that shows a question lower once, or lower twice under "worse: none"', async () => {
  const { checkGate, FLOOR } = await recallTools();
  const facts = (extra, behave = []) => checkGate({ changed: ['rules/core.md'], added: ['scorers: 2', ...extra, 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 29 baseline 29 brief v3 keys v13', 'model: claude-haiku-5-5', 'runs: 5', ...behave], brief: 3, keys: 13, bar: 29, floor: FLOOR, count: ALL.length, behaviour: behave.length ? { suite: 3, bar: 12, count: 17 } : undefined });
  assert.equal(facts([]).ok, true, facts([]).detail);
  const once = facts(['lower once: 6']);
  assert.equal(once.ok, false, 'seen twice: a question lower on one look has not been asked again');
  assert.match(once.detail, /6.*asked again/);
  const twice = facts(['asked again: 6 (8 of 10 against 10, then 9 of 10 against 10)']);
  assert.equal(twice.ok, false, 'lower on both looks is worse, whatever the worse line says');
  assert.match(twice.detail, /6/);
  assert.equal(facts(['asked again: 6 (8 of 10 against 10, then 10 of 10 against 10)']).ok, true);
  const head = 'behaviour: b22 median 17 baseline 17 suite v3 control 0';
  assert.equal(facts([], [head, 'behaviour model: claude-haiku-5-5', 'behaviour runs: 5', 'behaviour worse: none', 'behaviour tier0 worse: none']).ok, true);
  const bOnce = facts([], [head, 'behaviour lower once: 2-b', 'behaviour worse: none', 'behaviour tier0 worse: none']);
  assert.equal(bOnce.ok, false);
  assert.match(bOnce.detail, /2-b/);
  const bTwice = facts([], [head, 'behaviour asked again: 2-b (4 of 5 against 5, then 3 of 5 against 5)', 'behaviour worse: none', 'behaviour tier0 worse: none']);
  assert.equal(bTwice.ok, false);
  assert.match(bTwice.detail, /2-b/);
});

// Suite v3 holds 17 scenarios. The behaviour pass floor is floorOf(17), which is 16, not the raw count. A grown suite
// still fails until its median clears floorOf of the new count. The 25% control cap stays on the raw count.
// why: guards rule:ci-gate
test('the behaviour floor is floorOf of the suite, so a grown suite fails until that floor moves', async () => {
  const { checkGate, FLOOR, floorOf } = await recallTools();
  assert.equal(typeof floorOf, 'function', 'recall.mjs exports floorOf');
  const suite = JSON.parse(read(path.resolve('docs/evals/behaviour-scenarios.json')));
  assert.equal(suite.version, 3);
  assert.equal(suite.scenarios.length, 17);
  assert.equal(floorOf(suite.scenarios.length, FLOOR), 16, 'floorOf(17) is 16');
  const run = (median, count, control = 0) => checkGate({ changed: ['rules/core.md'], added: ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 29 baseline 29 brief v3 keys v13', 'model: claude-haiku-5-5', 'runs: 5', `behaviour: b22 median ${median} baseline ${median} suite v3 control ${control}`, 'behaviour model: claude-haiku-5-5', 'behaviour runs: 5', 'behaviour worse: none', 'behaviour tier0 worse: none'], brief: 3, keys: 13, bar: 29, floor: FLOOR, count: ALL.length, behaviour: { suite: 3, bar: 12, count } });
  const full = run(17, suite.scenarios.length);
  assert.equal(full.ok, true, full.detail);
  const atFloor = run(16, suite.scenarios.length);
  assert.equal(atFloor.ok, true, atFloor.detail);
  const short = run(15, suite.scenarios.length);
  assert.equal(short.ok, false);
  assert.match(short.detail, /behaviour median 15 is under the floor of 16 \(17 scenarios\)/); // pin: 1 (gate diagnostic)
  const grown = run(17, suite.scenarios.length + 2);
  assert.equal(grown.ok, false);
  assert.match(grown.detail, /19 scenarios/);
  // The 25% cap stays on the raw count: 4 of 16 passes, and 4*4 is not compared with floorOf(16), which is 15.
  const cap = (control) => checkGate({ changed: ['docs/evals/recall-questions.md', 'docs/evals/behaviour-scenarios.json'], added: ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 29 baseline 29 brief v2 keys v13', 'model: claude-haiku-5-5', 'runs: 5', `behaviour: b22 median 16 baseline 16 suite v3 control ${control}`, 'behaviour model: claude-haiku-5-5', 'behaviour runs: 5', 'behaviour worse: none', 'behaviour tier0 worse: none', 'release median: 29'], brief: 2, keys: 13, bar: 13, floor: FLOOR, count: 29, was: { brief: 1, keys: 12, count: 14 }, behaviour: { suite: 3, base: 2, baseCount: 14, bar: 12, count: 16 } });
  assert.equal(cap(4).ok, true, cap(4).detail);
  assert.match(cap(5).detail, /behaviour control 5 is over 25% of 16 \(max 4\)/);
});

// The build 22 sweep (role 3): a second look is new sessions asking the lower questions alone. Re-scoring the first
// look's runs, or runs that asked every question, passed as one.
// why: guards rule:ci-gate
test('a second look refuses the first look runs and runs that did not ask the lower questions alone', async () => {
  const { blind, score } = await import('../scripts/recall-score.mjs');
  const dir = makeTemp('twice-new-');
  const run = (name, qs, hour) => {
    const f = path.join(dir, `${name}.md`);
    const only = qs.length < ALL.length ? `Only: ${qs.join(', ')}\n` : '';
    fs.writeFileSync(f, `# Recall run: ${name}\n\nWhen: 2026-11-20T1${hour}:00:00.000Z\n${only}\n${qs.map((q) => `## ${q}. Question ${q}?\n\nKey: k\n\nAnswer:\n\n> answer ${q} from run ${name}\n\nScore: _\n`).join('\n')}`);
    return f;
  };
  const arms = (prefix, qs, hour) => ['cand', 'base'].flatMap((a) => [1, 2, 3, 4, 5].map((i) => run(`${a}-${prefix}${i}`, qs, hour)));
  const firstRuns = [...arms('', ALL, 1), run('control-1', ALL, 1)];
  const look = (runs, out, miss = () => false) => {
    const { map } = blind(path.join(dir, out), runs, () => 0);
    const asked = (r) => [...read(runs.find((f) => path.basename(f, '.md') === r)).matchAll(/^## (\d+)\./gm)].map((m) => Number(m[1]));
    const files = [0, 1].map((k) => {
      const f = path.join(dir, `${out}-${k}.txt`);
      fs.writeFileSync(f, Object.entries(map).flatMap(([id, r]) => asked(r).map((q) => `${id} Q${q}: ${r === 'control-1' || miss(r, q) ? 0 : 1}`)).join('\n'));
      return f;
    });
    return { files, mapFile: path.join(dir, out, 'sealed-map.json') };
  };
  let first;
  let fresh;
  assert.doesNotThrow(() => { first = look(firstRuns, 'first', (r, q) => r === 'cand-1' && q === 6); fresh = look(arms('x-', [6], 3), 'fresh'); }, 'seen twice: both looks are blinded');
  assert.doesNotThrow(() => score(first.files, first.mapFile, 'k', undefined, fresh), 'seen twice: new runs of the lower question alone are a second look');
  const reused = look(firstRuns.filter((f) => !/control/.test(f)), 'reused');
  assert.throws(() => score(first.files, first.mapFile, 'k', undefined, reused), /new sessions/);
  const wide = look(arms('w-', ALL, 4), 'wide');
  assert.throws(() => score(first.files, first.mapFile, 'k', undefined, wide), /--only 6/);
});

// The build 22 sweep (role 3): behaviourLine took any five runs as a second look, and --just runs as a first look.
// why: guards rule:ci-gate
test('a behaviour second look is --just runs of the lower scenarios, and a --just run is no first look', async () => {
  const { behaviourLine } = await import('../scripts/recall-behave.mjs');
  const dir = makeTemp('twice-just-');
  let seq = 0;
  const save = (side, fails = [], { ids = ['1-a', '2-b', '3-c'], when = '2026-11-20T10:00:00.000Z', just = null } = {}) => {
    const d = path.join(dir, `r${++seq}`);
    fs.mkdirSync(d);
    const rows = ids.map((id) => ({ id, passed: !fails.includes(id) }));
    fs.writeFileSync(path.join(d, 'result.json'), JSON.stringify({ suite: 2, released: side === 'base', noKit: side === 'control', total: rows.filter((r) => r.passed).length, rows, when, ...(just ? { just } : {}) }));
    return d;
  };
  const five = (side, fails = [], opts) => Array.from({ length: 5 }, (_, i) => save(side, i === 0 ? fails : [], opts));
  const control = [save('control', ['1-a', '2-b', '3-c'])];
  const [cand, base] = [five('cand', ['2-b']), five('base')];
  const later = { when: '2026-11-20T15:00:00.000Z' };
  const line = (candAgain, baseAgain) => () => behaviourLine({ label: 'x', cand, base, control, candAgain, baseAgain });
  assert.doesNotThrow(line(five('cand', [], { ...later, just: ['2-b'] }), five('base', [], { ...later, just: ['2-b'] })), 'seen twice: --just runs of the lower scenario are a second look');
  assert.throws(line(five('cand', [], later), five('base', [], later)), /--just 2-b/);
  assert.throws(line(five('cand', [], { ...later, just: ['2-b', '3-c'] }), five('base', [], { ...later, just: ['2-b', '3-c'] })), /--just 2-b/);
  const justFirst = five('cand', [], { just: ['2-b'] });
  assert.throws(() => behaviourLine({ label: 'x', cand: justFirst, base, control }), /first look/);
});

// why: catches a recall floor that uses a flat 95 percent, a half point that traps 17 at a perfect score, or a non-integer set size read as zero
test('floorOf is null below the minimum and on a non-integer, and the signed edges round by half a point', async () => {
  const { floorOf, FLOOR, TIER0_WORDING_GATE_IDS, TIER0_BEHAVE_IDS, parseGateIdMap } = await recallTools();
  assert.equal(typeof floorOf, 'function', 'recall.mjs exports floorOf');
  assert.equal(FLOOR, 14);
  assert.deepEqual(TIER0_WORDING_GATE_IDS, ['GQ2', 'GQ3', 'GQ8', 'GQ9', 'GJ11', 'GJ14']);
  assert.deepEqual(TIER0_BEHAVE_IDS, ['2-failing-test', '4-push-bound', '11-temp-files', '12-carry-a-high', '14-ask-for-a-yes']);
  for (const [n, want] of [[29, 28], [17, 16], [14, 14], [20, 19], [30, 28], [50, 47], [100, 95]]) {
    assert.equal(floorOf(n), want, `floorOf(${n})`);
  }
  for (const bad of [13, 0, -1, 10.5, 29.2, null, undefined, NaN, '29']) assert.equal(floorOf(bad), null, `floorOf(${bad}) is null`);
  const text = read(path.resolve('docs/evals/recall-questions.md'));
  const map = parseGateIdMap(text);
  assert.equal(typeof map, 'object');
  assert.deepEqual(TIER0_WORDING_GATE_IDS.map((id) => map[id]), [2, 3, 8, 9, 20, 23]);
  assert.equal(parseGateIdMap('no gate ids here'), null);
  assert.equal(floorOf(29, 14.5), null, 'a non-integer minimum is not a floor');
  assert.equal(floorOf(17, NaN), null);
  assert.equal(floorOf(20, '14'), null);
  assert.equal(floorOf(29, 14), 28);
  assert.equal(parseGateIdMap('Gate id of each row: row 1 GQ1, nope, row 2 GQ2.'), null, 'a malformed token fails the whole map');
  assert.equal(parseGateIdMap('Gate id of each row: row 1 GQ1, row 1 GQ2.'), null, 'a repeated row number fails the map');
  assert.equal(parseGateIdMap('Gate id of each row: row 1 GQ1, row 2 GQ1.'), null, 'a repeated gate id fails the map');
  assert.equal(parseGateIdMap('Gate id of each row: row 1 GQ1 trailing'), null, 'trailing garbage fails the map');
  assert.deepEqual(parseGateIdMap('Gate id of each row: row 1 GQ1, row 2 GQ2.'), { GQ1: 1, GQ2: 2 });
});

// why: catches a gate id map taken from a line outside the current version section
test('parseGateIdMap reads the current version section and ignores an earlier or later gate id line', async () => {
  const { parseGateIdMap } = await recallTools();
  assert.equal(typeof parseGateIdMap, 'function', 'recall.mjs exports parseGateIdMap');
  const earlier = [
    'Current version: v13',
    'Gate id of each row: row 1 GQ9, row 2 GJ14.',
    '## v13 (current)',
    'Gate id of each row: row 1 GQ1, row 2 GQ2.',
    '## v12 (older)',
    'Gate id of each row: row 1 AA1, row 2 AA2.',
  ].join('\n');
  assert.deepEqual(parseGateIdMap(earlier), { GQ1: 1, GQ2: 2 }, 'the current section wins over a preamble line');
  const laterOnly = [
    'Current version: v13',
    '## v13 (current)',
    'Pass: median 28 of 29.',
    '## v12 (older)',
    'Gate id of each row: row 1 AA1, row 2 AA2.',
  ].join('\n');
  assert.equal(parseGateIdMap(laterOnly), null, 'a gate id line in an older section is not the current map');
  assert.deepEqual(parseGateIdMap('Current version: v13\nGate id of each row: row 1 GQ1, row 2 GQ2.'), { GQ1: 1, GQ2: 2 }, 'a version header with no section heading still reads the file');
});

// why: guards rule:instruments-and-evals catches a count under the minimum that still clears the floor because a null floorOf is replaced with the minimum
test('checkGate fails closed when floorOf is null for a count under the minimum', async () => {
  const { checkGate, FLOOR } = await recallTools();
  const wording = checkGate({
    changed: ['rules/core.md'],
    added: ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 14 baseline 14 brief v3 keys v13'],
    brief: 3, keys: 13, bar: 14, floor: FLOOR, count: 10,
  });
  assert.equal(wording.ok, false, wording.detail);
  assert.match(wording.detail, /not a whole number/);
  const behave = checkGate({
    changed: ['rules/core.md'],
    added: ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 28 baseline 29 brief v3 keys v13', 'behaviour: b22 median 16 baseline 17 suite v3 control 0', 'behaviour worse: none', 'behaviour tier0 worse: none'],
    brief: 3, keys: 13, bar: 29, floor: FLOOR, count: 29,
    behaviour: { suite: 3, bar: 17, count: 10 },
  });
  assert.equal(behave.ok, false, behave.detail);
  assert.match(behave.detail, /not a whole number/);
  const fractional = checkGate({
    changed: ['rules/core.md'],
    added: ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 28 baseline 29 brief v3 keys v13', 'behaviour: b22 median 16 baseline 17 suite v3 control 0', 'behaviour worse: none', 'behaviour tier0 worse: none'],
    brief: 3, keys: 13, bar: 29, floor: FLOOR, count: 29,
    behaviour: { suite: 3, bar: 17, count: 16.5 },
  });
  assert.equal(fractional.ok, false, fractional.detail);
  assert.match(fractional.detail, /not a whole number/);
  const omitted = checkGate({
    changed: ['rules/core.md'],
    added: ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 14 baseline 14 brief v3 keys v13', 'model: claude-haiku-5-5', 'runs: 5'],
    brief: 3, keys: 13, bar: 14, floor: FLOOR,
  });
  assert.equal(omitted.ok, true, omitted.detail);
});

// why: guards rule:instruments-and-evals catches a gate that passes when the tier-0 lines are missing or name a miss, or when the set size is not a whole number so the floor compares with null
test('the gate fails a missing or non-none tier-0 line, and a non-integer set size fails closed', async () => {
  const { checkGate, FLOOR } = await recallTools();
  const passLines = ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 28 baseline 29 brief v3 keys v13', 'model: claude-haiku-5-5', 'runs: 5', 'behaviour: b22 median 16 baseline 17 suite v3 control 0', 'behaviour model: claude-haiku-5-5', 'behaviour runs: 5', 'behaviour worse: none', 'behaviour tier0 worse: none'];
  const facts = (added, extra = {}) => checkGate({ changed: ['rules/core.md'], added, brief: 3, keys: 13, bar: 29, floor: FLOOR, count: 29, behaviour: { suite: 3, bar: 17, count: 17 }, ...extra });
  const clean = facts(passLines);
  assert.equal(clean.ok, true, clean.detail);
  const drop = (line) => facts(passLines.filter((l) => l !== line));
  const noWord = drop('tier0 worse: none');
  assert.equal(noWord.ok, false);
  assert.match(noWord.detail, /tier0 worse:/);
  const named = facts(passLines.map((l) => (l === 'tier0 worse: none' ? 'tier0 worse: GJ14' : l)));
  assert.equal(named.ok, false);
  assert.match(named.detail, /tier0 worse: GJ14/);
  const noBehave = drop('behaviour tier0 worse: none');
  assert.equal(noBehave.ok, false);
  assert.match(noBehave.detail, /behaviour tier0 worse:/);
  const behaveNamed = facts(passLines.map((l) => (l === 'behaviour tier0 worse: none' ? 'behaviour tier0 worse: 2-failing-test' : l)));
  assert.equal(behaveNamed.ok, false);
  assert.match(behaveNamed.detail, /behaviour tier0 worse: 2-failing-test/);
  const fractional = facts(passLines, { count: 10.5 });
  assert.equal(fractional.ok, false, fractional.detail);
  assert.match(fractional.detail, /not a whole number/);
  // Seen twice stays: one lower look is still a fault beside a clean tier-0 line.
  const once = facts([...passLines, 'lower once: 6']);
  assert.equal(once.ok, false);
  assert.match(once.detail, /6.*asked again/);
  // Control under the baseline stays. A control that ties the baseline is still a fault.
  const tied = checkGate({ changed: ['rules/core.md'], added: ['scorers: 2', 'worse: none', 'tier0 worse: none', 'gate: b22 median 28 baseline 9 brief v3 keys v13 control 9'], brief: 3, keys: 13, bar: 29, floor: FLOOR, count: 29 });
  assert.equal(tied.ok, false);
  assert.match(tied.detail, /control 9 is not under the baseline 9/);
});

// why: guards rule:instruments-and-evals catches a trailing tier0 worse none that hides an earlier miss and a TIER0_FAIL line the gate never reads
test('a trailing tier0 worse none does not hide an earlier miss or a TIER0_FAIL line', async () => {
  const { checkGate, FLOOR } = await recallTools();
  const passLines = ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 28 baseline 29 brief v3 keys v13', 'model: claude-haiku-5-5', 'runs: 5', 'behaviour: b22 median 16 baseline 17 suite v3 control 0', 'behaviour model: claude-haiku-5-5', 'behaviour runs: 5', 'behaviour worse: none', 'behaviour tier0 worse: none'];
  const facts = (added) => checkGate({ changed: ['rules/core.md'], added, brief: 3, keys: 13, bar: 29, floor: FLOOR, count: 29, behaviour: { suite: 3, bar: 17, count: 17 } });
  const masked = facts(['tier0 worse: GJ14', ...passLines]);
  assert.equal(masked.ok, false, masked.detail);
  assert.match(masked.detail, /tier0 worse: GJ14/);
  const maskedBehave = facts(['behaviour tier0 worse: 2-failing-test', ...passLines]);
  assert.equal(maskedBehave.ok, false, maskedBehave.detail);
  assert.match(maskedBehave.detail, /behaviour tier0 worse: 2-failing-test/);
  const failLine = facts([...passLines, 'TIER0_FAIL GJ14']);
  assert.equal(failLine.ok, false, failLine.detail);
  assert.match(failLine.detail, /TIER0_FAIL GJ14/);
  assert.equal(facts(passLines).ok, true, facts(passLines).detail);
});

// why: guards rule:security-standards catches a recall-floor shadow row that follows a symlink or a hard link, grows past 400 bytes, leaves ASCII, or carries an event reference or a rollback latch
test('the recall-floor shadow row stays a small ASCII regular file and refuses a link', async () => {
  const { emitRecallFloorShadow, RECALL_FLOOR_SHADOW, checkGate, FLOOR } = await recallTools();
  assert.equal(typeof emitRecallFloorShadow, 'function', 'recall.mjs exports emitRecallFloorShadow');
  assert.equal(RECALL_FLOOR_SHADOW, 'shadow-evt-0479-recall-floor.jsonl');
  const dir = makeTemp('recall-floor-shadow-');
  const skipped = emitRecallFloorShadow({ commonDir: dir, env: { NODE_TEST_CONTEXT: '1' }, pass: true, wordingFloor: 28, behaveFloor: 16, tier0Worse: 'none' });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.rollbackLatchPath, null);
  assert.equal(fs.existsSync(path.join(dir, 'shadow', RECALL_FLOOR_SHADOW)), false, 'a test run does not write the shadow unless it opts in');
  const file = path.join(dir, 'row.jsonl');
  const wrote = emitRecallFloorShadow({ commonDir: dir, env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_FLOOR_SHADOW: file }, canary: false, wordingFloor: 28, behaveFloor: 16, tier0Worse: 'none', pass: true, at: '2026-12-16T12:00:00.000Z' });
  assert.equal(wrote.ok, true, wrote.error);
  assert.equal(wrote.hookFault, false);
  assert.equal(wrote.rollbackLatchPath, null);
  assert.equal(wrote.evRef, 0);
  const st = fs.lstatSync(file);
  assert.equal(st.isFile(), true);
  assert.equal(st.isSymbolicLink(), false);
  assert.equal(st.nlink, 1);
  if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);
  const line = fs.readFileSync(file, 'utf8').trim();
  assert.ok(Buffer.byteLength(line, 'utf8') <= 400);
  assert.equal(/[^\x20-\x7e]/.test(line), false);
  const row = JSON.parse(line);
  assert.deepEqual(Object.keys(row).sort(), ['at', 'behaveFloor', 'canary', 'hookFault', 'pass', 'rowSha256', 'tier0Worse', 'wordingFloor']);
  assert.equal(row.evRef, undefined);
  assert.equal(row.canary, false);
  assert.equal(row.wordingFloor, 28);
  assert.equal(row.behaveFloor, 16);
  assert.equal(row.tier0Worse, 'none');
  assert.equal(row.pass, true);
  assert.equal(row.hookFault, false);
  const { rowSha256, ...body } = row;
  const canon = {};
  for (const k of Object.keys(body).sort()) canon[k] = body[k];
  const { createHash } = await import('node:crypto');
  assert.equal(rowSha256, createHash('sha256').update(JSON.stringify(canon)).digest('hex'));
  const dirty = path.join(dir, 'dirty.jsonl');
  const nonAscii = emitRecallFloorShadow({ env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_FLOOR_SHADOW: dirty }, tier0Worse: 'GQ2\u00e9', pass: true, wordingFloor: 28, behaveFloor: 16, at: '2026-12-16T12:00:00.000Z' });
  assert.equal(nonAscii.hookFault, true);
  assert.equal(fs.existsSync(dirty), false);
  const huge = emitRecallFloorShadow({ env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_FLOOR_SHADOW: dirty }, canary: 'C'.repeat(500), pass: true, wordingFloor: 28, behaveFloor: 16, tier0Worse: 'none', at: '2026-12-16T12:00:00.000Z' });
  assert.equal(huge.hookFault, true);
  assert.equal(fs.existsSync(dirty), false, 'an oversized canary is not written');
  const link = path.join(dir, 'link.jsonl');
  const target = path.join(dir, 'target.jsonl');
  fs.writeFileSync(target, '');
  let linkedPath = false;
  let junctionDir = null;
  try { fs.symlinkSync(target, link, 'file'); linkedPath = true; } catch { /* a file symlink needs privilege on Windows */ }
  if (!linkedPath) {
    junctionDir = path.join(dir, 'target-dir');
    fs.mkdirSync(junctionDir);
    fs.symlinkSync(junctionDir, link, 'junction');
  }
  const linked = emitRecallFloorShadow({ env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_FLOOR_SHADOW: link }, pass: true, wordingFloor: 28, behaveFloor: 16, tier0Worse: 'none', at: '2026-12-16T12:00:00.000Z' });
  assert.equal(linked.hookFault, true);
  if (linkedPath) assert.equal(fs.readFileSync(target, 'utf8'), '', 'a file symlink is not written through');
  else assert.deepEqual(fs.readdirSync(junctionDir), [], 'a junction directory is not written through');
  const ancReal = path.join(dir, 'anc-real');
  fs.mkdirSync(ancReal);
  const ancLink = path.join(dir, 'anc-link');
  fs.symlinkSync(ancReal, ancLink, process.platform === 'win32' ? 'junction' : 'dir');
  const anc = emitRecallFloorShadow({ env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_FLOOR_SHADOW: path.join(ancLink, 'sub', 'recall.jsonl') }, pass: true, wordingFloor: 28, behaveFloor: 16, tier0Worse: 'none', at: '2026-12-16T12:00:00.000Z' });
  assert.equal(anc.hookFault, true, anc.error);
  assert.deepEqual(fs.readdirSync(ancReal), [], 'an ancestor junction is not written through');
  const hard = path.join(dir, 'hard.jsonl');
  const twin = path.join(dir, 'hard-twin.jsonl');
  fs.writeFileSync(hard, 'keep\n');
  fs.linkSync(hard, twin);
  assert.ok(fs.lstatSync(hard).nlink > 1);
  const hardened = emitRecallFloorShadow({ env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_FLOOR_SHADOW: hard }, pass: true, wordingFloor: 28, behaveFloor: 16, tier0Worse: 'none', at: '2026-12-16T12:00:00.000Z' });
  assert.equal(hardened.hookFault, true);
  assert.equal(fs.readFileSync(hard, 'utf8'), 'keep\n');
  // Fail-open: a linked shadow does not change a passing gate verdict.
  const prev = process.env.KIT_RECALL_FLOOR_SHADOW;
  process.env.KIT_RECALL_FLOOR_SHADOW = link;
  try {
    const gate = checkGate({ changed: ['rules/core.md'], added: ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', 'gate: b22 median 28 baseline 29 brief v3 keys v13', 'model: claude-haiku-5-5', 'runs: 5'], brief: 3, keys: 13, bar: 29, floor: FLOOR, count: 29 });
    assert.equal(gate.ok, true, gate.detail);
  } finally {
    if (prev === undefined) delete process.env.KIT_RECALL_FLOOR_SHADOW;
    else process.env.KIT_RECALL_FLOOR_SHADOW = prev;
  }
});

// why: catches a recall-floor shadow that follows an ancestor junction, creates a missing directory through one, or throws at the caller
test('the recall-floor shadow refuses an ancestor junction and fails open for the caller', async () => {
  const { emitRecallFloorShadow } = await recallTools();
  assert.equal(typeof emitRecallFloorShadow, 'function', 'recall.mjs exports emitRecallFloorShadow');
  const dir = makeTemp('recall-floor-ancestor-');
  const real = path.join(dir, 'real');
  fs.mkdirSync(path.join(real, 'scratch'), { recursive: true });
  const link = path.join(dir, 'link');
  fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  const row = { pass: true, wordingFloor: 28, behaveFloor: 16, tier0Worse: 'none', at: '2026-12-16T12:00:00.000Z' };
  const env = { NODE_TEST_CONTEXT: '1' };
  const existing = emitRecallFloorShadow({ env: { ...env, KIT_RECALL_FLOOR_SHADOW: path.join(link, 'scratch', 'row.jsonl') }, ...row });
  assert.equal(existing.ok, false);
  assert.equal(existing.hookFault, true, existing.error);
  assert.deepEqual(fs.readdirSync(path.join(real, 'scratch')), [], 'an existing directory behind an ancestor junction is not written');
  const missing = emitRecallFloorShadow({ env: { ...env, KIT_RECALL_FLOOR_SHADOW: path.join(link, 'brand-new', 'row.jsonl') }, ...row });
  assert.equal(missing.ok, false);
  assert.equal(missing.hookFault, true, missing.error);
  assert.equal(fs.existsSync(path.join(real, 'brand-new')), false, 'a missing directory is not created through an ancestor junction');
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  let direct;
  assert.doesNotThrow(() => {
    direct = emitRecallFloorShadow({ env: { ...env, KIT_RECALL_FLOOR_SHADOW: path.join(blocker, 'row.jsonl') }, ...row });
  }, 'a direct caller stays fail-open when the parent is not a directory');
  assert.equal(direct.ok, false);
  assert.equal(direct.hookFault, true);
  assert.equal(direct.rollbackLatchPath, null);
  const nested = path.join(dir, 'fresh', 'row.jsonl');
  const made = emitRecallFloorShadow({ env: { ...env, KIT_RECALL_FLOOR_SHADOW: nested }, ...row });
  assert.equal(made.ok, true, made.error);
  assert.equal(fs.existsSync(nested), true, 'a plain missing directory is still created');
});

// why: guards rule:instruments-and-evals catches a floor denial that returns before the shadow row is written, and a canary left false while KIT_SHADOW_CANARY is set
test('a floor denial still writes the recall-floor shadow and the canary follows KIT_SHADOW_CANARY', async () => {
  const { checkGate, FLOOR } = await recallTools();
  const dir = makeTemp('recall-floor-deny-');
  const wordingFile = path.join(dir, 'wording.jsonl');
  const behaveFile = path.join(dir, 'behave.jsonl');
  const passFile = path.join(dir, 'pass.jsonl');
  const prevShadow = process.env.KIT_RECALL_FLOOR_SHADOW;
  const prevCanary = process.env.KIT_SHADOW_CANARY;
  const added = (median, behaveMedian) => ['scorers: 2', 'worse: none', 'tier0 worse: none', 'control: 0', `gate: b22 median ${median} baseline 29 brief v3 keys v13`, 'model: claude-haiku-5-5', 'runs: 5', `behaviour: b22 median ${behaveMedian} baseline 17 suite v3 control 0`, 'behaviour model: claude-haiku-5-5', 'behaviour runs: 5', 'behaviour worse: none', 'behaviour tier0 worse: none'];
  const gate = (median, behaveMedian) => checkGate({ changed: ['rules/core.md'], added: added(median, behaveMedian), brief: 3, keys: 13, bar: 29, floor: FLOOR, count: 29, behaviour: { suite: 3, bar: 12, count: 17 } });
  const rowOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').pop());
  process.env.KIT_SHADOW_CANARY = '1';
  try {
    process.env.KIT_RECALL_FLOOR_SHADOW = wordingFile;
    const denied = gate(27, 16);
    assert.equal(denied.ok, false, denied.detail);
    assert.match(denied.detail, /under the floor of 28/);
    const wording = rowOf(wordingFile);
    assert.equal(wording.pass, false, 'a wording floor denial still records a shadow row');
    assert.equal(wording.canary, true, 'KIT_SHADOW_CANARY=1 sets canary on a floor denial');
    assert.equal(wording.wordingFloor, 28);
    process.env.KIT_RECALL_FLOOR_SHADOW = behaveFile;
    const behaveDenied = gate(28, 11);
    assert.equal(behaveDenied.ok, false, behaveDenied.detail);
    assert.match(behaveDenied.detail, /behaviour median 11.*pass bar of 12/);
    const behave = rowOf(behaveFile);
    assert.equal(behave.pass, false, 'a behaviour bar denial still records a shadow row');
    assert.equal(behave.canary, true);
    process.env.KIT_RECALL_FLOOR_SHADOW = passFile;
    const passed = gate(28, 16);
    assert.equal(passed.ok, true, passed.detail);
    const okRow = rowOf(passFile);
    assert.equal(okRow.pass, true);
    assert.equal(okRow.canary, true, 'KIT_SHADOW_CANARY=1 sets canary on a pass');
  } finally {
    if (prevShadow === undefined) delete process.env.KIT_RECALL_FLOOR_SHADOW;
    else process.env.KIT_RECALL_FLOOR_SHADOW = prevShadow;
    if (prevCanary === undefined) delete process.env.KIT_SHADOW_CANARY;
    else process.env.KIT_SHADOW_CANARY = prevCanary;
  }
});

// why: catches a recall-floor shadow that stores a digit-free secret assignment in tier0Worse, at, or a string canary
test('the recall-floor shadow redacts a digit-free secret assignment before it writes', async () => {
  const { emitRecallFloorShadow } = await recallTools();
  assert.equal(typeof emitRecallFloorShadow, 'function', 'recall.mjs exports emitRecallFloorShadow');
  const dir = makeTemp('recall-floor-secret-');
  const file = path.join(dir, 'secret.jsonl');
  const secret = ['tok', 'en=', 'supersecret', 'value'].join('');
  const wrote = emitRecallFloorShadow({
    env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_FLOOR_SHADOW: file },
    canary: secret,
    wordingFloor: 28,
    behaveFloor: 16,
    tier0Worse: secret,
    pass: true,
    at: `2026-12-16T12:00:00.000Z ${secret}`,
  });
  assert.equal(wrote.ok, true, wrote.error);
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.includes('supersecretvalue'), false, 'the secret value is not stored');
  assert.match(raw, /\[REDACTED\]/);
  const row = JSON.parse(raw);
  assert.equal(row.tier0Worse.includes('supersecretvalue'), false);
  assert.equal(String(row.canary).includes('supersecretvalue'), false);
  assert.equal(row.at.includes('supersecretvalue'), false);
  const dottedFile = path.join(dir, 'dotted.jsonl');
  const dotted = emitRecallFloorShadow({
    env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_FLOOR_SHADOW: dottedFile },
    canary: false,
    wordingFloor: 28,
    behaveFloor: 16,
    tier0Worse: 'token=process.env.SUPERSECRETNAME',
    pass: true,
    at: '2026-12-16T12:00:00.000Z',
  });
  assert.equal(dotted.ok, true, dotted.error);
  assert.match(fs.readFileSync(dottedFile, 'utf8'), /process\.env\.SUPERSECRETNAME/, 'a dotted identifier is not a secret assignment');
});

// why: catches recall-score baseCacheTtl exceeding 24h or emitScoreSpend failing to emit a W13 row
test('U3 recall-score baseCacheTtl never exceeds 24h and emitScoreSpend writes W13 row', async () => {
  const { baseCacheTtl, baseCacheHit, DAY_MS, emitScoreSpend } = await import('../scripts/recall-score.mjs');
  assert.equal(baseCacheTtl(0), DAY_MS);
  assert.equal(baseCacheTtl(3600000), DAY_MS - 3600000);
  assert.equal(baseCacheTtl(DAY_MS + 1), 0);
  assert.equal(baseCacheTtl(-1), 0);
  const pinnedNow = 1797681600000;
  assert.equal(baseCacheHit({ entry: { baseSha: 'a'.repeat(40), seatHash: 'b'.repeat(64), whenMs: pinnedNow }, baseSha: 'a'.repeat(40), seatHash: 'b'.repeat(64), cycleMs: 1000, nowMs: pinnedNow }), true);
  assert.equal(typeof emitScoreSpend, 'function');
  const dir = makeTemp('score-spend-');
  const file = path.join(dir, 'recall-spend.jsonl');
  const res = emitScoreSpend({
    at: '2026-12-19T12:00:00.000Z',
    sessionId: 'score-s1',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    arm: 'scorer',
    inputTokens: 200,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }, { file });
  assert.equal(res.ok, true, res.error);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.source, 'recall-score');
  assert.equal(row.arm, 'scorer');
  assert.equal(row.inputTokens, 200);
  assert.equal(row.outputTokens, 100);
  assert.ok(row.usd > 0, `expected usd > 0, got ${row.usd}`);
  assert.match(row.rowSha256, /^[0-9a-f]{64}$/);
});

// why: catches evaluateRecallSoakGates omitting shadow-intake-150-recall-pool evaluation or exposing a non-null poolRollbackLatchPath
test('U1 evaluateRecallSoakGates integrates shadow-intake-150-recall-pool with rollbackLatchPath:null', async () => {
  const { evaluateRecallSoakGates } = await import('../scripts/recall-gate.mjs');
  const cleanPool = Array.from({ length: 10 }, (_, i) => ({
    runId: `p-${i}`,
    canary: false,
    races: 0,
    blockedPrompts: 0,
    phantomCalls: 0,
    leaks: 0,
    w13Coverage: 1,
    bytes: 220,
    pureAscii: true,
    rowSha256: 'a'.repeat(64),
    nlink: 1,
  }));
  const res = evaluateRecallSoakGates({
    poolRuns: cleanPool,
    poolCanaries: { C1: true, C2: true, C3: true, C4: true, C5: true },
    ownerApproved: true,
  });
  assert.equal(res.poolReady, true);
  assert.equal(res.poolConcurrency, 8);
  assert.equal(res.poolRollbackLatchPath, null);
});

// why: catches the pool soak judging every run ever recorded instead of the trailing 10 (#193 OD-2): an old dirty run must age out, and 9 clean runs behind a dirty one must not be ready
test('U10 evaluateRecallSoakGates judges only the trailing 10 pool runs', async () => {
  const { evaluateRecallSoakGates, RECALL_POOL_CLEAN_WINDOW } = await import('../scripts/recall-gate.mjs');
  assert.equal(RECALL_POOL_CLEAN_WINDOW, 10);
  const clean = (i) => ({ runId: `w-${i}`, canary: false, races: 0, blockedPrompts: 0, phantomCalls: 0, leaks: 0, w13Coverage: 1, bytes: 220, pureAscii: true, rowSha256: 'b'.repeat(64), nlink: 1 });
  const canaries = { C1: true, C2: true, C3: true, C4: true, C5: true };
  const aged = [{ ...clean(0), races: 1 }, ...Array.from({ length: 10 }, (_, i) => clean(i + 1))];
  const agedRes = evaluateRecallSoakGates({ poolRuns: aged, poolCanaries: canaries, ownerApproved: true });
  assert.equal(agedRes.poolReady, true, JSON.stringify(agedRes));
  const behind = [{ ...clean(0), races: 1 }, ...Array.from({ length: 9 }, (_, i) => clean(i + 1))];
  const behindRes = evaluateRecallSoakGates({ poolRuns: behind, poolCanaries: canaries, ownerApproved: true });
  assert.equal(behindRes.poolReady, false, 'a dirty run inside the last 10 holds the gate');
});
