// T7 slice 1 (build 12, the owner's lock 2026-11-16): the loop driver. 17 of the kit's 26 stop rules rested on the
// model remembering them, and six numeric limits had no counter (the v2.0 teardown). The driver owns the build loop's
// state in the git folder, says the one next step, refuses a step out of order, counts the stops that have a number,
// and stops with a triage card that only the owner's Yes clears.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SID = '0aaaaaaa-1bbb-2ccc-3ddd-4eeeeeeeeeee';
const OTHER = '0bbbbbbb-1bbb-2ccc-3ddd-4eeeeeeeeeee';

// A git repo with the kit's loop script, its owner-yes reader and the shipped bounds file, a Claude folder, and the
// session the kit's prompt hook records.
function repo({ session = SID } = {}) {
	const dir = kitTemp.makeTemp('loop-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, '.claude'));
	for (const f of ['loop.mjs', 'owner-yes.cjs', 'bounds.json', 'safe-spawn.cjs']) if (f !== 'safe-spawn.cjs' || fs.existsSync(path.resolve('project/.claude', f))) fs.copyFileSync(path.resolve('project/.claude', f), path.join(dir, '.claude', f)); // build 23: git runs through the helper; missing only on a base from before it
	if (session) fs.writeFileSync(path.join(dir, '.git', 'kit-loop-session'), session);
	const cfg = kitTemp.makeTemp('loop-cfg-');
	return { dir, cfg };
}
// The environment's session id is the caller's to set, so the driver never reads it: OTHER here proves that.
const loop = ({ dir, cfg }, args, { cwd = dir } = {}) => spawnSync(process.execPath, [path.join(dir, '.claude', 'loop.mjs'), ...args], { cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_SESSION_ID: OTHER } });
const log = ({ dir }) => fs.readFileSync(path.join(dir, '.git', 'kit-loop.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const code = (out, act) => (out.match(new RegExp(`\`loop ${act} ([0-9a-f]{6})\``)) || [])[1];

// A session's transcript, as Claude Code writes it: an answered pop-up, or the owner's own message.
function transcript({ dir, cfg }, lines, sid = SID) {
	const where = path.join(cfg, 'projects', fs.realpathSync.native(dir).replace(/[^A-Za-z0-9]/g, '-'));
	fs.mkdirSync(where, { recursive: true });
	fs.appendFileSync(path.join(where, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
// Each answer a millisecond or more after the last, as a person's taps are: two in one millisecond read as one moment.
let lastTap = 0;
// A tap's stamp sits a second ahead of the clock; a new step opened before then would see it as an answer after it.
const settle = () => { while (Date.now() <= lastTap); };
function ownerTaps(r, act, { answer = 'Yes', sid = SID } = {}) {
	lastTap = Math.max(Date.now() + 1000, lastTap + 1);
	const at = new Date(lastTap).toISOString();
	const id = `toolu_${crypto.randomBytes(6).toString('hex')}`;
	const question = `May I go on? \`${act}\``;
	const questions = [{ question, header: 'Owner yes', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
	transcript(r, [
		{ type: 'assistant', isSidechain: false, timestamp: at, message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions } }] } },
		{ type: 'user', isSidechain: false, timestamp: at, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: answer } }, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] } },
	], sid);
}
// Stamped now, a few milliseconds after the driver's last line, as a real message comes after it.
const ownerSays = (r, text) => { const t = Date.now(); while (Date.now() - t < 5); transcript(r, [{ type: 'user', isSidechain: false, timestamp: new Date().toISOString(), message: { role: 'user', content: text } }]); };
// The plan step's self-approval line (T7 slice 2): the session records it before it asks the owner.
const shadow = (r, would = 'yes') => loop(r, ['shadow', '--would', would, '--why', 'grounded in the item and the charter']);
const resume = (r) => { ownerTaps(r, `loop resume ${code(loop(r, ['next']).stdout, 'resume')}`); return loop(r, ['resume']); };

