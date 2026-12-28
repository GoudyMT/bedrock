// E13 (T7 slice 2, build 13; the owner's lock A, 2026-11-03): a watcher for pending work. PR 17 sat green for 7
// minutes waiting for a person, and nothing watches across threads. The watcher reads pull request state on a
// schedule, tells the owner when one turns ready, and never acts: its only program is a fixed gh read.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { main, program, readArgs, scheduleLines, verdict } from '../user/kit-tools/watch.mjs';

kitTemp.sessionRoot();
const REPO = 'someone/app';
const NOW = Date.parse('2026-11-16T12:00:00Z');
const HOUR = 3600 * 1000;

// A watch folder and fakes for the two things the watcher does outside itself: the read and the alert.
function rig(states = {}) {
	const dir = kitTemp.makeTemp('watch-');
	const reads = [];
	const alerts = [];
	const fail = new Set();
	const read = (repo, pr) => { reads.push(readArgs(repo, pr)); if (fail.has(pr)) throw new Error('gh: not signed in'); return states[pr]; };
	const alert = (text) => alerts.push(text);
	const lines = [];
	const run = (argv, at = NOW) => { lines.length = 0; const code = main(argv, { dir, read, alert, now: () => at, print: (s) => lines.push(s) }); return { code, out: lines.join('\n') }; };
	const log = () => (fs.existsSync(path.join(dir, 'watch.log')) ? fs.readFileSync(path.join(dir, 'watch.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
	return { dir, reads, alerts, fail, run, log, states };
}
const pr = (state, checks, merge = 'CLEAN') => ({ state, mergeStateStatus: merge, headRefOid: 'abcdef1234', statusCheckRollup: checks });
const done = (conclusion) => ({ status: 'COMPLETED', conclusion });

// why: guards the owner's lock A: the watcher reads, and its one read is a fixed gh command with no shell
test('the watcher reads only with the fixed gh command, and refuses a repo or number it could not pass safely', () => {
	assert.deepEqual(readArgs(REPO, 7), ['pr', 'view', '7', '--repo', REPO, '--json', 'state,mergeStateStatus,headRefOid,statusCheckRollup']);
	const r = rig({ 7: pr('OPEN', []) });
	for (const bad of [['add', 'someone/app;rm', '7'], ['add', '--repo', '7'], ['add', 'someone', '7'], ['add', REPO, '7x'], ['add', REPO, '-1'], ['add', '../x/y', '7']]) {
		const out = r.run(bad);
		assert.equal(out.code, 2, `${bad.join(' ')}: ${out.out}`);
	}
	assert.equal(r.run(['add', REPO, '7']).code, 0);
	// A hand-edited entry is refused at the pass, before any read.
	const file = path.join(r.dir, 'watch.json');
	const list = JSON.parse(fs.readFileSync(file, 'utf8'));
	list.entries.push({ ...list.entries[0], repo: 'a/b c', pr: 8 });
	fs.writeFileSync(file, JSON.stringify(list));
	r.run(['once']);
	assert.deepEqual(r.reads, [readArgs(REPO, 7)]);
	assert.ok(r.log().some((e) => e.event === 'triage' && /not a repo/.test(e.why)), JSON.stringify(r.log()));
	// The module runs no program but gh and the alert's PowerShell (a new call site shows here).
	const src = fs.readFileSync(path.resolve('user/kit-tools/watch.mjs'), 'utf8');
	assert.deepEqual(src.match(/execFileSync\([^,]+/g), ["execFileSync(program('gh')", "execFileSync(program('powershell')"]);
	assert.doesNotMatch(src, /\b(exec|spawn|spawnSync|execSync|fork)\(/);
});

// The build 13 sweep: on Windows a program in the current folder runs before PATH, so a pass started by hand inside an
// untrusted clone ran the clone's gh.exe.
// why: guards the owner's lock A: the read is the real gh, whatever folder the pass starts in
test('the watcher finds gh only in absolute PATH folders, never the current folder, and PowerShell in the system folder', () => {
	const clone = kitTemp.makeTemp('watch-clone-');
	const real = kitTemp.makeTemp('watch-bin-');
	// The host's own program name and PATH separator: CI runs this on Linux and Windows.
	const exe = process.platform === 'win32' ? 'gh.exe' : 'gh';
	const sep = process.platform === 'win32' ? ';' : ':';
	for (const d of [clone, real]) fs.writeFileSync(path.join(d, exe), '');
	const find = (pathVar) => program('gh', { pathVar, cwd: clone });
	assert.equal(find(['.', clone, real].join(sep)), path.join(real, exe));
	assert.equal(find(['sub', real].join(sep)), path.join(real, exe), 'a relative PATH folder');
	assert.throws(() => find(['.', clone].join(sep)), /not in any absolute PATH folder/);
	assert.equal(program('powershell', { platform: 'win32', systemRoot: 'C:\\Windows', pathVar: clone, cwd: clone }), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
});

// The build 13 sweep: the bounds were checked only at add, so a hand-edited list read 60 PRs every pass, forever.
// why: guards the owner's lock A: the list's size, each entry's expiry and the stop after failed reads hold at each pass
test('a hand-edited list is held to the bounds at each pass: 20 entries, the expiry limit and three failed reads', () => {
	const r = rig();
	const file = path.join(r.dir, 'watch.json');
	const entry = (pr, extra = {}) => ({ repo: REPO, pr, expires: new Date(NOW + HOUR).toISOString(), last: null, fails: 0, stopped: false, ...extra });
	fs.mkdirSync(r.dir, { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ entries: Array.from({ length: 60 }, (_, i) => entry(i + 1)) }));
	for (let i = 1; i <= 60; i++) r.states[i] = pr('OPEN', []);
	r.run(['once']);
	assert.equal(r.reads.length, 20);
	fs.writeFileSync(file, JSON.stringify({ entries: [entry(1, { expires: '9999-12-31T00:00:00Z' }), entry(2, { fails: -1000000 })] }));
	r.reads.length = 0;
	r.fail.add(2);
	for (let n = 0; n < 4; n++) r.run(['once']);
	assert.equal(r.reads.filter((a) => a[2] === '1').length, 0, 'an expiry past the limit is dropped');
	assert.equal(r.reads.filter((a) => a[2] === '2').length, 3, 'a negative failure count still stops after three');
	assert.equal(r.alerts.length, 1);
	// A log planted as a link to a file outside the folder is dropped, not written through.
	const outside = path.join(kitTemp.makeTemp('watch-out-'), 'outside.txt');
	fs.writeFileSync(outside, 'ORIGINAL');
	fs.rmSync(path.join(r.dir, 'watch.log'), { force: true });
	fs.linkSync(outside, path.join(r.dir, 'watch.log'));
	r.states[9] = pr('OPEN', []);
	r.run(['add', REPO, '9']);
	r.run(['once']);
	assert.equal(fs.readFileSync(outside, 'utf8'), 'ORIGINAL');
	assert.ok(r.log().length > 0, 'the watcher logs to its own file again');
});

// The build 13 sweep: the printed line runs in PowerShell, where a $ or a backtick in a path runs as script, and a
// quote breaks the /TR quoting.
// why: guards the owner's lock A: the schedule line the owner pastes runs one pass, and nothing else
test('the schedule line refuses a path its quoting cannot carry', () => {
	assert.equal(scheduleLines('C:/Program Files/nodejs/node.exe', 'C:/kit/.claude/kit-tools/watch.mjs', '').ok, true);
	// Every line that is not a schtasks command is a comment, and the environment's value is never printed.
	const noted = scheduleLines('C:/node.exe', 'C:/w.mjs', 'C:/x$(ni y)');
	assert.ok(noted.text.split('\n').every((l) => /^(schtasks |# )/.test(l)), noted.text);
	assert.doesNotMatch(noted.text, /ni y/);
	for (const bad of ['C:/u$(ni x)/watch.mjs', "C:/O'Brien/watch.mjs", 'C:/u`x/watch.mjs', 'C:/u"x/watch.mjs']) {
		const s = scheduleLines('C:/Program Files/nodejs/node.exe', bad, '');
		assert.equal(s.ok, false, bad);
		assert.doesNotMatch(s.text, /schtasks/);
	}
});

// why: guards E13's purpose: the owner hears when a PR turns ready, once per change, never for "still the same"
test('the watcher alerts on each change to green, failed, conflict, merged or closed, and not on pending or the same state', () => {
	const r = rig({ 7: pr('OPEN', []) });
	r.run(['add', REPO, '7']);
	const step = (state) => { r.states[7] = state; r.run(['once']); return r.alerts.length; };
	assert.equal(step(pr('OPEN', [])), 0, 'no checks yet is pending');
	assert.equal(step(pr('OPEN', [{ status: 'IN_PROGRESS' }])), 0, 'running is pending');
	assert.equal(step(pr('OPEN', [done('SUCCESS'), done('SKIPPED')])), 1);
	assert.match(r.alerts[0], /PR 7 in someone\/app: green/);
	assert.equal(step(pr('OPEN', [done('SUCCESS'), done('SKIPPED')])), 1, 'the same state twice alerts once');
	assert.equal(step(pr('OPEN', [done('SUCCESS'), done('FAILURE')])), 2);
	assert.match(r.alerts[1], /failed/);
	assert.equal(step(pr('OPEN', [done('SUCCESS')], 'DIRTY')), 3);
	assert.match(r.alerts[2], /conflict/);
	assert.equal(step(pr('MERGED', [done('SUCCESS')])), 4);
	assert.match(r.alerts[3], /merged/);
	// A merged or closed PR is finished: it leaves the list.
	assert.equal(r.run(['list']).out.includes('#7'), false, r.run(['list']).out);
	assert.equal(verdict(pr('CLOSED', [])), 'closed');
	assert.equal(verdict(pr('OPEN', [done('CANCELLED')])), 'failed');
});

// why: guards the owner's lock A, its bounds: an entry expires, the list has a size, failures stop with a triage line, and a
// kill switch stops every pass
test('the watcher drops an expired entry, caps the list, stops an entry after three failed reads, and halts on watch-off', () => {
	const r = rig({ 7: pr('OPEN', []), 8: pr('OPEN', []) });
	assert.equal(r.run(['add', REPO, '7', '--hours', '337']).code, 2, 'at most 14 days');
	assert.equal(r.run(['add', REPO, '7', '--hours', '1']).code, 0);
	r.run(['once'], NOW + 2 * HOUR);
	assert.deepEqual(r.reads, [], 'an expired entry is not read');
	assert.ok(r.log().some((e) => e.event === 'expired' && e.pr === 7));
	assert.equal(r.run(['list']).out.includes('#7'), false);

	for (let n = 1; n <= 20; n++) assert.equal(r.run(['add', REPO, String(n)]).code, 0);
	const full = r.run(['add', REPO, '21']);
	assert.equal(full.code, 1);
	assert.match(full.out, /20 entries/);
	assert.equal(r.run(['add', REPO, '7']).code, 0, 'adding a watched PR again renews it');
	for (let n = 1; n <= 20; n++) if (n !== 8) r.run(['remove', REPO, String(n)]);

	r.fail.add(8);
	r.run(['once']); r.run(['once']);
	assert.equal(r.alerts.length, 0, 'two failed reads are not yet a stop');
	r.run(['once']);
	assert.equal(r.alerts.length, 1);
	assert.match(r.alerts[0], /stopped watching PR 8 .*3 failed reads.*gh: not signed in/);
	const before = r.reads.length;
	r.run(['once']);
	assert.equal(r.reads.length, before, 'a stopped entry is not read again');

	r.fail.clear();
	r.run(['add', REPO, '8']);
	fs.writeFileSync(path.join(r.dir, 'watch-off'), '');
	r.run(['once']);
	assert.equal(r.reads.length, before, 'watch-off stops the pass before any read');
	assert.ok(r.log().some((e) => e.event === 'killed'));
});

// why: guards the owner's lock A: the schedule is the owner's opt-in act; the watcher only prints the line
test('schedule prints a PowerShell-ready Task Scheduler line for the owner and registers nothing', () => {
	const r = rig();
	const out = r.run(['schedule']);
	assert.equal(out.code, 0);
	assert.match(out.out, /^schtasks \/Create \/SC MINUTE \/MO 5 \/TN "Kit watcher" \/TR "conhost\.exe --headless '.+node(\.exe)?' '.+\/watch\.mjs' once" \/F$/m); // pin: 1 (the line the owner pastes into a shell)
	assert.match(out.out, /schtasks \/Delete \/TN "Kit watcher" \/F/);
	assert.equal(fs.readdirSync(r.dir).length, 0, 'nothing written');
	// The real command line, end to end: usage and a clean exit.
	const cli = spawnSync(process.execPath, [path.resolve('user/kit-tools/watch.mjs')], { encoding: 'utf8' });
	assert.equal(cli.status, 2);
	assert.match(cli.stdout, /usage: node .*watch\.mjs add/);
});

// why: catches watch escalation folder that is a junction (U2 refused)
test('escalate refuses a linked folder, writes the seen file past a stale tmp without following it, and alerts each act once', async () => {
	const { escalate } = await import('../user/kit-tools/watch.mjs');
	assert.equal(typeof escalate, 'function', 'watch.mjs exports escalate');
	const alerts = [];
	const pushes = [];
	const go = (dir, act) => escalate({ act, text: `red twice: ${act}` }, { dir, alert: (t) => alerts.push(t), push: (t) => pushes.push(t), now: () => NOW });

	const base = kitTemp.makeTemp('watch-link-');
	const target = path.join(base, 'target');
	fs.mkdirSync(target);
	const linked = path.join(base, 'kit-watch');
	fs.symlinkSync(target, linked, 'junction');
	assert.equal(go(linked, 'act one'), false, 'a linked watch folder is refused');
	assert.deepEqual(fs.readdirSync(target), [], 'nothing is written in the target of the link');
	const above = path.join(base, 'above');
	fs.mkdirSync(path.join(target, 'kit-watch'));
	fs.symlinkSync(target, above, 'junction');
	assert.equal(go(path.join(above, 'kit-watch'), 'act one'), false, 'a linked folder above the watch folder is refused');
	assert.deepEqual(fs.readdirSync(path.join(target, 'kit-watch')), [], 'nothing is written under a linked parent');
	assert.deepEqual([alerts.length, pushes.length], [0, 0], 'a refused folder raises no alert and no push');

	// fakes of their own for each case below, so the shared counts stay those of the shared folder's first four calls
	const fakes = (to) => ({ dir: to, alerts: [], pushes: [] });
	const send = (f, act, run = escalate) => run({ act, text: `red twice: ${act}` }, { dir: f.dir, alert: (t) => f.alerts.push(t), push: (t) => f.pushes.push(t), now: () => NOW });
	const fresh = fakes(path.join(kitTemp.makeTemp('watch-new-'), 'kit-watch'));
	assert.equal(send(fresh, 'act one'), true, 'a watch folder that does not exist yet takes the escalation');
	assert.equal(fs.existsSync(path.join(fresh.dir, 'escalations-seen.json')), true, 'and the seen file is made in it');

	const dir = kitTemp.makeTemp('watch-real-');
	const seen = () => fs.readFileSync(path.join(dir, 'escalations-seen.json'), 'utf8');
	assert.equal(go(dir, 'act one'), true, 'a real folder takes the first escalation');
	assert.deepEqual([alerts.length, pushes.length], [1, 1], 'one alert and one push');
	assert.match(seen(), /act one/);
	assert.equal(go(dir, 'act one'), false, 'the same act again is deduped');
	assert.deepEqual([alerts.length, pushes.length], [1, 1], 'no second alert');

	// a new module instance holds nothing in memory, as a new hook process does: only the seen file can dedupe
	const { escalate: again } = await import('../user/kit-tools/watch.mjs?second-instance');
	const next = fakes(dir);
	assert.equal(send(next, 'act one', again), false, 'an act the seen file holds is deduped by a new process too');
	assert.deepEqual([next.alerts.length, next.pushes.length], [0, 0], 'with no alert');
	assert.equal(send(next, 'act', again), true, 'an act that is only the start of a recorded one is a new act');
	assert.deepEqual([next.alerts.length, next.pushes.length], [1, 1], 'and alerts');

	// a .tmp planted again right after the stale one is removed: only an exclusive create refuses to write through it
	const raced = fakes(kitTemp.makeTemp('watch-race-'));
	const racedSeen = path.join(raced.dir, 'escalations-seen.json');
	const racedTmp = `${racedSeen}.tmp`;
	const bystander = path.join(raced.dir, 'bystander.txt');
	fs.writeFileSync(bystander, 'keep me');
	assert.equal(send(raced, 'act base'), true);
	fs.linkSync(bystander, racedTmp);
	const real = { rmSync: fs.rmSync, unlinkSync: fs.unlinkSync };
	let planted = 0;
	try {
		for (const name of Object.keys(real)) {
			fs[name] = (target, ...rest) => {
				real[name].call(fs, target, ...rest);
				if (path.basename(String(target)) === path.basename(racedTmp) && !fs.existsSync(racedTmp)) {
					fs.linkSync(bystander, racedTmp);
					planted++;
				}
			};
		}
		try {
			send(raced, 'act raced');
		} catch {
			// a refused write may throw or give false: what it left behind is asserted below
		}
	} finally {
		Object.assign(fs, real);
	}
	assert.equal(planted > 0, true, 'the stale tmp was removed, and the link was planted again after it');
	assert.equal(fs.readFileSync(bystander, 'utf8'), 'keep me', 'the file the planted tmp links to is not written through');
	assert.equal(fs.readFileSync(racedSeen, 'utf8').includes('act raced'), false, 'the act whose write was refused is not recorded');
	fs.rmSync(racedTmp, { force: true });
	// a rename gives the seen file a new file and leaves the old one as it was; a write in place would change both names
	const secondName = path.join(raced.dir, 'second-name.json');
	fs.linkSync(racedSeen, secondName);
	const old = fs.readFileSync(secondName, 'utf8');
	send(raced, 'act after');
	assert.equal(fs.readFileSync(secondName, 'utf8'), old, 'the old seen file is replaced, never written in place');
	assert.match(fs.readFileSync(racedSeen, 'utf8'), /act after/, 'and the new one holds the act');

	// a stale .tmp that is a hard link to another file: writing through it would change that file
	const victim = path.join(base, 'victim.txt');
	fs.writeFileSync(victim, 'keep me');
	fs.linkSync(victim, path.join(dir, 'escalations-seen.json.tmp'));
	assert.equal(go(dir, 'act two'), true, 'another act is escalated past a stale tmp');
	assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me', 'the file the stale tmp linked to is unchanged');
	assert.equal(fs.existsSync(path.join(dir, 'escalations-seen.json.tmp')), false, 'the tmp name is renamed away');
	assert.match(seen(), /act one/, 'the earlier act stays recorded');
	assert.match(seen(), /act two/);

	fs.writeFileSync(path.join(dir, 'watch-off'), '');
	assert.equal(go(dir, 'act three'), false, 'watch-off raises nothing');
	assert.deepEqual([alerts.length, pushes.length], [2, 2], 'no alert and no push under watch-off');
	assert.match(seen(), /act three/, 'the act is still recorded');
	assert.match(fs.readFileSync(path.join(dir, 'watch.log'), 'utf8'), /act three/, 'and logged');
});

// why: catches alert text with control characters (U2 stripped)
test('control characters become a space in the alert, the push and the log, from escalate and from a choice', async () => {
	const { escalate } = await import('../user/kit-tools/watch.mjs');
	assert.equal(typeof escalate, 'function', 'watch.mjs exports escalate');
	const codes = [...Array(0x20).keys(), ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i), 0x2028, 0x2029];
	const dirty = String.fromCharCode(...codes);
	const banned = new Set(codes);
	const clean = (s) => ![...String(s)].some((c) => banned.has(c.charCodeAt(0)));
	const judge = (what, alerts, pushes, dir) => {
		assert.deepEqual([alerts.length, pushes.length], [1, 1], `${what}: one alert and one push`);
		for (const [kind, text] of [['alert', alerts[0]], ['push', pushes[0]]]) {
			assert.equal(clean(text), true, `${what}: the ${kind} holds no control character: ${JSON.stringify(text)}`);
			assert.match(text, /plain words/, `${what}: the ${kind} keeps its ordinary text`);
		}
		const file = path.join(dir, 'watch.log');
		const rows = (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
		if (what === 'choice') assert.equal(rows.length, 1, 'the choice is logged');
		const values = rows.flatMap((r) => Object.values(r)).filter((v) => typeof v === 'string');
		assert.deepEqual(values.filter((v) => !clean(v)), [], `${what}: no logged text holds a control character`);
	};

	const one = { dir: kitTemp.makeTemp('watch-ctl-'), alerts: [], pushes: [] };
	const sent = escalate({ act: 'act ctl', text: `plain words red${String.fromCharCode(7)}twice ${dirty} end` }, { dir: one.dir, alert: (t) => one.alerts.push(t), push: (t) => one.pushes.push(t), now: () => NOW });
	assert.equal(sent, true);
	judge('escalate', one.alerts, one.pushes, one.dir);
	assert.match(one.alerts[0], /red twice/, 'a control character becomes a space, so words stay apart');

	const two = { dir: kitTemp.makeTemp('watch-ctl-choice-'), alerts: [], pushes: [] };
	const code = main(['choice', `act${dirty}x`, '--question', `plain words red${String.fromCharCode(7)}twice ${dirty}?`, '--recommended', `yes${dirty}please`], { dir: two.dir, alert: (t) => two.alerts.push(t), push: (t) => two.pushes.push(t), now: () => NOW, print: () => {} });
	assert.equal(code, 0);
	judge('choice', two.alerts, two.pushes, two.dir);
	for (const text of [two.alerts[0], two.pushes[0]]) assert.match(text, /red twice/, 'in a choice too, a control character becomes a space');

	const logged = (dir) => fs.readFileSync(path.join(dir, 'watch.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	const strings = (rows) => rows.flatMap((r) => Object.values(r)).filter((v) => typeof v === 'string');

	// under watch-off the text is only logged, and it is cleaned there too
	const off = { dir: kitTemp.makeTemp('watch-ctl-off-'), alerts: [], pushes: [] };
	fs.writeFileSync(path.join(off.dir, 'watch-off'), '');
	assert.equal(escalate({ act: 'act off', text: `plain words ${dirty} end` }, { dir: off.dir, alert: (t) => off.alerts.push(t), push: (t) => off.pushes.push(t), now: () => NOW }), false);
	assert.equal(strings(logged(off.dir)).some((v) => v.includes('plain words')), true, 'the text is logged under watch-off');
	assert.deepEqual(strings(logged(off.dir)).filter((v) => !clean(v)), [], 'with no control character');
	assert.deepEqual([off.alerts.length, off.pushes.length], [0, 0], 'and no alert and no push');

	// main()'s other alert: a watch stopped by 3 failed reads carries the read's error text
	const stopped = { dir: kitTemp.makeTemp('watch-ctl-stop-'), alerts: [], pushes: [] };
	const lineDirty = dirty.split('\n').join('');
	const deps = { dir: stopped.dir, read: () => { throw new Error(`plain words red${String.fromCharCode(7)}twice ${lineDirty} end`); }, alert: (t) => stopped.alerts.push(t), push: (t) => stopped.pushes.push(t), now: () => NOW, print: () => {} };
	assert.equal(main(['add', REPO, '7'], deps), 0);
	for (let pass = 0; pass < 3; pass++) assert.equal(main(['once'], deps), 0);
	assert.equal(stopped.alerts.length, 1, 'one stop alert');
	assert.equal(clean(stopped.alerts[0]), true, `the stop alert holds no control character: ${JSON.stringify(stopped.alerts[0])}`);
	assert.match(stopped.alerts[0], /plain words red twice/, 'and keeps the error text, with a space for the control character');
	assert.deepEqual(stopped.pushes.filter((t) => !clean(t)), [], 'no push holds a control character');
	const triage = logged(stopped.dir).filter((r) => r.event === 'triage');
	assert.equal(triage.length, 3, 'each failed read is logged');
	assert.deepEqual(strings(triage).filter((v) => !clean(v)), [], 'no triage text holds a control character');

	// deliver is what the CI hook starts: both ways out are injected here, so nothing reaches the desktop or a phone
	const given = { dir: kitTemp.makeTemp('watch-ctl-deliver-'), alerts: [], pushes: [] };
	const out = { dir: given.dir, alert: (t) => given.alerts.push(t), push: (t) => given.pushes.push(t), now: () => NOW, print: () => {} };
	const spaced = `plain words ${' '.repeat(codes.length)} end`;
	assert.equal(main(['deliver', `plain words ${dirty} end`], out), 0);
	assert.deepEqual(given.alerts, [spaced], 'deliver raises the alert once, each control character a space');
	assert.deepEqual(given.pushes, [spaced], 'deliver sends the phone push once, each control character a space');
	assert.equal(main(['deliver'], out), 2, 'deliver with no text is a usage error');
	assert.deepEqual([given.alerts.length, given.pushes.length], [1, 1], 'and it sends nothing');
});

// why: guards rule:outward-acts - catches a config that ships no plugin repo, or one the watcher could not pass to gh
test('EVT-0289 SPOF-10 kit.config.json names pluginRepo, and the watcher accepts it as a repo', () => {
	const { pluginRepo } = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8'));
	assert.equal(typeof pluginRepo, 'string', 'kit.config.json holds pluginRepo');
	const r = rig();
	const out = r.run(['add', pluginRepo, '1']);
	assert.equal(out.code, 0, out.out);
});

// why: catches PR text run as AppleScript or read as an option, and a missing notifier crashing the pass
test('EVT-0289 SPOF-18 notifyCommand passes the text as one argument on macOS and Linux, and is null with no notifier', async () => {
	const { notifyCommand } = await import('../user/kit-tools/watch.mjs');
	assert.equal(typeof notifyCommand, 'function', 'watch.mjs exports notifyCommand');
	const text = '-u critical" & do shell script "id';
	const find = (name) => `/usr/bin/${name}`;
	const mac = notifyCommand(text, { platform: 'darwin', find });
	assert.equal(mac.file, '/usr/bin/osascript');
	assert.equal(mac.args.at(-1), text);
	assert.ok(!mac.args.slice(0, -1).some((a) => a.includes(text)), 'the text is never part of the script');
	const linux = notifyCommand(text, { platform: 'linux', find });
	assert.equal(linux.file, '/usr/bin/notify-send');
	assert.equal(linux.args.at(-1), text);
	assert.ok(linux.args.includes('--') && linux.args.indexOf('--') < linux.args.length - 1, 'options end before the text');
	const none = () => { throw new Error('not found'); };
	assert.equal(notifyCommand(text, { platform: 'linux', find: none }), null);
});

// why: guards rule:outward-acts (U9 #207-P1/#208 Seam 3: opt-in cooldownMs/groupKey skips on watch-off/KIT_NO_DASHBOARD=1/CI/test while keeping permanent-once, deliver CLI, and linkedPath intact)
test('U9 escalate supports opt-in cooldownMs and groupKey, skips on watch-off/KIT_NO_DASHBOARD/CI/test, and keeps permanent-once and linkedPath intact', async () => {
	const { escalate } = await import('../user/kit-tools/watch.mjs');
	const dir = kitTemp.makeTemp('watch-cooldown-');
	let nowMs = NOW;
	const alerts = [];
	const pushes = [];
	const deps = { dir, alert: (t) => alerts.push(t), push: (t) => pushes.push(t), now: () => nowMs, env: {} };

	// First cooldown alert fires; second within window for same groupKey is suppressed; after window fires again
	assert.equal(escalate({ act: 'cd-1', groupKey: 'grp-a', cooldownMs: 5000, text: 'first' }, deps), true);
	nowMs += 2000;
	assert.equal(escalate({ act: 'cd-2', groupKey: 'grp-a', cooldownMs: 5000, text: 'suppressed' }, deps), false);
	// Different groupKey fires independently
	assert.equal(escalate({ act: 'cd-other', groupKey: 'grp-b', cooldownMs: 5000, text: 'other-group' }, deps), true);
	nowMs += 3000;
	// Exactly at 5000ms boundary for grp-a, cooldown has elapsed (same act or new act both allowed)
	assert.equal(escalate({ act: 'cd-1', groupKey: 'grp-a', cooldownMs: 5000, text: 'after-window' }, deps), true);
	assert.deepEqual(alerts, ['first', 'other-group', 'after-window']);
	assert.equal(pushes.length, 3);

	// Missing groupKey defaults to act
	nowMs += 10000;
	assert.equal(escalate({ act: 'solo-cd', cooldownMs: 4000, text: 'solo-1' }, deps), true);
	nowMs += 1000;
	assert.equal(escalate({ act: 'solo-cd', cooldownMs: 4000, text: 'solo-2' }, deps), false);
	nowMs += 3500;
	assert.equal(escalate({ act: 'solo-cd', cooldownMs: 4000, text: 'solo-3' }, deps), true);
	assert.equal(alerts.length, 5);

	// Skip env gates: KIT_NO_DASHBOARD=1, CI, GITHUB_ACTIONS, NODE_TEST_CONTEXT
	nowMs += 10000;
	for (const skipEnv of [{ KIT_NO_DASHBOARD: '1' }, { CI: 'true' }, { GITHUB_ACTIONS: 'true' }, { NODE_TEST_CONTEXT: 'child-v8' }]) {
		assert.equal(
			escalate({ act: 'cd-skip', groupKey: 'grp-skip', cooldownMs: 5000, text: 'skipped' }, { ...deps, env: skipEnv }),
			false,
			`cooldown escalate must skip under ${JSON.stringify(skipEnv)}`,
		);
	}
	assert.equal(alerts.length, 5);

	// Prototype pollution keys rejected safely
	for (const badKey of ['__proto__', 'constructor', 'prototype']) {
		assert.equal(escalate({ act: 'cd-proto', groupKey: badKey, cooldownMs: 5000, text: 'bad' }, deps), false);
	}
	assert.equal(alerts.length, 5);

	// Permanent-once default still works without cooldownMs even when env has NODE_TEST_CONTEXT
	assert.equal(escalate({ act: 'perm-1', text: 'once-only' }, { ...deps, env: { NODE_TEST_CONTEXT: '1' } }), true);
	assert.equal(escalate({ act: 'perm-1', text: 'once-only' }, { ...deps, env: { NODE_TEST_CONTEXT: '1' } }), false);
	assert.equal(alerts.length, 6);

	// watch-off suppresses cooldown alerts and logs alerted:false
	nowMs += 10000;
	fs.writeFileSync(path.join(dir, 'watch-off'), '');
	assert.equal(escalate({ act: 'cd-off', groupKey: 'grp-off', cooldownMs: 5000, text: 'muted' }, deps), false);
	assert.equal(alerts.length, 6);
	const logRows = fs.readFileSync(path.join(dir, 'watch.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const lastLog = logRows[logRows.length - 1];
	assert.equal(lastLog.act, 'cd-off');
	assert.equal(lastLog.groupKey, 'grp-off');
	assert.equal(lastLog.alerted, false);

	// linkedPath junction guard blocks cooldown mode with 0 writes to link target
	const base = kitTemp.makeTemp('watch-cd-link-');
	const target = path.join(base, 'target');
	fs.mkdirSync(target);
	const linked = path.join(base, 'linked-watch');
	fs.symlinkSync(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
	assert.equal(escalate({ act: 'cd-link', groupKey: 'grp-link', cooldownMs: 5000, text: 'blocked' }, { ...deps, dir: linked }), false);
	assert.deepEqual(fs.readdirSync(target), [], 'no files written through linked watch folder');
});
