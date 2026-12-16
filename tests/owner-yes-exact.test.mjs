// Tests for U14 (K377), pin ruling 8: owner-yes.cjs readers take an exact-key option (`keys`, read as given, no walk
// above the folder) and a faults option (`faults`, an array that receives each read error other than ENOENT).

import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { TAP_SID, makeTemp, ownerTaps } from './kit-helpers.mjs';

const ownerYes = createRequire(import.meta.url)(path.resolve('project/.claude/owner-yes.cjs'));
const ACT = 'sweep resume abc123';
// Folder keys are lowercase, as owner-yes.cjs compares them.
const OWN = 'c--exact-own';
const ABOVE = 'c--exact';

// why: catches an exact-key read that still walks to a folder above, or that reports no read error (K377 pin 8)
test('sessionLatest and sessionAnswers with keys read only the given folder key, and faults gets each read error but ENOENT', () => {
  const cfg = makeTemp('cfg-');
  const repo = makeTemp('repo-');
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  try {
    const opts = (o) => ({ sessionId: TAP_SID, repo, ...o });
    // Control: with no keys, the repo's own folder and each one above it are read, as before.
    const aboveRepo = path.dirname(fs.realpathSync.native(repo)).replace(/[^A-Za-z0-9]/g, '-');
    ownerTaps(cfg, repo, ACT, { folder: aboveRepo });
    const walked = ownerYes.sessionLatest(ACT, opts({}));
    assert.ok(walked && walked.yes, 'the default read no longer finds a Yes in a folder above');
    // With keys naming a folder that holds nothing, the Yes above the repo is not read.
    fs.mkdirSync(path.join(cfg, 'projects', OWN), { recursive: true });
    assert.equal(ownerYes.sessionLatest(ACT, opts({ keys: [OWN] })), null, 'a folder above the given key was read');
    assert.deepEqual(ownerYes.sessionAnswers(ACT, opts({ keys: [OWN] })), [], 'sessionAnswers read a folder above the given key');
    // The Yes under exactly the given key is read, and the other folder's is not.
    ownerTaps(cfg, repo, ACT, { folder: OWN });
    ownerTaps(cfg, repo, ACT, { folder: ABOVE });
    const own = ownerYes.sessionLatest(ACT, opts({ keys: [OWN] }));
    assert.ok(own && own.yes && own.tap.startsWith(`${TAP_SID}:`), 'the Yes under the given key was not read');
    assert.equal(ownerYes.sessionAnswers(ACT, opts({ keys: [OWN] })).length, 1, 'sessionAnswers did not read the given key alone');
    // faults: a folder where the record file should be is a read error; a record that is not there is not.
    const faults = [];
    fs.mkdirSync(path.join(cfg, 'projects', 'c--exact-bad', `${TAP_SID}.jsonl`), { recursive: true });
    fs.mkdirSync(path.join(cfg, 'projects', 'c--exact-none'), { recursive: true });
    ownerYes.sessionLatest(ACT, opts({ keys: ['c--exact-none', 'c--exact-missing'], faults }));
    assert.deepEqual(faults, [], 'a record that is not there was reported as a fault');
    ownerYes.sessionLatest(ACT, opts({ keys: ['c--exact-bad'], faults }));
    assert.ok(faults.length >= 1, 'a record that cannot be read (a folder at the record file) was not reported');
    const more = [];
    ownerYes.sessionAnswers(ACT, opts({ keys: ['c--exact-bad'], faults: more }));
    assert.ok(more.length >= 1, 'sessionAnswers did not report a record that cannot be read');
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

// why: catches owner-yes missing sessionYeses export, walking parent folders in sessionYes, or accepting unreadable timestamps
test('owner-yes exports sessionYeses, restricts sessionYes to exact repo folder with 60m latest single-act rules, and treats unreadable time as No', () => {
  assert.equal(typeof ownerYes.sessionYeses, 'function', 'owner-yes.cjs must export sessionYeses');
  const cfg = makeTemp('cfg-exact-');
  const parent = makeTemp('parent-exact-');
  const repo = path.join(parent, 'child-repo');
  fs.mkdirSync(repo, { recursive: true });
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  const slug = (p) => fs.realpathSync.native(p).replace(/[^A-Za-z0-9]/g, '-');
  const mkEntry = (id, question, answer, atMs) => {
    const ts = new Date(atMs).toISOString();
    const questions = [{ question, header: 'Confirm', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
    return [
      { type: 'assistant', isSidechain: false, timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions } }] } },
      { type: 'user', isSidechain: false, timestamp: ts, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: answer } }, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] } },
    ];
  };
  const writeLog = (folder, rows) => {
    const dir = path.join(cfg, 'projects', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${TAP_SID}.jsonl`), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  };
  try {
    const now = Date.now();
    const act = 'node .claude/kit-report.mjs release R-20261215-abcdef01';
    // Parent folder Yes must NOT satisfy exact sessionYeses or sessionYes.
    writeLog(slug(parent), mkEntry('toolu_p1', `Run \`${act}\`?`, 'Yes', now - 10000));
    assert.deepEqual(ownerYes.sessionYeses(TAP_SID, repo, { exact: true }), [], 'exact sessionYeses must not read parent folder');
    assert.equal(ownerYes.sessionYes(act, { sessionId: TAP_SID, repo, now }), null, 'sessionYes must not read parent folder');

    // Exact repo folder Yes passes when fresh, single-act, and latest.
    writeLog(slug(repo), mkEntry('toolu_r1', `Run \`${act}\`?`, 'Yes', now - 10000));
    const ok = ownerYes.sessionYes(act, { sessionId: TAP_SID, repo, now });
    assert.ok(ok && ok.tap === `${TAP_SID}:toolu_r1`, 'sessionYes accepts fresh exact-repo Yes');

    // Stale Yes (> 60m) must be refused.
    assert.equal(ownerYes.sessionYes(act, { sessionId: TAP_SID, repo, now: now + ownerYes.FRESH_MS + 60000 }), null, 'stale Yes > 60m must return null');

    // Unreadable since / now must return null / [] (unreadable time = No).
    for (const bad of [Number.NaN, null, 'bad-time', Number.POSITIVE_INFINITY]) {
      assert.equal(ownerYes.sessionYes(act, { sessionId: TAP_SID, repo, since: bad, now }), null, `unreadable since=${String(bad)} must return null`);
      assert.equal(ownerYes.sessionLatest(act, { sessionId: TAP_SID, repo, since: bad }), null, `sessionLatest unreadable since=${String(bad)} must return null`);
      assert.deepEqual(ownerYes.sessionAnswers(act, { sessionId: TAP_SID, repo, since: bad }), [], `sessionAnswers unreadable since=${String(bad)} must return []`);
    }
    assert.equal(ownerYes.sessionYes(act, { sessionId: TAP_SID, repo, now: Number.NaN }), null, 'unreadable now must return null');

    // Later No revokes earlier Yes.
    writeLog(slug(repo), [
      ...mkEntry('toolu_r1', `Run \`${act}\`?`, 'Yes', now - 20000),
      ...mkEntry('toolu_r2', `Run \`${act}\`?`, 'No', now - 5000),
    ]);
    assert.equal(ownerYes.sessionYes(act, { sessionId: TAP_SID, repo, now }), null, 'later No must revoke earlier Yes');

    // Multi-act question must be refused.
    writeLog(slug(repo), mkEntry('toolu_r3', `Run \`${act}\` and \`node .claude/kit-report.mjs release R-20261215-00000000\`?`, 'Yes', now - 5000));
    assert.equal(ownerYes.sessionYes(act, { sessionId: TAP_SID, repo, now }), null, 'multi-act pop-up must return null');
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
  }
});