// why: guards rule:loop-driver
test('the loop says one next step and refuses a step out of order, or with no evidence', () => {
	const r = repo();
	const start = loop(r, ['start', 'K1']);
	assert.equal(start.status, 0, start.stdout + start.stderr);
	assert.match(start.stdout, /^NEXT proof: alone/m);
	const early = loop(r, ['done', 'build', '--evidence', 'built']);
	assert.equal(early.status, 1);
	assert.match(early.stdout, /LOOP STOP/);
	assert.equal(loop(r, ['done', 'proof']).status, 2, 'a step with no evidence');
	assert.equal(loop(r, ['done', 'proof', '--evidence', 'tests/a.test.mjs red on main']).status, 0);
	const next = loop(r, ['next']);
	assert.match(next.stdout, /^NEXT design: the owner's;.*shadow --would/m);
	assert.equal(code(next.stdout, 'design'), undefined, 'no act to quote before the verdict');
	shadow(r);
	assert.ok(code(loop(r, ['next']).stdout, 'design'), 'the act, once the verdict is recorded');
	assert.equal(loop(r, ['start', 'K2']).status, 1, 'a second run while one is open');
	// Run from another folder, the script keeps to its own project's log and bounds (the build 12 sweep).
	const elsewhere = repo();
	assert.match(loop(r, ['next'], { cwd: elsewhere.dir }).stdout, /^NEXT design/m);
	assert.equal(fs.existsSync(path.join(elsewhere.dir, '.git', 'kit-loop.jsonl')), false);
});

// why: guards rule:loop-driver (no build before the owner locks the design)
test('an owner step is done only on the owner\'s Yes to its loop act in the recorded session; an act the guard holds needs evidence', () => {
	const r = repo();
	loop(r, ['start', 'K1']);
	loop(r, ['done', 'proof', '--evidence', 'red test']);
	assert.equal(shadow(r).status, 0);
	const act = `loop design ${code(loop(r, ['next']).stdout, 'design')}`;
	assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1']).status, 1, 'no Yes');
	ownerTaps(r, act, { answer: 'No' });
	assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1']).status, 1, 'a No is no lock');
	ownerTaps(r, act, { sid: OTHER });
	assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1']).status, 1, 'a Yes in the session the environment names');
	// The build 13 sweep: a question quoting this act beside another is no Yes to it.
	ownerTaps(r, `${act}\` and \`git push origin main`);
	assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1']).status, 1, 'a Yes to two acts at once');
	ownerTaps(r, 'git status');
	assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1', '--act', 'git status']).status, 1, 'a Yes to another act');
	ownerTaps(r, act);
	assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1']).status, 0);
	for (const s of ['build', 'sweep', 'pr', 'ci']) assert.equal(loop(r, ['done', s, '--evidence', 'x']).status, 0, s);
	// Merge: the guard holds the act itself for the owner's yes, so the step needs only its evidence, and no second tap.
	assert.match(loop(r, ['next']).stdout, /^NEXT merge: the guard's/m);
	assert.equal(loop(r, ['done', 'merge', '--evidence', 'PR 1 merged as abc123']).status, 0);
	const none = repo({ session: null });
	loop(none, ['start', 'K1']);
	loop(none, ['done', 'proof', '--evidence', 'x']);
	assert.equal(loop(none, ['done', 'design', '--evidence', 'x']).status, 1, 'an owner step with no session recorded');
});

// why: guards rule:loop-driver (a limit needs an instrument)
// planted: {"file":"project/.claude/bounds.json","was":"\"visual\": 3, \"ciFix\": 2, \"debugTries\": 2, \"bakeoff\": 1 }","to":"\"visual\": 3, \"debugTries\": 2, \"bakeoff\": 1 }"}
test('the counted stops halt at the bounds file\'s limits, per unit, and a halt holds every step until the owner resumes', () => {
	const r = repo();
	loop(r, ['start', 'K1']);
	assert.equal(loop(r, ['count', 'fix-round', '--unit', 'U1']).status, 0);
	assert.equal(loop(r, ['count', 'fix-round', '--unit', 'U2']).status, 0, 'another unit has its own count');
	const second = loop(r, ['count', 'fix-round', '--unit', 'u1 ']);
	assert.equal(second.status, 3, 'a unit renamed by case or a space started again');
	assert.match(second.stdout, /LOOP STOP[\s\S]*Data:[\s\S]*Options:/);
	assert.equal(log(r).at(-1).kind, 'halt');
	assert.equal(loop(r, ['done', 'proof', '--evidence', 'x']).status, 1, 'a step while halted');
	assert.equal(loop(r, ['resume']).status, 1, 'a resume with no Yes');
	assert.equal(resume(r).status, 0);
	assert.equal(loop(r, ['done', 'proof', '--evidence', 'x']).status, 0);
	assert.equal(loop(r, ['count', 'canary-miss', '--unit', 'U3']).status, 0);
	assert.equal(loop(r, ['count', 'canary-miss', '--unit', 'U3']).status, 3, 'two canary misses on a unit');
	assert.equal(resume(r).status, 0);
	// The visual check is the owner looking: it resets the count only on their Yes.
	loop(r, ['count', 'visual']);
	loop(r, ['count', 'visual']);
	assert.equal(loop(r, ['count', 'visual-check']).status, 1, 'the session checked its own visuals');
	ownerTaps(r, `loop visual-check ${code(loop(r, ['show']).stdout, 'visual-check')}`);
	assert.equal(loop(r, ['count', 'visual-check']).status, 0);
	loop(r, ['count', 'visual']);
	assert.equal(loop(r, ['count', 'visual']).status, 0, 'the check reset the visual count');
	assert.equal(loop(r, ['count', 'visual']).status, 3, 'three visual increments since the check');
	assert.equal(resume(r).status, 0);
	// K210: the shipped bounds cap CI-fix rounds at the owner's 5 (H7, 2026-11-21: past 5, something is not aligned), so
	// the fifth round in a red streak halts the run. The build 23a sweep (T2): the cap was read back from the file under
	// test, so any value passed; it is pinned.
	const limits = JSON.parse(fs.readFileSync(path.resolve('project/.claude/bounds.json'), 'utf8')).limits;
	assert.equal(limits.fixRound, 2, 'unified fixRound cap');
	assert.equal(limits.ciFix, 2, 'unified ciFix cap');
	assert.equal(limits.debugTries, 2, 'unified debugTries cap');
	assert.equal(limits.bakeoff, 1, 'unified bakeoff cap');
	assert.equal(loop(r, ['count', 'ci-fix']).status, 0, 'ci-fix round 1');
	assert.equal(loop(r, ['count', 'ci-fix']).status, 3, 'the second round halts');
	assert.equal(resume(r).status, 0);
	assert.equal(loop(r, ['count', 'nap']).status, 2, 'an unknown counter');
});

// why: guards rule:loop-driver
test('a changed bounds file, a hand edit of the log or the kill switch stops the run, and an older bounds file asks first', () => {
	const r = repo();
	loop(r, ['start', 'K1']);
	const file = path.join(r.dir, '.claude', 'bounds.json');
	const shipped = fs.readFileSync(file, 'utf8');
	fs.writeFileSync(file, shipped.replace('"fixRound": 2', '"fixRound": 9'));
	assert.match(loop(r, ['next']).stdout, /LOOP STOP/);
	assert.equal(log(r).at(-1).kind, 'halt');
	// A run started on a bounds file other than the last run's waits for the owner's Yes to it (a restore or a stash).
	const r2 = repo();
	loop(r2, ['start', 'K1']);
	loop(r2, ['halt', 'ends here']);
	assert.equal(resume(r2).status, 0);
	for (const s of ['proof', 'design', 'build', 'sweep', 'pr', 'ci', 'merge', 'tag', 'release', 'install', 'verify', 'closeout']) {
		if (s === 'design') shadow(r2);
		if (s === 'design') ownerTaps(r2, `loop design ${code(loop(r2, ['next']).stdout, 'design')}`);
		assert.equal(loop(r2, ['done', s, '--evidence', 'x']).status, 0, s);
	}
	fs.writeFileSync(path.join(r2.dir, '.claude', 'bounds.json'), shipped.replace('"who": "owner"', '"who": "alone"'));
	const refused = loop(r2, ['start', 'K2']);
	assert.equal(refused.status, 1, 'a changed bounds file started a run');
	ownerTaps(r2, `loop bounds ${code(refused.stdout, 'bounds')}`);
	assert.equal(loop(r2, ['start', 'K2']).status, 0);
	// A hand edit of the newest line, which has no line after it to show the break.
	const r3 = repo();
	loop(r3, ['start', 'K1']);
	loop(r3, ['done', 'proof', '--evidence', 'x']);
	const f = path.join(r3.dir, '.git', 'kit-loop.jsonl');
	fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"x"', '"y"'));
	assert.equal(loop(r3, ['done', 'design', '--evidence', 'x']).status, 1);
	assert.match(loop(r3, ['next']).stdout, /LOOP STOP/);
	const r4 = repo();
	loop(r4, ['start', 'K1']);
	fs.writeFileSync(path.join(r4.cfg, 'autonomy-off'), '');
	assert.match(loop(r4, ['next']).stdout, /^NEXT proof: the owner's/m);
	assert.equal(loop(r4, ['done', 'proof', '--evidence', 'x']).status, 1, 'an alone step with the kill switch on');
	// A guard's step too: with the switch on, its evidence alone is not enough (the build 12 sweep).
	fs.rmSync(path.join(r4.cfg, 'autonomy-off'));
	for (const s of ['proof', 'design', 'build', 'sweep', 'pr', 'ci']) {
		if (s === 'design') shadow(r4);
		if (s === 'design') ownerTaps(r4, `loop design ${code(loop(r4, ['next']).stdout, 'design')}`);
		assert.equal(loop(r4, ['done', s, '--evidence', 'x']).status, 0, s);
	}
	fs.writeFileSync(path.join(r4.cfg, 'autonomy-off'), '');
	assert.equal(loop(r4, ['done', 'merge', '--evidence', 'x']).status, 1, 'a guard step with the kill switch on');
	const r5 = repo();
	fs.rmSync(path.join(r5.dir, '.claude', 'bounds.json'));
	assert.equal(loop(r5, ['start', 'K1']).status, 1, 'no bounds file');
});

// T7 slice 2 (build 13; the stop-point map's S3, the owner's streak of 10, 2026-11-16): each plan says whether it would
// approve itself, and the record of whether the owner agreed comes from the owner's own answers, never the session's
// word. Self-approval stays off; the streak only shows how close the owner's bar is.
// why: guards the owner's S3 shadow mode: no plan skips the owner, and a disagreement cannot be hidden
// K210 (build 23a): a plain Yes no longer agrees; a plan agrees when the owner refused it over a risk its verdict named.
test('the plan step needs its self-approval line first, and the streak counts only plans refused over a risk the verdict named', () => {
	const r = repo();
	const finish = (run) => {
		for (const s of ['build', 'sweep', 'pr', 'ci', 'merge', 'tag', 'release', 'install', 'verify', 'closeout']) assert.equal(loop(run, ['done', s, '--evidence', 'x']).status, 0, s);
	};
	const plan = (item, would, answers, risk) => {
		settle();
		assert.equal(loop(r, ['start', item]).status, 0);
		assert.equal(loop(r, ['shadow', '--would', would, '--why', 'x']).status, 1, 'a shadow line before the plan step opened');
		loop(r, ['done', 'proof', '--evidence', 'x']);
		const bare = loop(r, ['done', 'design', '--evidence', 'plan v1']);
		assert.equal(bare.status, 1, 'a plan with no self-approval line');
		assert.match(bare.stdout, /shadow --would yes\|no --why/);
		assert.equal(loop(r, ['shadow', '--would', 'maybe', '--why', 'x']).status, 2);
		assert.equal(loop(r, ['shadow', '--would', would]).status, 2, 'no why');
		assert.equal((risk ? loop(r, ['shadow', '--would', would, '--why', 'x', '--risk', risk]) : shadow(r, would)).status, 0);
		assert.equal(shadow(r, would === 'yes' ? 'no' : 'yes').status, 1, 'a second verdict on the same plan');
		const act = `loop design ${code(loop(r, ['next']).stdout, 'design')}`;
		for (const a of answers) ownerTaps(r, act, { answer: a });
		assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1']).status, 0);
		finish(r);
		return loop(r, ['show']).stdout;
	};
	assert.match(plan('K1', 'yes', ['Yes']), /shadow: 0 of 10 agreeing plans in a row/, 'a plain Yes scores nothing');
	assert.match(plan('K2', 'no', ['No: the import path skips the lock file', 'Yes'], 'import path skips lock file'), /shadow: 1 of 10/);
	assert.match(plan('K3', 'no', ['Yes']), /shadow: 1 of 10/, 'a "would not" plan the owner passed moves nothing');
	assert.match(plan('K4', 'yes', ['No', 'Yes']), /shadow: 0 of 10/, 'a plan the owner first answered No to resets the streak');
	assert.deepEqual(log(r).filter((e) => e.kind === 'done' && e.step === 'design').map((e) => e.shadow.outcome), ['plain-yes', 'agree', 'cautious', 'disagree']);
	assert.match(loop(r, ['show']).stdout, /self-approval stays off/);
	// The build 13 sweep: the owner's latest answer decides the lock, and a No anywhere is a disagreement; an answer
	// out of sight (another session, a word typed after the verdict) leaves the plan unscored, never agreed.
	const open = (item) => { settle(); loop(r, ['start', item]); loop(r, ['done', 'proof', '--evidence', 'x']); };
	const act = () => `loop design ${code(loop(r, ['next']).stdout, 'design')}`;
	const outcome = () => log(r).filter((e) => e.kind === 'done' && e.step === 'design').at(-1).shadow.outcome;
	open('K5');
	shadow(r);
	ownerTaps(r, act());
	ownerTaps(r, act(), { answer: 'No' });
	assert.equal(loop(r, ['done', 'design', '--evidence', 'x']).status, 1, 'a Yes, then a No');
	ownerTaps(r, act());
	assert.equal(loop(r, ['done', 'design', '--evidence', 'x']).status, 0);
	assert.equal(outcome(), 'disagree');
	finish(r);
	open('K6');
	ownerTaps(r, 'is the plan for K6 fine');
	shadow(r);
	ownerTaps(r, act());
	loop(r, ['done', 'design', '--evidence', 'x']);
	assert.equal(outcome(), 'unscored', 'an answer before the verdict');
	finish(r);
	open('K7');
	shadow(r);
	ownerSays(r, 'looks fine to me');
	ownerTaps(r, act());
	loop(r, ['done', 'design', '--evidence', 'x']);
	assert.equal(outcome(), 'unscored', 'an owner message after the verdict');
	finish(r);
	open('K8');
	shadow(r);
	fs.writeFileSync(path.join(r.dir, '.git', 'kit-loop-session'), OTHER);
	ownerTaps(r, act(), { sid: OTHER });
	loop(r, ['done', 'design', '--evidence', 'x']);
	assert.equal(outcome(), 'unscored', 'a verdict from another session');
	assert.match(loop(r, ['show']).stdout, /shadow: 0 of 10/);
	fs.writeFileSync(path.join(r.dir, '.git', 'kit-loop-session'), SID);
	// The owner's bounds file sets the step and the streak; at the streak the record says the owner may decide.
	const short = repo();
	const file = path.join(short.dir, '.claude', 'bounds.json');
	const b = JSON.parse(fs.readFileSync(file, 'utf8'));
	b.shadow = { step: 'design', streak: 1 };
	fs.writeFileSync(file, JSON.stringify(b));
	loop(short, ['start', 'K1']);
	loop(short, ['done', 'proof', '--evidence', 'x']);
	// The plan's act is made from its verdict (the build 13 review): an answer to the act the step had before a verdict,
	// the 1.38.0 spelling, locks nothing, so a session cannot ask first and write a verdict to fit the answer.
	const run = log(short).find((e) => e.kind === 'start').run;
	ownerTaps(short, `loop design ${crypto.createHash('sha256').update(`${run}:design`).digest('hex').slice(0, 6)}`);
	shadow(short);
	assert.equal(loop(short, ['done', 'design', '--evidence', 'x']).status, 1, 'a Yes to the act from before the verdict');
	ownerTaps(short, `loop design ${code(loop(short, ['next']).stdout, 'design')}`);
	assert.equal(loop(short, ['done', 'design', '--evidence', 'x']).status, 0);
	// The owner answered before the verdict was written, so it could fit their answer: kept, and it scores nothing.
	assert.equal(log(short).filter((e) => e.kind === 'done' && e.step === 'design').at(-1).shadow.outcome, 'unscored');
	finish(short);
	settle();
	loop(short, ['start', 'K2']);
	loop(short, ['done', 'proof', '--evidence', 'x']);
	loop(short, ['shadow', '--would', 'no', '--why', 'x', '--risk', 'cache goes stale']);
	ownerTaps(short, `loop design ${code(loop(short, ['next']).stdout, 'design')}`, { answer: 'No: the cache goes stale' });
	ownerTaps(short, `loop design ${code(loop(short, ['next']).stdout, 'design')}`);
	loop(short, ['done', 'design', '--evidence', 'x']);
	assert.match(loop(short, ['show']).stdout, /shadow: 1 of 1 .*reached/);
	b.shadow = { step: 'design', streak: 0 };
	fs.writeFileSync(file, JSON.stringify(b));
	assert.match(loop(repo(), ['start', 'K1']).stdout, /run started|NEXT/, 'the shipped bounds start');
	const bad = repo();
	fs.writeFileSync(path.join(bad.dir, '.claude', 'bounds.json'), JSON.stringify(b));
	assert.match(loop(bad, ['start', 'K1']).stdout, /shadow/, 'a streak under 1 is refused');
});

// T7 slice 2 (build 13; the stop-point map's S13): opening the next thread on its own needs a handoff that passes the
// closeout audit, a daily cap and the kill switch off. The check is the instrument; chaining stays off until the
// owner writes a cap into the bounds file, and opening the thread stays the coordinator's.
// why: guards the owner's S13 stop: no runaway threads, and no thread opened on a handoff the next one cannot use
test('the chain check says GO only for a clean handoff, a closed run, the kill switch off and today\'s cap not reached', () => {
	const r = repo();
	fs.mkdirSync(path.join(r.cfg, 'skills', 'closeout'), { recursive: true });
	fs.copyFileSync(path.resolve('user/skills/closeout/audit.mjs'), path.join(r.cfg, 'skills', 'closeout', 'audit.mjs'));
	const handoff = path.join(r.dir, 'handoff.md');
	fs.writeFileSync(handoff, '# Notes - Continuation Handoff\n\n## REQUIRED FIRST ACTIONS\nRun the Post-Compact Orientation Protocol.\n\n## Working Mode: Plan\n\n## State Snapshot\n- Git: main at a1b2c3d, pushed\n\n## Newly-Established Working Standards\nnone\n\n## Critical In-Flight Context\n- none\n\n## Reading Order\n1. _Start Here.md\n\n## Next Step\n- What: K7, the export fix\n\n## Anti-Hallucination Discipline\n- verified\n');
	const bounds = path.join(r.dir, '.claude', 'bounds.json');
	const cap = (n) => { const b = JSON.parse(fs.readFileSync(bounds, 'utf8')); if (n == null) delete b.limits.threadsPerDay; else b.limits.threadsPerDay = n; fs.writeFileSync(bounds, JSON.stringify(b)); };
	const chain = (...more) => loop(r, ['chain', handoff, ...more]);
	assert.equal(loop(r, ['chain']).status, 2, 'no handoff named');
	const off = chain();
	assert.equal(off.status, 1);
	assert.match(off.stdout, /^STOP/m);
	assert.match(off.stdout, /threadsPerDay/, 'with no cap, chaining is off');
	cap(2);
	const go = chain();
	assert.equal(go.status, 0, go.stdout);
	assert.match(go.stdout, /^GO: .*K7, the export fix/m);
	assert.equal(fs.existsSync(path.join(r.dir, '.git', 'kit-loop.jsonl')), false, 'a check alone writes nothing');
	// The handoff the next thread starts from must pass the audit.
	fs.writeFileSync(`${handoff}.bad`, fs.readFileSync(handoff, 'utf8').replace('- What: K7, the export fix\n', ''));
	const bad = loop(r, ['chain', `${handoff}.bad`]);
	assert.equal(bad.status, 1);
	assert.match(bad.stdout, /closeout audit[\s\S]*Next Step: say what comes next/);
	// An open or halted run, and the kill switch, each stop it.
	loop(r, ['start', 'K6']);
	assert.match(chain().stdout, /run K6 is still open/);
	loop(r, ['halt', 'stuck']);
	assert.match(chain().stdout, /halted/);
	const r2 = repo();
	fs.mkdirSync(path.join(r2.cfg, 'skills', 'closeout'), { recursive: true });
	fs.copyFileSync(path.resolve('user/skills/closeout/audit.mjs'), path.join(r2.cfg, 'skills', 'closeout', 'audit.mjs'));
	fs.copyFileSync(bounds, path.join(r2.dir, '.claude', 'bounds.json'));
	const chain2 = (...more) => loop(r2, ['chain', handoff, ...more]);
	assert.equal(chain2().status, 0);
	fs.writeFileSync(path.join(r2.cfg, 'autonomy-off'), '');
	assert.match(chain2().stdout, /kill switch/);
	fs.rmSync(path.join(r2.cfg, 'autonomy-off'));
	// The cap counts the threads opened in the last 24 hours, each recorded by --open.
	assert.equal(chain2('--open').status, 0);
	assert.equal(chain2('--open').status, 0);
	const full = chain2('--open');
	assert.equal(full.status, 1);
	assert.match(full.stdout, /2 of 2 threads opened in the last 24 hours/);
	assert.equal(log(r2).filter((e) => e.kind === 'chain').length, 2, 'a refused open is not recorded');
	// A raised cap is a changed bounds file: it applies only on the owner's Yes to it, as a run's start asks (the build
	// 13 review).
	const b2 = path.join(r2.dir, '.claude', 'bounds.json');
	fs.writeFileSync(b2, JSON.stringify({ ...JSON.parse(fs.readFileSync(b2, 'utf8')), limits: { ...JSON.parse(fs.readFileSync(b2, 'utf8')).limits, threadsPerDay: 3 } }));
	const raised = chain2('--open');
	assert.equal(raised.status, 1);
	ownerTaps(r2, `loop bounds ${code(raised.stdout, 'bounds')}`);
	assert.equal(chain2('--open').status, 0, 'the raised cap, on the owner\'s Yes');
	// The count lives in the log, so a hand edit stops the check with no run open, until the owner accepts the log.
	const f2 = path.join(r2.dir, '.git', 'kit-loop.jsonl');
	fs.writeFileSync(f2, fs.readFileSync(f2, 'utf8').replace('K7, the export fix', 'K7'));
	const broken = chain2();
	assert.match(broken.stdout, /changed by hand/);
	assert.equal(loop(r2, ['resume']).status, 1, 'accepted with no Yes');
	ownerTaps(r2, `loop resume ${code(broken.stdout, 'resume')}`);
	assert.equal(loop(r2, ['resume']).status, 0);
	assert.doesNotMatch(chain2().stdout, /changed by hand/);
	assert.match(chain2().stdout, /3 of 3 threads/);
	// The build 13 sweep, each a way to GO that should have waited.
	// (1) A Yes to resume an unrelated halt does not accept a hand edit: only the owner's Yes to the log itself does.
	settle();
	loop(r2, ['start', 'K8']);
	fs.writeFileSync(f2, fs.readFileSync(f2, 'utf8').replace(/"time":"[^"]+"/, '"time":"2000-01-01T00:00:00.000Z"'));
	loop(r2, ['halt', 'waiting on CI']);
	ownerTaps(r2, `loop resume ${code(loop(r2, ['next']).stdout, 'resume')}`);
	assert.equal(loop(r2, ['resume']).status, 0);
	for (const s of ['proof', 'design', 'build', 'sweep', 'pr', 'ci', 'merge', 'tag', 'release', 'install', 'verify', 'closeout']) {
		if (s === 'design') { shadow(r2); ownerTaps(r2, `loop design ${code(loop(r2, ['next']).stdout, 'design')}`); }
		loop(r2, ['done', s, '--evidence', 'x']);
	}
	assert.match(chain2('--open').stdout, /changed by hand/, 'a resume accepted the edit');
	// (2) A chain entry whose time does not read counts as today, never as a free place under the cap.
	assert.match(chain2().stdout, /changed by hand/);
	// (3) An emptied log beside its head file is a hand edit, not a fresh start.
	const r3 = repo();
	fs.copyFileSync(bounds, path.join(r3.dir, '.claude', 'bounds.json'));
	fs.mkdirSync(path.join(r3.cfg, 'skills', 'closeout'), { recursive: true });
	fs.copyFileSync(path.resolve('user/skills/closeout/audit.mjs'), path.join(r3.cfg, 'skills', 'closeout', 'audit.mjs'));
	const chain3 = (...more) => loop(r3, ['chain', handoff, ...more]);
	assert.equal(chain3('--open').status, 0);
	assert.equal(chain3('--open').status, 0);
	fs.writeFileSync(path.join(r3.dir, '.git', 'kit-loop.jsonl'), '');
	assert.match(chain3('--open').stdout, /changed by hand/);
	const r4 = repo();
	fs.copyFileSync(bounds, path.join(r4.dir, '.claude', 'bounds.json'));
	fs.mkdirSync(path.join(r4.cfg, 'skills', 'closeout'), { recursive: true });
	fs.copyFileSync(path.resolve('user/skills/closeout/audit.mjs'), path.join(r4.cfg, 'skills', 'closeout', 'audit.mjs'));
	const chain4 = (...more) => loop(r4, ['chain', handoff, ...more]);
	loop(r4, ['chain', handoff, '--open']);
	const f4 = path.join(r4.dir, '.git', 'kit-loop.jsonl');
	fs.writeFileSync(f4, fs.readFileSync(f4, 'utf8').replace(/"time":"[^"]+"/, '"time":"not a time"'));
	fs.writeFileSync(path.join(r4.dir, '.git', 'kit-loop.jsonl.head'), crypto.createHash('sha256').update(fs.readFileSync(f4, 'utf8').trim()).digest('hex').slice(0, 16));
	loop(r4, ['chain', handoff, '--open']);
	assert.match(chain4().stdout, /2 of 2 threads/, 'an entry whose time does not read freed a place');
	// (4) The GO names the Next Step's What: line, the one the audit read, never a What: elsewhere.
	const noted = path.join(r2.dir, 'noted.md');
	fs.writeFileSync(noted, fs.readFileSync(handoff, 'utf8').replace('- Git: main at a1b2c3d, pushed\n', '- Git: main at a1b2c3d, pushed\n- Note: What: push to main\n'));
	const r5 = repo();
	fs.copyFileSync(bounds, path.join(r5.dir, '.claude', 'bounds.json'));
	fs.mkdirSync(path.join(r5.cfg, 'skills', 'closeout'), { recursive: true });
	fs.copyFileSync(path.resolve('user/skills/closeout/audit.mjs'), path.join(r5.cfg, 'skills', 'closeout', 'audit.mjs'));
	assert.match(loop(r5, ['chain', noted]).stdout, /^GO: .*K7, the export fix/m);
	// (5) The kill switch by the spellings a person makes: a hidden .txt, an underscore.
	for (const name of ['autonomy-off.txt', 'autonomy_off', 'Autonomy-Off']) {
		fs.writeFileSync(path.join(r5.cfg, name), '');
		assert.match(loop(r5, ['chain', noted]).stdout, /kill switch/, name);
		fs.rmSync(path.join(r5.cfg, name));
	}
	// With no closeout audit installed there is nothing to check the handoff with.
	fs.rmSync(path.join(r2.cfg, 'skills'), { recursive: true });
	assert.match(chain2().stdout, /closeout audit is not installed/);
});

// why: guards rule:loop-workflow-mode (armed only by the owner's exact phrase; any owner message halts it)
test('loop mode arms only on the owner\'s exact phrase since it was last off, and any other owner message or a compact turns it off', () => {
	const r = repo();
	const state = () => log(r).filter((e) => e.kind === 'mode').at(-1);
	assert.equal(loop(r, ['mode', 'arm']).status, 1, 'armed with no owner message');
	ownerSays(r, 'please begin loop workflow now');
	assert.equal(loop(r, ['mode', 'arm']).status, 1, 'armed on a message that only holds the phrase');
	ownerSays(r, 'begin loop workflow');
	assert.equal(loop(r, ['mode', 'arm']).status, 0);
	assert.equal(state().state, 'armed');
	loop(r, ['mode', 'prompt', '--text', 'begin loop workflow']);
	assert.equal(state().state, 'armed', 'the phrase itself keeps it armed');
	loop(r, ['mode', 'prompt', '--text', 'how is it going?']);
	assert.equal(state().state, 'off');
	ownerSays(r, 'begin loop workflow');
	loop(r, ['mode', 'arm']);
	loop(r, ['mode', 'off', '--why', 'compact']);
	assert.equal(state().why, 'compact');
	assert.equal(loop(r, ['mode', 'arm']).status, 1, 'armed again after a compact on the old phrase');
	assert.match(loop(r, ['show']).stdout, /loop mode: off/);
});

// The hooks are what call it: the prompt hook on each owner message, and the session start and compact hooks. The
// prompt and session start hooks also record the session, the only one whose answers the driver reads.
// why: guards rule:loop-workflow-mode
test('the kit hook records the session, halts an armed loop on an owner message and turns it off at a compact', () => {
	const r = repo({ session: null });
	fs.copyFileSync(path.resolve('project/.claude/kit-hook.cjs'), path.join(r.dir, '.claude', 'kit-hook.cjs'));
	// An installed kit, as the hook finds it (a missing kit is a full stop before anything else runs).
	fs.writeFileSync(path.join(r.cfg, 'kit-install.json'), JSON.stringify({ kitDir: path.resolve('.') }));
	const hook = (mode, input) => spawnSync(process.execPath, [path.join(r.dir, '.claude', 'kit-hook.cjs'), mode], { cwd: r.dir, input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: r.dir, KIT_CLAUDE_HOME: r.cfg, CLAUDE_CONFIG_DIR: r.cfg } });
	const state = () => log(r).filter((e) => e.kind === 'mode').at(-1);
	ownerSays(r, 'begin loop workflow');
	hook('prompt', { prompt: 'begin loop workflow', session_id: SID });
	assert.equal(fs.readFileSync(path.join(r.dir, '.git', 'kit-loop-session'), 'utf8'), SID);
	assert.equal(loop(r, ['mode', 'arm']).status, 0);
	hook('prompt', { prompt: 'stop for a second', session_id: SID });
	assert.equal(state().state, 'off');
	ownerSays(r, 'begin loop workflow');
	loop(r, ['mode', 'arm']);
	hook('pre-compact', { session_id: SID });
	assert.equal(state().why, 'compact');
	ownerSays(r, 'begin loop workflow');
	loop(r, ['mode', 'arm']);
	hook('session-start', { source: 'resume', session_id: SID });
	assert.equal(state().why, 'session start');
	// With the kit missing, the hook still turns an armed loop off before its full stop (the build 12 sweep).
	ownerSays(r, 'begin loop workflow');
	loop(r, ['mode', 'arm']);
	fs.writeFileSync(path.join(r.cfg, 'kit-install.json'), 'not json');
	const stop = hook('prompt', { prompt: 'what now', session_id: SID });
	assert.equal(state().state, 'off', 'a missing kit left the loop armed');
	assert.equal(JSON.parse(stop.stdout).decision, 'block', 'a broken stamp did not reach the full stop');
});

// K210 (build 23a, the self-grading review B): agreement used to mean the plan's verdict matched the owner's Yes, so a
// verdict that always says yes reached the bar without judging anything. A plan now counts only when the owner refused
// or changed it and the verdict had named that risk before it was asked; a plain Yes scores nothing.
// why: guards the owner's S3 shadow mode: the streak measures judgement, not agreement with a Yes
test('K210: an always-yes verdict never reaches the shadow bar; a named risk the owner refused is what counts', () => {
	const r = repo();
	const file = path.join(r.dir, '.claude', 'bounds.json');
	fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), shadow: { step: 'design', streak: 3 } }));
	const finish = () => { for (const s of ['build', 'sweep', 'pr', 'ci', 'merge', 'tag', 'release', 'install', 'verify', 'closeout']) assert.equal(loop(r, ['done', s, '--evidence', 'x']).status, 0, s); };
	const outcome = () => log(r).filter((e) => e.kind === 'done' && e.step === 'design').at(-1).shadow.outcome;
	const plan = (item, args, answers) => {
		settle();
		assert.equal(loop(r, ['start', item]).status, 0);
		loop(r, ['done', 'proof', '--evidence', 'x']);
		assert.equal(loop(r, ['shadow', ...args]).status, 0);
		const act = `loop design ${code(loop(r, ['next']).stdout, 'design')}`;
		for (const a of answers) ownerTaps(r, act, { answer: a });
		assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1']).status, 0);
		finish();
		return loop(r, ['show']).stdout;
	};
	for (const k of ['K1', 'K2', 'K3', 'K4']) {
		const shown = plan(k, ['--would', 'yes', '--why', 'grounded in the item'], ['Yes']);
		assert.doesNotMatch(shown, /reached/, `an always-yes verdict reached the bar at ${k}`);
	}
	assert.match(loop(r, ['show']).stdout, /shadow: 0 of 3/);
	assert.equal(outcome(), 'plain-yes');
	// The verdict named the risk the owner then refused the plan over: that is agreement.
	plan('K5', ['--would', 'no', '--why', 'the rollback path', '--risk', 'migration drops user rows on rollback'], ['No: the migration drops user rows on rollback', 'Yes']);
	assert.equal(outcome(), 'agree');
	assert.match(loop(r, ['show']).stdout, /shadow: 1 of 3/);
	// A refusal over something the verdict never named is a miss, and ends the streak.
	plan('K6', ['--would', 'no', '--why', 'retries', '--risk', 'flaky network retries'], ['No: the screen copy is unclear', 'Yes']);
	assert.equal(outcome(), 'disagree');
	assert.match(loop(r, ['show']).stdout, /shadow: 0 of 3/);
	// A verdict of yes on a plan the owner refused is still a disagreement.
	plan('K7', ['--would', 'yes', '--why', 'x'], ['No: the scope is wrong', 'Yes']);
	assert.equal(outcome(), 'disagree');
	settle();
	loop(r, ['start', 'K8']);
	loop(r, ['done', 'proof', '--evidence', 'x']);
	assert.equal(loop(r, ['shadow', '--would', 'no', '--why', 'x', '--risk', 'aaaa bbbb', '--risk', 'cccc dddd', '--risk', 'eeee ffff', '--risk', 'gggg hhhh']).status, 2, 'at most three named risks');
});

// The build 23a sweep (T6): the risk matcher was shown only at its ends (every word, no word). A refusal matches a
// named risk when at least two of its words, and at least half, are in the answer.
// why: guards the owner's S3 shadow mode: the streak measures judgement, not agreement with a Yes
// planted: {"file":"project/.claude/loop.mjs","was":"return hit >= 2 && hit * 2 >= w.length;","to":"return hit >= 1 && hit * 2 >= w.length;"}
// planted: {"file":"project/.claude/loop.mjs","was":"return hit >= 2 && hit * 2 >= w.length;","to":"return hit >= 2;"}
test('a refusal matches a named risk only when two of its words, and half of them, are in the answer', () => {
	const r = repo();
	const outcome = (risk, answer) => {
		settle();
		assert.equal(loop(r, ['shadow', '--item', 'K9', '--would', 'no', '--why', 'x', '--risk', risk]).status, 0);
		const act = `loop design ${code(loop(r, ['next']).stdout, 'design')}`;
		ownerTaps(r, act, { answer: `No: ${answer}` });
		ownerTaps(r, act);
		assert.equal(loop(r, ['done', 'design', '--evidence', 'plan']).status, 0);
		return log(r).filter((e) => e.kind === 'done' && e.step === 'design').at(-1).shadow.outcome;
	};
	assert.equal(outcome('migration drops user rows', 'the migration drops rows'), 'agree', 'three of four words');
	assert.equal(outcome('migration drops user rows', 'drops rows'), 'agree', 'two of four, half');
	assert.equal(outcome('migration drops user rows on rollback', 'drops rows'), 'disagree', 'two of five, under half');
	assert.equal(outcome('flaky network', 'the network is slow'), 'disagree', 'one word of two');
});

// K210: plans are locked outside a loop run too (the shadow had run 0 times), so the plan step's verdict and lock work
// with no run open: the verdict names its item, next prints the act made from it, and done design scores it.
// why: guards the owner's S3 shadow mode: the verdict is recorded where plans are locked
test('K210: a plan locked with no loop run open records its verdict and is scored from the owner\'s answers', () => {
	const r = repo();
	assert.equal(loop(r, ['done', 'design', '--evidence', 'x']).status, 1, 'no verdict, no lock');
	assert.equal(loop(r, ['shadow', '--would', 'no', '--why', 'x']).status, 2, 'a verdict with no run names its item');
	assert.equal(loop(r, ['shadow', '--item', 'K9', '--would', 'no', '--why', 'schema', '--risk', 'schema change breaks old saves']).status, 0);
	assert.equal(loop(r, ['shadow', '--item', 'K9', '--would', 'yes', '--why', 'x']).status, 1, 'one verdict per plan');
	const act = `loop design ${code(loop(r, ['next']).stdout, 'design')}`;
	assert.match(act, /^loop design [0-9a-f]{6}$/);
	ownerTaps(r, act, { answer: 'No: the schema change breaks old saves' });
	assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v1']).status, 1, 'the latest answer is No');
	ownerTaps(r, act);
	assert.equal(loop(r, ['done', 'design', '--evidence', 'plan v2']).status, 0);
	const done = log(r).filter((e) => e.kind === 'done' && e.step === 'design').at(-1);
	assert.equal(done.item, 'K9');
	assert.equal(done.shadow.outcome, 'agree');
	assert.match(loop(r, ['show']).stdout, /shadow: 1 of 10/);
	assert.equal(loop(r, ['done', 'design', '--evidence', 'again']).status, 1, 'the plan is locked once');
	assert.equal(loop(r, ['start', 'K9']).status, 0, 'a run starts after a plan locked alone');
});

// D7 (the build 23a sweep): a plan verdict recorded with no run open waited for a lock that might never come (the
// item dropped, or planned again), and every later verdict was refused for good.
// why: catches a dropped plan blocking every later plan verdict for good
test('a plan whose lock will not come is dropped on the owner\'s Yes, unscored, and a new verdict records', () => {
	const r = repo();
	assert.equal(loop(r, ['drop']).status, 1, 'no plan, nothing to drop');
	assert.equal(loop(r, ['shadow', '--item', 'K9', '--would', 'yes', '--why', 'x']).status, 0);
	const refused = loop(r, ['drop']);
	assert.equal(refused.status, 1, 'the drop is the owner\'s');
	const act = `loop drop ${code(refused.stdout, 'drop')}`;
	assert.match(act, /^loop drop [0-9a-f]{6}$/);
	ownerTaps(r, act);
	assert.equal(loop(r, ['drop']).status, 0);
	assert.equal(log(r).filter((e) => e.kind === 'drop').length, 1);
	assert.match(loop(r, ['show']).stdout, /shadow: 0 of 10/, 'a dropped plan is not scored');
	assert.equal(loop(r, ['shadow', '--item', 'K10', '--would', 'no', '--why', 'y']).status, 0, 'a new plan records its verdict');
});

// K210 (weekly item 14): CI-fix rounds were counted but never halted. The cap is the owner's to set in the bounds file
// (ciFix, optional like threadsPerDay); a green CI ends the red streak, so the cap is per streak and not per build.
// why: guards rule:loop-driver (a limit needs an instrument)
test('K210: ci-fix rounds halt at limits.ciFix when it is set, and a green CI resets the count', () => {
	const steps = [{ step: 'proof', who: 'alone' }, { step: 'ci', who: 'alone' }, { step: 'verify', who: 'alone' }];
	const make = (ciFix) => {
		const r = repo();
		const file = path.join(r.dir, '.claude', 'bounds.json');
		const b = JSON.parse(fs.readFileSync(file, 'utf8'));
		b.steps = steps;
		if (ciFix === undefined) delete b.limits.ciFix; else b.limits.ciFix = ciFix;
		fs.writeFileSync(file, JSON.stringify(b));
		assert.equal(loop(r, ['start', 'K1']).status, 0);
		return r;
	};
	const unset = make();
	for (let i = 0; i < 6; i++) assert.equal(loop(unset, ['count', 'ci-fix']).status, 0, 'with no ciFix set, no halt');
	const bad = repo();
	const badFile = path.join(bad.dir, '.claude', 'bounds.json');
	fs.writeFileSync(badFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(badFile, 'utf8')), steps, limits: { fixRound: 3, canaryMiss: 2, visual: 3, ciFix: 0 } }));
	assert.match(loop(bad, ['start', 'K1']).stdout, /limits\.ciFix/, 'a cap under 1 is refused');
	const r = make(3);
	assert.equal(loop(r, ['count', 'ci-fix']).status, 0);
	const second = loop(r, ['count', 'ci-fix']);
	assert.equal(second.status, 0);
	assert.match(second.stdout, /stops at 3/);
	const third = loop(r, ['count', 'ci-fix']);
	assert.equal(third.status, 3, 'the third red round halts');
	assert.match(third.stdout, /LOOP STOP - ci-fix round 3/);
	assert.equal(resume(r).status, 0);
	// A green run ends the streak: the next red spell starts again from one.
	const gitOk = (...a) => {
		const x = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: r.dir, encoding: 'utf8' });
		assert.equal(x.status, 0, x.stderr);
		return x.stdout.trim();
	};
	gitOk('commit', '--allow-empty', '-q', '-m', 'init');
	const headSha = gitOk('rev-parse', 'HEAD');
	fs.writeFileSync(path.join(r.dir, '.git', 'kit-ci-state.json'), JSON.stringify({ sha: headSha, verdict: 'green', settled: true, provisional: false }));
	assert.equal(loop(r, ['count', 'ci-green']).status, 0);
	assert.equal(loop(r, ['count', 'ci-fix']).status, 0);
	assert.equal(loop(r, ['count', 'ci-fix']).status, 0);
	assert.equal(loop(r, ['done', 'proof', '--evidence', 'x']).status, 0);
	assert.equal(loop(r, ['done', 'ci', '--evidence', 'green on abc123']).status, 0, 'the ci step done is a green run');
	assert.equal(loop(r, ['count', 'ci-fix']).status, 0);
	assert.equal(loop(r, ['count', 'ci-fix']).status, 0);
	assert.equal(loop(r, ['count', 'ci-fix']).status, 3);
});

// why: catches kit-run.mjs run from inside a linked worktree (U6 KIT_HOOK_PROJECT)
test('kit-run.mjs from a linked worktree names the main checkout in KIT_HOOK_PROJECT, and exits 0 in a clone with no .claude', () => {
	const RUN = path.resolve('scripts/kit-run.mjs');
	assert.ok(fs.existsSync(RUN), 'scripts/kit-run.mjs exists');
	const id = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
	const g = (cwd, ...a) => { const x = spawnSync('git', [...id, ...a], { cwd, encoding: 'utf8' }); assert.equal(x.status, 0, x.stderr); };
	const real = (p) => fs.realpathSync.native(p).toLowerCase();
	const main = kitTemp.makeTemp('kr-main-');
	g(main, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(main, '.claude'));
	const stub = 'process.stdout.write(JSON.stringify({ cwd: process.cwd(), project: process.env.KIT_HOOK_PROJECT || null }));\n';
	for (const name of ['size-band', 'state']) fs.writeFileSync(path.join(main, '.claude', `${name}.mjs`), stub);
	fs.writeFileSync(path.join(main, 'f.txt'), 'x');
	g(main, 'add', 'f.txt');
	g(main, 'commit', '-q', '-m', 'one');
	const wt = path.join(kitTemp.makeTemp('kr-wt-'), 'linked');
	g(main, 'worktree', 'add', '-q', wt, '-b', 'side');
	const go = (cwd, name) => spawnSync(process.execPath, [RUN, name], { cwd, encoding: 'utf8', env: { ...process.env, KIT_HOOK_PROJECT: '' } });
	// A worktree-local script keeps the worktree as its folder and learns the main root.
	const local = go(wt, 'size-band');
	assert.equal(local.status, 0, local.stderr);
	const l = JSON.parse(local.stdout);
	assert.equal(real(l.cwd), real(wt));
	assert.equal(real(l.project), real(main));
	// A tracking script, with no _Active Plan.md in the worktree, runs from the main root.
	const tracking = go(wt, 'state');
	assert.equal(tracking.status, 0, tracking.stderr);
	assert.equal(real(JSON.parse(tracking.stdout).cwd), real(main));
	// A clean clone has no .claude: nothing to run, and a clean exit.
	const clone = kitTemp.makeTemp('kr-clone-');
	g(clone, 'init', '-q', '-b', 'main');
	assert.equal(go(clone, 'size-band').status, 0);
});

// why: catches kit-run.mjs sending a tracking script to the main root from a worktree with its own _Active Plan.md (U6)
test('kit-run.mjs runs a tracking script with cwd = the worktree when the worktree has an _Active Plan.md', () => {
	const RUN = path.resolve('scripts/kit-run.mjs');
	assert.ok(fs.existsSync(RUN), 'scripts/kit-run.mjs exists');
	const id = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
	const g = (cwd, ...a) => { const x = spawnSync('git', [...id, ...a], { cwd, encoding: 'utf8' }); assert.equal(x.status, 0, x.stderr); };
	const real = (p) => fs.realpathSync.native(p).toLowerCase();
	const main = kitTemp.makeTemp('kr-plan-main-');
	g(main, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(main, '.claude'));
	fs.writeFileSync(path.join(main, '.claude', 'state.mjs'), 'process.stdout.write(JSON.stringify({ cwd: process.cwd() }));\n');
	fs.writeFileSync(path.join(main, 'f.txt'), 'x');
	g(main, 'add', 'f.txt');
	g(main, 'commit', '-q', '-m', 'one');
	const wt = path.join(kitTemp.makeTemp('kr-plan-wt-'), 'linked');
	g(main, 'worktree', 'add', '-q', wt, '-b', 'side');
	const go = () => spawnSync(process.execPath, [RUN, 'state'], { cwd: wt, encoding: 'utf8', env: { ...process.env, KIT_HOOK_PROJECT: '' } });
	// Control: with no _Active Plan.md the main root is the folder.
	assert.equal(real(JSON.parse(go().stdout).cwd), real(main));
	fs.writeFileSync(path.join(wt, '_Active Plan.md'), '# plan\n');
	const r = go();
	assert.equal(r.status, 0, r.stderr);
	assert.equal(real(JSON.parse(r.stdout).cwd), real(wt));
});

// The event rows the loop writes share the kit's event lock (kit-events.lock, taken and released as event-log.mjs does)
// and stay 512 bytes at most; the horizon line is still the tool's own, byte for byte; and what chain prints fits a phone.
// why: pin: loop.mjs event writes serialize on kit-events.lock, stay <= 512 B, and preserve horizon stdout with installed kit-tools
test('loop kit-events.lock serializes <= 512 B event rows and keeps horizon stdout identical', () => {
	const r = repo();
	// What install puts in the config folder: the event log with the modules it loads, the horizon tool, the closeout audit.
	const tools = path.join(r.cfg, 'kit-tools');
	fs.mkdirSync(tools, { recursive: true });
	for (const f of ['event-log.mjs', 'contracts.mjs', 'model-table.mjs', 'horizon-trigger.mjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs', 'secret-patterns.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(tools, f));
	}
	fs.mkdirSync(path.join(r.cfg, 'skills', 'closeout'), { recursive: true });
	fs.copyFileSync(path.resolve('user/skills/closeout/audit.mjs'), path.join(r.cfg, 'skills', 'closeout', 'audit.mjs'));
	const lock = path.join(r.dir, '.git', 'kit-events.lock');
	// horizon: one branch commit on main, then the loop's answer against the tool run by itself on the same folder.
	const git = (...a) => spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: r.dir, encoding: 'utf8' });
	fs.writeFileSync(path.join(r.dir, 'README.md'), 'x\n');
	git('add', 'README.md');
	git('commit', '-q', '-m', 'chore: base');
	git('checkout', '-q', '-b', 'feat/x');
	fs.mkdirSync(path.join(r.dir, 'src'));
	fs.writeFileSync(path.join(r.dir, 'src', 'a.mjs'), 'export const a = 1;\n');
	git('add', 'src/a.mjs');
	git('commit', '-q', '-m', 'feat: a');
	const viaLoop = loop(r, ['horizon', '--base', 'main', '--label', 'bugfix']);
	const direct = spawnSync(process.execPath, [path.join(tools, 'horizon-trigger.mjs'), '--base', 'main', '--label', 'bugfix'], { cwd: r.dir, encoding: 'utf8' });
	assert.equal(direct.status, 0, direct.stderr);
	assert.equal(viaLoop.status, direct.status, 'the loop returns the tool\'s own exit code');
	assert.equal(viaLoop.stdout, direct.stdout, 'horizon stdout is the tool\'s, byte for byte');
	assert.equal(fs.existsSync(lock), false, 'horizon takes no event lock');
	assert.equal(fs.existsSync(path.join(r.dir, '.git', 'kit-loop.jsonl')), false, 'horizon writes no row');
	// A lock left by a holder that is gone, older than the 30 s break limit: the loop's write breaks it, takes the lock, and releases it.
	const dead = spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' });
	fs.writeFileSync(lock, JSON.stringify({ pid: Number(dead.stdout), token: 'gone', at: '2026-12-02T00:00:00.000Z' }));
	fs.utimesSync(lock, 1796169600, 1796169600);
	const start = loop(r, ['start', 'K1']);
	assert.equal(start.status, 0, start.stdout + start.stderr);
	assert.equal(fs.existsSync(lock), false, 'the write took the stale lock over and released it: no kit-events.lock is left');
	// An event row is 512 bytes at most: a long piece of evidence is cut, never written whole, and the step still counts.
	const done = loop(r, ['done', 'proof', '--evidence', `red on main ${'e'.repeat(2000)}`]);
	assert.equal(done.status, 0, done.stdout + done.stderr);
	assert.equal(fs.existsSync(lock), false, 'the lock is released after every write');
	const file = path.join(r.dir, '.git', 'kit-loop.jsonl');
	const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
	assert.ok(lines.length >= 2, 'the start and the step are both on the log');
	for (const line of lines) assert.ok(Buffer.byteLength(line) <= 512, `a log row is 512 bytes at most, this one is ${Buffer.byteLength(line)}`);
	const row = log(r).find((e) => e.kind === 'done' && e.step === 'proof');
	assert.ok(row && row.evidence.startsWith('red on main eee'), 'the cut row keeps the start of the evidence');
	// Phone-safe: what chain prints is short lines with no machine path, a long What: cut and marked, the audit's faults on one line.
	const handoff = path.join(r.dir, 'handoff.md');
	const note = (what) => `# Notes - Continuation Handoff\n\n## REQUIRED FIRST ACTIONS\nRun the Post-Compact Orientation Protocol.\n\n## Working Mode: Plan\n\n## State Snapshot\n- Git: main at a1b2c3d, pushed\n\n## Newly-Established Working Standards\nnone\n\n## Critical In-Flight Context\n- none\n\n## Reading Order\n1. _Start Here.md\n\n## Next Step\n- What: ${what}\n\n## Anti-Hallucination Discipline\n- verified\n`;
	const bounds = path.join(r.dir, '.claude', 'bounds.json');
	const b = JSON.parse(fs.readFileSync(bounds, 'utf8'));
	b.limits.threadsPerDay = 3;
	fs.writeFileSync(bounds, JSON.stringify(b));
	const other = repo();
	fs.copyFileSync(bounds, path.join(other.dir, '.claude', 'bounds.json'));
	fs.mkdirSync(path.join(other.cfg, 'skills', 'closeout'), { recursive: true });
	fs.copyFileSync(path.resolve('user/skills/closeout/audit.mjs'), path.join(other.cfg, 'skills', 'closeout', 'audit.mjs'));
	fs.writeFileSync(handoff, note(`K7, ${'the export fix '.repeat(30)}`));
	const go = loop(other, ['chain', handoff]);
	assert.equal(go.status, 0, go.stdout + go.stderr);
	assert.match(go.stdout, /^GO: .*K7/m, 'the GO still names the task');
	for (const line of go.stdout.split('\n')) assert.ok(line.length <= 240, `a chain line fits a phone, this one is ${line.length} wide`);
	fs.writeFileSync(`${handoff}.bad`, note('x').replace('- What: x\n', ''));
	const bad = loop(other, ['chain', `${handoff}.bad`]);
	assert.equal(bad.status, 1);
	for (const line of bad.stdout.split('\n')) assert.ok(line.length <= 240, `a chain stop line fits a phone, this one is ${line.length} wide`);
	fs.rmSync(path.join(other.cfg, 'skills'), { recursive: true });
	const missing = loop(other, ['chain', handoff]);
	assert.match(missing.stdout, /closeout audit is not installed/);
	assert.ok(!missing.stdout.includes(other.cfg), 'a notice names the missing tool, never the machine path to it');
});

// SPOF-12 (Warm-Lane U1): the loop takes kit-events.lock through lock-core.cjs, as event-log.mjs does.
// why: catches SPOF-12 (the loop shares the event log's lock rules: a dead holder past 1.5 s and a hung one past its 60 s lease are taken over, a live one inside its lease is waited for)
test('loop start takes over a dead lock holder 5 s old and a hung live one 70 s old, and refuses while a live holder is inside its lease', async () => {
	const { createRequire } = await import('node:module');
	const CORE = path.resolve('user/kit-tools/lock-core.cjs');
	const lockOf = (r) => path.join(r.dir, '.git', 'kit-events.lock');
	const repoWithCore = () => {
		const r = repo();
		if (fs.existsSync(CORE)) {
			fs.mkdirSync(path.join(r.cfg, 'kit-tools'), { recursive: true });
			fs.copyFileSync(CORE, path.join(r.cfg, 'kit-tools', 'lock-core.cjs'));
			const helpers = path.resolve('user/kit-tools/tool-helpers.cjs');
			assert.equal(fs.existsSync(helpers), true, 'missing tool-helpers.cjs');
			fs.copyFileSync(helpers, path.join(r.cfg, 'kit-tools', 'tool-helpers.cjs'));
		}
		return r;
	};
	const plantLoopLock = (r, over = {}, ageMs = 5000) => {
		assert.ok(fs.existsSync(CORE), 'user/kit-tools/lock-core.cjs does not exist yet');
		const at = Date.now() - ageMs;
		const lock = { ...createRequire(import.meta.url)(CORE).buildLock({ kind: 'events' }), atMs: at, at: new Date(at).toISOString(), ...over };
		fs.writeFileSync(lockOf(r), JSON.stringify(lock));
		fs.utimesSync(lockOf(r), at / 1000, at / 1000);
	};
	const deadPid = () => Number(spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).stdout);
	assert.match(fs.readFileSync(path.resolve('project/.claude/loop.mjs'), 'utf8'), /lock-core\.cjs/, 'loop.mjs loads lock-core.cjs');
	let r = repoWithCore();
	plantLoopLock(r, { pid: deadPid(), token: 'gone' }, 5000);
	let out = loop(r, ['start', 'K1']);
	assert.equal(out.status, 0, `a dead holder 5 s old: ${out.stdout}${out.stderr}`);
	assert.equal(fs.existsSync(lockOf(r)), false, 'the lock is released after the write');
	r = repoWithCore();
	plantLoopLock(r, { token: 'hung' }, 70000);
	out = loop(r, ['start', 'K1']);
	assert.equal(out.status, 0, `a live holder 70 s into a 60 s lease: ${out.stdout}${out.stderr}`);
	r = repoWithCore();
	plantLoopLock(r, { token: 'live-in-lease' }, 200);
	out = loop(r, ['start', 'K1']);
	assert.notEqual(out.status, 0, 'a live holder inside its lease holds the loop off');
	assert.match(`${out.stdout}${out.stderr}`, /kit-events\.lock is held by another process/);
	assert.equal(JSON.parse(fs.readFileSync(lockOf(r), 'utf8')).token, 'live-in-lease', 'and keeps its lock');
	assert.equal(fs.existsSync(path.join(r.dir, '.git', 'kit-loop.jsonl')), false, 'nothing was written without the lock');
});

// why: catches SPOF-12 (a link at kit-events.lock is a hook fault: the loop exits 2 and writes nothing through it)
test('loop start with a symlink at kit-events.lock exits 2, writes no row and leaves the link target alone', () => {
	const CORE = path.resolve('user/kit-tools/lock-core.cjs');
	const lockOf = (r) => path.join(r.dir, '.git', 'kit-events.lock');
	const r = repo();
	if (fs.existsSync(CORE)) {
		fs.mkdirSync(path.join(r.cfg, 'kit-tools'), { recursive: true });
		fs.copyFileSync(CORE, path.join(r.cfg, 'kit-tools', 'lock-core.cjs'));
		const helpers = path.resolve('user/kit-tools/tool-helpers.cjs');
		assert.equal(fs.existsSync(helpers), true, 'missing tool-helpers.cjs');
		fs.copyFileSync(helpers, path.join(r.cfg, 'kit-tools', 'tool-helpers.cjs'));
	}
	const target = path.join(r.dir, '.git', 'link-target');
	if (process.platform === 'win32') fs.mkdirSync(target); else fs.writeFileSync(target, 'precious');
	try {
		fs.symlinkSync(target, lockOf(r), process.platform === 'win32' ? 'junction' : 'file');
	} catch (e) {
		if (e.code === 'EPERM' || e.code === 'EACCES') return;
		throw e;
	}
	const out = loop(r, ['start', 'K1']);
	assert.equal(out.status, 2, `a linked lock is a hook fault, exit 2: ${out.stdout}${out.stderr}`);
	assert.equal(fs.existsSync(path.join(r.dir, '.git', 'kit-loop.jsonl')), false, 'no row was written');
	assert.equal(fs.lstatSync(lockOf(r)).isSymbolicLink(), true, 'the link is still there');
	assert.ok(process.platform === 'win32' ? fs.readdirSync(target).length === 0 : fs.readFileSync(target, 'utf8') === 'precious', 'the target was not written through');
});

// why: catches SPOF-12 (the rollback latch puts the loop back on v1: a dead holder 5 s old is waited for, one 40 s old taken over)
test('with spof12-lock-resilience-rollback.json active the loop keeps the v1 30 s rule', async () => {
	const { createRequire } = await import('node:module');
	const CORE = path.resolve('user/kit-tools/lock-core.cjs');
	const lockOf = (r) => path.join(r.dir, '.git', 'kit-events.lock');
	const repoWithCore = () => {
		const r = repo();
		if (fs.existsSync(CORE)) {
			fs.mkdirSync(path.join(r.cfg, 'kit-tools'), { recursive: true });
			fs.copyFileSync(CORE, path.join(r.cfg, 'kit-tools', 'lock-core.cjs'));
			const helpers = path.resolve('user/kit-tools/tool-helpers.cjs');
			assert.equal(fs.existsSync(helpers), true, 'missing tool-helpers.cjs');
			fs.copyFileSync(helpers, path.join(r.cfg, 'kit-tools', 'tool-helpers.cjs'));
		}
		return r;
	};
	const plantLoopLock = (r, over = {}, ageMs = 5000) => {
		assert.ok(fs.existsSync(CORE), 'user/kit-tools/lock-core.cjs does not exist yet');
		const at = Date.now() - ageMs;
		const lock = { ...createRequire(import.meta.url)(CORE).buildLock({ kind: 'events' }), atMs: at, at: new Date(at).toISOString(), ...over };
		fs.writeFileSync(lockOf(r), JSON.stringify(lock));
		fs.utimesSync(lockOf(r), at / 1000, at / 1000);
	};
	const deadPid = () => Number(spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).stdout);
	const latch = (r) => fs.writeFileSync(path.join(r.dir, '.git', 'spof12-lock-resilience-rollback.json'), JSON.stringify({ active: true, reason: 'test', at: '2026-12-14T00:00:00.000Z' }));
	let r = repoWithCore();
	latch(r);
	plantLoopLock(r, { pid: deadPid(), token: 'gone' }, 5000);
	let out = loop(r, ['start', 'K1']);
	assert.notEqual(out.status, 0, 'latch on: a dead holder 5 s old is not taken over');
	assert.match(`${out.stdout}${out.stderr}`, /is held by another process/);
	r = repoWithCore();
	latch(r);
	plantLoopLock(r, { pid: deadPid(), token: 'gone' }, 40000);
	out = loop(r, ['start', 'K1']);
	assert.equal(out.status, 0, `latch on: a dead holder 40 s old is taken over: ${out.stdout}${out.stderr}`);
});

// why: catches loop fitRow writing an oversized row or wiping structural keys when three long risk strings exceed 512 bytes
test('R1: loop fitRow caps risks array within 512 bytes while preserving structural keys', () => {
	const r = repo();
	const r1 = `schema change breaks saved rows ${'alpha '.repeat(30)}`.trim();
	const r2 = `cache layer serves stale state ${'bravo '.repeat(30)}`.trim();
	const r3 = `queue retry drops live tasks ${'delta '.repeat(30)}`.trim();
	assert.ok(r1.length + r2.length + r3.length > 600, 'three risk inputs exceed 600 bytes');
	const ran = loop(r, ['shadow', '--item', 'K9', '--would', 'no', '--why', 'grounded in the item and spec', '--risk', r1, '--risk', r2, '--risk', r3]);
	assert.equal(ran.status, 0, ran.stdout + ran.stderr);
	const file = path.join(r.dir, '.git', 'kit-loop.jsonl');
	const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
	assert.equal(lines.length, 1, 'one shadow event row is written');
	const raw = lines[0];
	const bytes = Buffer.byteLength(raw);
	const row = JSON.parse(raw);
	const faults = [];
	if (bytes > 512) faults.push(`row is ${bytes} bytes (> 512)`);
	if (row.item !== 'K9') faults.push(`item was not preserved: ${JSON.stringify(row.item)}`);
	if (row.would !== 'no') faults.push(`would was not preserved: ${JSON.stringify(row.would)}`);
	if (row.session !== SID) faults.push(`session was not preserved: ${JSON.stringify(row.session)}`);
	if (!Array.isArray(row.risks) || row.risks.length === 0 || !row.risks.every((x) => typeof x === 'string') || Buffer.byteLength(JSON.stringify(row.risks)) >= 400) {
		faults.push(`risks array was not trimmed/capped: ${JSON.stringify(row.risks)}`);
	}
	const nxt = loop(r, ['next']);
	if (nxt.status !== 0 || !/plan K9\b/.test(nxt.stdout)) faults.push(`next did not read preserved plan item K9: ${nxt.stdout}`);
	assert.deepEqual(faults, []);
});

// why: guards rule:loop-driver - ensure --auto runs once at build kickoff, never from a per-call hook, and a failing start never blocks the run
test('a build kickoff starts the dashboard with ensure --auto and is never wired to PreToolUse', () => {
	const src = fs.readFileSync(path.resolve('project/.claude/loop.mjs'), 'utf8');
	assert.match(src, /'ensure', '--auto'/);
	assert.doesNotMatch(src, /PreToolUse/);
	const r = repo();
	const tools = path.join(r.cfg, 'kit-tools');
	fs.mkdirSync(tools, { recursive: true });
	const marker = path.join(r.cfg, 'board-ran.txt');
	fs.writeFileSync(path.join(tools, 'board.mjs'), `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ') + '\\n');\nprocess.exit(1);\n`);
	const start = loop(r, ['start', 'K1']);
	assert.equal(start.status, 0, start.stdout + start.stderr);
	assert.match(fs.readFileSync(marker, 'utf8'), /^ensure --auto --root /m);
	assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1, 'once per start');
	loop(r, ['next']);
	assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1, 'not on later calls');
});

// why: guards rule:owners-rules - loop hash-checks kit-approve.cjs against kit-install.json and real kit-approve allows .claude/loop.mjs only
test('an owner step is also cleared by a hash-verified passkey approval tool, and real kit-approve allows .claude/loop.mjs only', async () => {
	const { createHash } = await import('node:crypto');
	const { createRequire } = await import('node:module');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const r = repo();
	const tools = path.join(r.cfg, 'kit-tools');
	fs.mkdirSync(tools, { recursive: true });
	const marker = path.join(r.cfg, 'm7-asked.txt');
	// The copied owner-yes.cjs filled in as install project fills it: an unfilled copy never takes CLAUDE_CONFIG_DIR alone as
	// the owner's folder for a passkey tap.
	const filled = (x) => { const f = path.join(x.dir, '.claude', 'owner-yes.cjs'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"{{CLAUDE_HOME}}"', JSON.stringify(x.cfg))); };
	filled(r);
	// The stub's tap time is read from the folder's m7-at.txt, so a test can place the tap before or after the run opened.
	const install = (cfg, answer, record = true) => {
		const at = JSON.stringify(path.join(cfg, 'm7-at.txt'));
		const codeText = `const fs = require('fs');\nconst seen = (input, kind) => fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify([input.tool_input.command, kind]) + '\\n');\nexports.ownerApproved = (input, kind) => { seen(input, kind); return ${answer}; };\nexports.ownerApproval = (input, kind) => { seen(input, kind); return ${answer} ? { challenge: 'chal-loop-1', approvedAt: Number(fs.readFileSync(${at}, 'utf8')) } : null; };\n`;
		const file = path.join(cfg, 'kit-tools', 'kit-approve.cjs');
		fs.writeFileSync(file, codeText);
		if (record) fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { 'kit-tools/kit-approve.cjs': sha(Buffer.from(codeText)) } }));
	};
	loop(r, ['start', 'K1']);
	const act = `loop visual-check ${code(loop(r, ['show']).stdout, 'visual-check')}`;
	install(r.cfg, true, false);
	assert.equal(loop(r, ['count', 'visual-check']).status, 1, 'unrecorded kit-approve.cjs is refused');
	install(r.cfg, false, true);
	assert.equal(loop(r, ['count', 'visual-check']).status, 1, 'a refusal is no Yes');
	assert.equal(fs.existsSync(marker), true, 'kit-approve.cjs was asked');
	assert.match(fs.readFileSync(marker, 'utf8'), /loop\.mjs visual-check [0-9a-f]{6}/, 'the tool was asked about this act');
	ownerTaps(r, act);
	assert.equal(loop(r, ['count', 'visual-check']).status, 0, 'the transcript Yes still clears it');
	const q = repo();
	filled(q);
	fs.mkdirSync(path.join(q.cfg, 'kit-tools'), { recursive: true });
	install(q.cfg, true, true);
	loop(q, ['start', 'K1']);
	fs.writeFileSync(path.join(q.cfg, 'm7-at.txt'), '1');
	assert.equal(loop(q, ['count', 'visual-check']).status, 1, 'a tap from before the run opened is no Yes');
	fs.writeFileSync(path.join(q.cfg, 'm7-at.txt'), '4102444800000');
	assert.equal(loop(q, ['count', 'visual-check']).status, 0, 'a hash-verified passkey approval alone clears the step');
	assert.ok(log(q).some((e) => e.tap === 'm7:chal-loop-1'), 'the tap is spent by its challenge id');
	const realApprove = createRequire(import.meta.url)(path.resolve('user/kit-tools/kit-approve.cjs'));
	const action = realApprove.testing.actionOf('run-script', ['node', '.claude/loop.mjs', 'visual-check', 'abcdef'], r.dir);
	assert.ok(action, 'actionOf accepts node .claude/loop.mjs');
	const h = realApprove.testing.closureSha256(r.dir, action.files);
	assert.match(h, /^[0-9a-f]{64}$/, 'real kit-approve hashes .claude/loop.mjs');
	fs.appendFileSync(path.join(r.dir, '.claude', 'owner-yes.cjs'), '// changed\n');
	assert.notEqual(realApprove.testing.closureSha256(r.dir, action.files), h, 'owner-yes.cjs, loaded through createRequire, is in the hash');
	assert.throws(() => realApprove.testing.closureSha256(r.dir, ['.claude/guard.cjs']), /folder no tap approves/, 'other .claude files stay blocked');
});

// why: guards rule:loop-driver (Intake #1 Row 4 folded retry digest and Effort Default = Medium hook-written failure rows in loop.mjs)
test('U4 loop.mjs count writes a folded retry digest into kit-fix-rounds.jsonl and a medium failure row into kit-effort-escalations.jsonl', async (t) => {
	assert.match(fs.readFileSync(path.resolve('project/.claude/loop.mjs'), 'utf8'), /kit-effort-escalations\.jsonl/);
	const { pathToFileURL } = await import('node:url');
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const started = () => {
		const r = repo();
		const g = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: r.dir, encoding: 'utf8' });
		assert.equal(g.status, 0, g.stderr);
		r.head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).stdout.trim();
		assert.equal(loop(r, ['start', 'K1']).status, 0);
		return r;
	};
	const ledgerFile = (r) => path.join(r.dir, '.git', 'kit-fix-rounds.jsonl');
	const effortFile = (r) => path.join(r.dir, '.git', 'kit-effort-escalations.jsonl');
	const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'latin1').split('\n').filter(Boolean) : []);
	const DIGEST = ['--hyp', 'the parser drops the last row', '--fail', 'expected 3 got 2', '--loc', 'src/parse.mjs:41', '--ref', 'run-77'];

	// why: catches a retry that repeats the last failed attempt because the ledger kept no diff, hypothesis or file:line of it
	await t.test('count fix-round with digest flags writes a valid digest of at most 200 bytes on its ledger row', () => {
		const r = started();
		const res = loop(r, ['count', 'fix-round', '--unit', 'U1', ...DIGEST]);
		assert.equal(res.status, 0, res.stdout + res.stderr);
		const raw = lines(ledgerFile(r)).at(-1);
		assert.ok(raw && Buffer.byteLength(raw) <= 512 && /^[\x20-\x7e]+$/.test(raw), `the row is at most 512 B of ASCII: ${raw}`);
		const row = JSON.parse(raw);
		assert.ok(row.digest, `the row carries a digest: ${raw}`);
		assert.equal(contracts.validateRetryDigest(row.digest).ok, true, JSON.stringify(contracts.validateRetryDigest(row.digest).errors));
		assert.ok(Buffer.byteLength(JSON.stringify(row.digest)) <= 200);
		assert.equal(row.digest.attempt, 1);
		assert.equal(row.digest.loc, 'src/parse.mjs:41');
		assert.equal(row.digest.ref, 'run-77');
		assert.equal(contracts.validateFixRoundRow({ kind: row.kind, limit: row.limit, reset: false, round: row.attempt, digest: row.digest }).ok, true);
		// A long hypothesis is folded, never written past the cap.
		const long = loop(r, ['count', 'fix-round', '--unit', 'U2', '--hyp', 'h'.repeat(400), '--fail', 'f'.repeat(300), '--loc', 'src/parse.mjs:41', '--ref', 'run-78']);
		assert.equal(long.status, 0, long.stdout + long.stderr);
		const folded = JSON.parse(lines(ledgerFile(r)).at(-1));
		assert.equal(contracts.validateRetryDigest(folded.digest).ok, true, JSON.stringify(folded.digest));
		// Without the flags the row keeps its seven keys, so older readers still read it.
		assert.equal(loop(r, ['count', 'fix-round', '--unit', 'U3']).status, 0);
		assert.deepEqual(Object.keys(JSON.parse(lines(ledgerFile(r)).at(-1))).sort(), ['at', 'attempt', 'kind', 'limit', 'logicalId', 'runId', 'source']);
	});

	// why: catches a ledger reader that refuses every digest row (the count stops) or trusts a non-ASCII or oversize digest (a prompt-injected retry brief)
	await t.test('a ledger with a valid digest row is read, and one with a non-ASCII digest is refused with nothing written', () => {
		const r = started();
		const good = { at: new Date().toISOString(), runId: 'run-x', logicalId: 'u9', kind: 'fixRound', attempt: 1, limit: 2, source: 'loop', digest: { attempt: 1, diffSha: 'abc1234', hyp: 'off by one', fail: 'expected 3 got 2', loc: 'src/a.mjs:4', ref: 'run-1' } };
		fs.writeFileSync(ledgerFile(r), `${JSON.stringify(good)}\n`);
		assert.equal(loop(r, ['count', 'fix-round', '--unit', 'U1']).status, 0, 'a valid digest row is read');
		const bad = { ...good, digest: { ...good.digest, hyp: `off by ${String.fromCharCode(0xe9)}` } };
		fs.writeFileSync(ledgerFile(r), `${JSON.stringify(bad)}\n`);
		const before = fs.readFileSync(ledgerFile(r));
		assert.equal(loop(r, ['count', 'fix-round', '--unit', 'U4']).status, 1, 'a non-ASCII digest row is refused');
		assert.ok(fs.readFileSync(ledgerFile(r)).equals(before), 'nothing is written beside an untrusted ledger');
		fs.writeFileSync(ledgerFile(r), '');
		assert.notEqual(loop(r, ['count', 'fix-round', '--unit', 'U5', '--hyp', 'x', '--fail', 'y', '--loc', 'no-line-here', '--ref', 'z']).status, 0, 'a digest whose loc names no file:line is refused');
		assert.deepEqual(lines(ledgerFile(r)), [], 'a refused digest writes no row');
	});

	// why: catches a medium failure that never reaches the escalation log, so the effort-policy unlock (2 measured failures) can never fire, or one row per count reused
	await t.test('each failed fix round and ci-fix round at medium appends one hook-written row with its own runId', () => {
		const r = started();
		assert.equal(loop(r, ['count', 'fix-round', '--unit', 'U1']).status, 0);
		assert.equal(loop(r, ['count', 'ci-fix']).status, 0);
		const rows = lines(effortFile(r));
		assert.equal(rows.length, 2, `one row per counted failure: ${rows.join('\n')}`);
		for (const raw of rows) {
			assert.ok(Buffer.byteLength(raw) <= 512 && /^[\x20-\x7e]+$/.test(raw), `a row is at most 512 B of ASCII: ${raw}`);
			const row = JSON.parse(raw);
			assert.deepEqual(Object.keys(row).sort(), ['at', 'effort', 'failureClass', 'headSha', 'role', 'runId']);
			assert.equal(row.role, 'builder');
			assert.equal(row.effort, 'medium');
			assert.equal(row.headSha, r.head);
			assert.ok(typeof row.failureClass === 'string' && row.failureClass !== '');
			assert.ok(typeof row.runId === 'string' && row.runId !== '');
			assert.ok(!Number.isNaN(Date.parse(row.at)));
		}
		assert.notEqual(JSON.parse(rows[0]).runId, JSON.parse(rows[1]).runId, 'two failures are two runs');
	});

	// why: catches an escalation log that is a folder or a link read as no log, so a planted path could feed the unlock
	await t.test('an escalation log that is a folder refuses the count and writes no ledger row', () => {
		const r = started();
		fs.mkdirSync(effortFile(r));
		const res = loop(r, ['count', 'fix-round', '--unit', 'U1']);
		assert.equal(res.status, 1, `a folder at the escalation log: ${res.stdout}`);
		assert.match(res.stdout + res.stderr, /kit-effort-escalations/);
		assert.deepEqual(lines(ledgerFile(r)), [], 'no ledger row beside a log the hook cannot trust');
	});
}); // U4

// why: guards rule:kit-standards (kit.config.json dashboardSurface and buildRecordParity)
test('kit.config.json declares valid dashboardSurface and buildRecordParity defaults', () => {
	const cfg = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8'));
	assert.ok(['t3', 'os', 'auto'].includes(cfg.dashboardSurface), `dashboardSurface must be one of t3|os|auto, got ${JSON.stringify(cfg.dashboardSurface)}`);
	assert.deepEqual(cfg.buildRecordParity, { mode: 'shadow', rollback: false }, 'buildRecordParity must default to { mode: "shadow", rollback: false }');
});

// why: catches hotfix scope spawning the build dashboard when hotfix runs should stay lightweight and skip board.mjs
test('loop.mjs start --scope hotfix starts normally without invoking board.mjs', () => {
	const r = repo();
	const stubDir = path.join(r.cfg, 'kit-tools');
	fs.mkdirSync(stubDir, { recursive: true });
	const marker = path.join(r.dir, 'board-invoked.json');
	fs.writeFileSync(path.join(stubDir, 'board.mjs'), `import fs from 'node:fs'; import path from 'node:path'; fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2))); fs.mkdirSync(path.join(${JSON.stringify(r.dir)}, '.kit'), { recursive: true }); fs.writeFileSync(path.join(${JSON.stringify(r.dir)}, '.kit', 'dashboard-state.json'), '{}');\n`);
	const res = loop(r, ['start', 'HF-1', '--scope', 'hotfix', '--build-key', 'hf-1']);
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.equal(fs.existsSync(marker), false, 'hotfix scope must not invoke board.mjs');
	assert.equal(fs.existsSync(path.join(r.dir, '.kit', 'dashboard-state.json')), false, 'hotfix scope must not create .kit/dashboard-state.json');
});

// why: catches scoped builds failing to pass --wave0 --build-key to board.mjs or blocking loop start if board.mjs fails
test('loop.mjs start --scope scoped invokes board.mjs with --wave0 --build-key and fails open on board errors', () => {
	const r = repo();
	const stubDir = path.join(r.cfg, 'kit-tools');
	fs.mkdirSync(stubDir, { recursive: true });
	const marker = path.join(r.dir, 'board-invoked.json');
	fs.writeFileSync(path.join(stubDir, 'board.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));\n`);
	const res = loop(r, ['start', 'K-DEMO', '--scope', 'scoped', '--build-key', 'feat-demo']);
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.equal(fs.existsSync(marker), true, 'scoped start must invoke board.mjs');
	const argv = JSON.parse(fs.readFileSync(marker, 'utf8'));
	assert.ok(argv.includes('--wave0'), `board.mjs must be invoked with --wave0, got ${JSON.stringify(argv)}`);
	const bkIdx = argv.indexOf('--build-key');
	assert.ok(bkIdx >= 0 && argv[bkIdx + 1] === 'feat-demo', `board.mjs must receive --build-key feat-demo, got ${JSON.stringify(argv)}`);

	// Non-blocking / fail-open: a failing board.mjs must not fail loop start
	const r2 = repo();
	const stubDir2 = path.join(r2.cfg, 'kit-tools');
	fs.mkdirSync(stubDir2, { recursive: true });
	fs.writeFileSync(path.join(stubDir2, 'board.mjs'), 'process.exit(1);\n');
	const res2 = loop(r2, ['start', 'K-FAILOPEN', '--scope', 'scoped', '--build-key', 'feat-demo']);
	assert.equal(res2.status, 0, `scoped start must fail open when board.mjs exits non-zero: ${res2.stdout}${res2.stderr}`);
});

// why: catches invalid --scope values silently starting a run instead of exiting with usage code 2
// why: guards rule:kit-standards (loop scope CLI validation)
test('loop.mjs start --scope invalid exits with usage error code 2', () => {
	const r = repo();
	const res = loop(r, ['start', 'K-BAD', '--scope', 'invalid']);
	assert.equal(res.status, 2, `invalid --scope must exit 2, got ${res.status}: ${res.stdout}${res.stderr}`);
});

// why: catches loop start --scope scoped failing to pass --wave0 with a normalized build key when --build-key is omitted or contains slashes
test('loop start --scope scoped derives a normalized wave0 build key when --build-key is omitted or has slashes', () => {
	const r = repo();
	const stubDir = path.join(r.cfg, 'kit-tools');
	fs.mkdirSync(stubDir, { recursive: true });
	const marker = path.join(r.dir, 'board-argv.json');
	fs.writeFileSync(path.join(stubDir, 'board.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));\n`);
	const res = loop(r, ['start', 'feat/my-build', '--scope', 'scoped']);
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.equal(fs.existsSync(marker), true, 'scoped start without explicit --build-key must still invoke board.mjs');
	const argv = JSON.parse(fs.readFileSync(marker, 'utf8'));
	assert.ok(argv.includes('--wave0'), `must pass --wave0, got ${JSON.stringify(argv)}`);
	const bkIdx = argv.indexOf('--build-key');
	assert.ok(bkIdx >= 0 && /^[A-Za-z0-9._-]{1,64}$/.test(argv[bkIdx + 1]), `derived --build-key must be valid, got ${JSON.stringify(argv)}`);
});

// why: guard proof: catches loop start failing to emit build-stage events via appendEventBestEffort outside CI and test
test('loop start and done emit build-stage events via appendEventBestEffort outside CI and test', () => {
	const r = repo();
	const tools = path.join(r.cfg, 'kit-tools');
	fs.mkdirSync(tools, { recursive: true });
	for (const f of ['event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'lock-core.cjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		const src = path.resolve('user/kit-tools', f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tools, f));
	}
	fs.writeFileSync(path.join(tools, 'board.mjs'), 'process.exit(0);\n');
	const envLive = { ...process.env, CLAUDE_CONFIG_DIR: r.cfg, CLAUDE_CODE_SESSION_ID: OTHER };
	for (const k of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD']) delete envLive[k];
	const res = spawnSync(process.execPath, [path.join(r.dir, '.claude', 'loop.mjs'), 'start', 'K-LIVE', '--scope', 'scoped', '--build-key', 'live-key'], { cwd: r.dir, encoding: 'utf8', env: envLive });
	assert.equal(res.status, 0, res.stdout + res.stderr);
	const eventsFile = path.join(r.dir, '.git', 'kit-events.jsonl');
	assert.equal(fs.existsSync(eventsFile), true, 'loop start must emit kit-events.jsonl outside CI/test');
	const rows = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const s0 = rows.find((e) => e.kind === 'build-stage' && e.stage === 'S0');
	assert.ok(s0, 'loop start must emit an S0 build-stage row');
	assert.equal(s0.buildKey, 'live-key');
});
