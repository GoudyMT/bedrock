#!/usr/bin/env node
// The watcher for pending work (E13; T7 slice 2, build 13; the owner's lock A, 2026-11-03). Nothing watched across
// threads: PR 17 sat green for 7 minutes waiting for a person. This script reads pull request state on a schedule and
// tells the owner when one turns ready. It never acts: its only program is one fixed gh read, run with an argument
// list and no shell, and the alert. It lives in the Claude folder, so one watcher serves every project.
//
// Usage:
//   node watch.mjs add <owner/repo> <pr> [--hours <n>]   watch a PR (48 hours by default, 336 at most; again renews it)
//   node watch.mjs remove <owner/repo> <pr> | list
//   node watch.mjs once                                   one pass: what the schedule runs
//   node watch.mjs schedule                               prints the Task Scheduler lines; the owner runs them
//   node watch.mjs choice <act> --question <text> [--recommended <text>] [--non-undoable]
//                                                         tells the owner a choice waits for their answer
//
// Phone push (K421): when the watch folder holds push.json ({ "url": "https://..." }), each ready, failed or
// conflicting PR and each choice is also POSTed there as plain text, best effort.
//
// Bounds (lock A): at most 20 entries; each expires; three failed reads in a row stop an entry with a triage line and
// one alert; a file named watch-off in the watch folder stops every pass before any read. The schedule is registered
// only by the owner, never by install. It runs outside Claude Code, so its guard hooks never see it: the read-only
// promise is this file's, and a test fails on any other program.
//
// Folder: <Claude folder>/kit-watch (watch.json, watch.log, watch-off). Exit 0 done, 1 refused, 2 a usage error.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIELDS = 'state,mergeStateStatus,headRefOid,statusCheckRollup';
const MAX_ENTRIES = 20;
const MAX_HOURS = 336;
const STOP_AFTER = 3;
const HOUR = 3600 * 1000;
const PUSH_TIMEOUT_MS = 10000;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const SELF = fileURLToPath(import.meta.url);
const posix = (p) => p.split(path.sep).join('/');

/** The one read the watcher runs: gh's argument list for a PR, fixed fields, no shell. */
export const readArgs = (repo, pr) => ['pr', 'view', String(pr), '--repo', repo, '--json', FIELDS];
const validRepo = (r) => typeof r === 'string' && REPO.test(r) && !r.split('/').some((p) => p === '.' || p === '..');
const validPr = (n) => Number.isInteger(n) && n > 0;

// What each alert says: a plain sentence that names its state, never a bare status.
const SAYS = {
	green: 'every check passed and it waits for your merge decision',
	failed: 'a check failed and it needs a fix before it can merge',
	conflict: 'it has a merge conflict with its base branch and needs a rebase',
	merged: 'it was merged and is no longer watched',
	closed: 'it was closed without a merge and is no longer watched',
};

/** pending, green, failed, conflict, merged or closed: what the owner would want to know. */
export function verdict(p) {
	if (p.state === 'MERGED') return 'merged';
	if (p.state !== 'OPEN') return 'closed';
	if (p.mergeStateStatus === 'DIRTY') return 'conflict';
	const checks = Array.isArray(p.statusCheckRollup) ? p.statusCheckRollup : [];
	if (!checks.length || checks.some((c) => (c.status || 'COMPLETED') !== 'COMPLETED')) return 'pending';
	return checks.every((c) => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion || c.state)) ? 'green' : 'failed';
}

/**
 * A program by its full path, never by a bare name: on Windows a program in the current folder runs before PATH, so a
 * pass started by hand inside an untrusted clone ran that clone's gh.exe (the build 13 sweep). Only absolute PATH
 * folders count, the current folder never; PowerShell comes from the system folder.
 */
export function program(name, { pathVar = process.env.PATH, cwd = process.cwd(), platform = process.platform, systemRoot = process.env.SystemRoot } = {}) {
	if (platform === 'win32' && name === 'powershell') return path.win32.join(systemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	const file = platform === 'win32' ? `${name}.exe` : name;
	for (const d of String(pathVar || '').split(platform === 'win32' ? ';' : ':')) {
		if (!d || !path.isAbsolute(d) || path.resolve(d).toLowerCase() === path.resolve(cwd).toLowerCase()) continue;
		const p = path.join(d, file);
		if (fs.existsSync(p)) return p;
	}
	throw new Error(`${name} is not in any absolute PATH folder`);
}

function ghRead(repo, pr) {
	return JSON.parse(execFileSync(program('gh'), readArgs(repo, pr), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, windowsHide: true }));
}

/**
 * The desktop alert command of a platform; the text is always its own last argument, never part of a script or an option.
 *
 * Args:
 *     text: what the alert says
 *     opts.platform: the platform to answer for
 *     opts.find: (name) -> full path of the program, throwing when there is none
 *
 * Returns:
 *     { file, args }, or null when there is no notifier (the log is then the alert).
 */
export function notifyCommand(text, { platform = process.platform, find = program } = {}) {
	const [name, args] = platform === 'win32' ? ['powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(path.dirname(SELF), 'watch-toast.ps1'), 'Kit watcher', text]]
		: platform === 'darwin' ? ['osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Kit watcher"', '-e', 'end run', '--', text]]
			: platform === 'linux' ? ['notify-send', ['--', 'Kit watcher', text]] : [null, []];
	if (!name) return null;
	try { return { file: find(name), args }; } catch { return null; }
}

function toast(text) {
	const c = notifyCommand(text);
	if (!c) return;
	if (process.platform === 'win32') execFileSync(program('powershell'), c.args, { stdio: 'ignore', timeout: 30000, windowsHide: true });
	else execFile(c.file, c.args, { timeout: 30000, windowsHide: true }, () => {});
}

// Whether the folder or any folder above it is a link or a junction; a part not made yet is none. macOS keeps /var,
// /tmp and /etc as the system's own links into /private.
function linkedPath(dir) {
	for (let cur = path.resolve(dir); ; cur = path.dirname(cur)) {
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (st && st.isSymbolicLink() && !(process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(cur))) return true;
		if (path.dirname(cur) === cur) return false;
	}
}

// Text from a PR, a CI item or a failed read reaches a toast, a phone and the log: each control character is a space.
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');

// A log that is a link (a hard link or a symlink planted in the folder) is dropped, not followed: the watcher writes
// inside its own folder only (the build 13 sweep).
function logLine(dir, now, o) {
	fs.mkdirSync(dir, { recursive: true });
	const at = path.join(dir, 'watch.log');
	try { const st = fs.lstatSync(at); if (st.isSymbolicLink() || st.nlink > 1 || !st.isFile()) fs.rmSync(at, { force: true }); } catch { /* none yet */ }
	const row = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? clean(v) : v]));
	fs.appendFileSync(at, JSON.stringify({ at: new Date(now()).toISOString(), ...row }) + '\n');
}

// The phone push: nothing without a plain push.json (no symlink or hard link, no linked folder above it) naming an
// https URL. A push that fails says nothing, since the log and the desktop alert stand; the timeout keeps a server
// that never answers from holding the process open.
function phonePush(dir, text) {
	try {
		const file = path.join(dir, 'push.json');
		if (linkedPath(dir)) return;
		const st = fs.lstatSync(file);
		if (!(st.isFile() && !st.isSymbolicLink() && st.nlink === 1)) return;
		const { url } = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (typeof url !== 'string' || !url.startsWith('https://')) return;
		const req = https.request(url, { method: 'POST', headers: { 'content-type': 'text/plain; charset=utf-8' } }, (res) => res.resume());
		req.on('error', () => {});
		req.setTimeout(PUSH_TIMEOUT_MS, () => req.destroy());
		req.end(text);
	} catch { /* no push.json, or one that cannot be read or used */ }
}

// The Claude folder the watcher and the CI hook share: an absolute KIT_CLAUDE_HOME, else an absolute
// CLAUDE_CONFIG_DIR, else the user's own. A relative value would put the watch folder wherever the command runs (the
// build 13 sweep).
function home() {
	const set = [process.env.KIT_CLAUDE_HOME, process.env.CLAUDE_CONFIG_DIR].find((v) => v && path.isAbsolute(v));
	return set || path.join(os.homedir(), '.claude');
}

/**
 * Tells the owner once that an item waits for them (K437), or rate-limited by groupKey when opt-in cooldownMs > 0 is given.
 *
 * Args:
 *     item: { act, text, groupKey, cooldownMs } - act names the item once and for all (permanent-once default);
 *           opt-in cooldownMs > 0 groups notifications by groupKey (defaulting to act) and skips on
 *           watch-off / KIT_NO_DASHBOARD=1 / CI / test environments.
 *     deps: { dir, alert, push, now, env } - the watch folder, ways out, clock, and env tests inject
 *
 * Returns:
 *     true when it alerted. false for an act already raised (or inside cooldown), for a watch folder that is or sits
 *     under a link (nothing is written there), when skipped by CI/test/KIT_NO_DASHBOARD=1 in cooldown mode, and under
 *     watch-off, where the act is still recorded and logged. A failed write throws.
 */
export function escalate({ act, text, groupKey, cooldownMs }, { dir = path.join(home(), 'kit-watch'), alert = toast, push = (t) => phonePush(dir, t), now = Date.now, env = process.env } = {}) {
	if (linkedPath(dir)) return false;
	const useCooldown = typeof cooldownMs === 'number' && Number.isFinite(cooldownMs) && cooldownMs > 0;
	if (useCooldown && env && (env.KIT_NO_DASHBOARD === '1' || env.CI || env.GITHUB_ACTIONS || env.NODE_TEST_CONTEXT)) return false;
	const cKey = useCooldown ? String(groupKey || act) : null;
	if (useCooldown && (!cKey || cKey === '__proto__' || cKey === 'constructor' || cKey === 'prototype')) return false;
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'escalations-seen.json');
	let acts = [];
	const cooldowns = Object.create(null);
	try {
		const held = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (Array.isArray(held.acts)) acts = held.acts;
		if (held && typeof held.cooldowns === 'object' && held.cooldowns !== null && !Array.isArray(held.cooldowns)) {
			for (const [k, v] of Object.entries(held.cooldowns)) {
				if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
				if (Number.isFinite(Number(v))) cooldowns[k] = Number(v);
			}
		}
	} catch (e) {
		// None yet, or one that is not JSON: it is written anew, at the cost of one repeated alert.
		if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
	}
	const ts = now();
	if (useCooldown) {
		const prev = Object.hasOwn(cooldowns, cKey) ? cooldowns[cKey] : NaN;
		if (Number.isFinite(prev) && ts - prev < cooldownMs) return false;
		cooldowns[cKey] = ts;
	} else if (acts.includes(act)) {
		return false;
	}
	const nextActs = acts.includes(act) ? acts : [...acts, act];
	// The new file is made under a name of its own, by an exclusive create, then renamed over the old one: nothing is
	// written through a link planted at either name.
	const tmp = `${file}.tmp`;
	fs.rmSync(tmp, { force: true });
	const payload = Object.keys(cooldowns).length ? { acts: nextActs, cooldowns } : { acts: nextActs };
	fs.writeFileSync(tmp, JSON.stringify(payload), { flag: 'wx' });
	fs.renameSync(tmp, file);
	const off = fs.existsSync(path.join(dir, 'watch-off'));
	logLine(dir, now, { event: 'owner-ask', act, ...(cKey ? { groupKey: cKey, cooldownMs } : {}), text, alerted: !off });
	if (off) return false;
	const said = clean(text);
	for (const send of [alert, push]) {
		try { send(said); } catch { /* one way out failing must not stop the other */ }
	}
	return true;
}

/** The Task Scheduler lines, or a refusal for a path the quoting cannot carry ($, a backtick or a quote). */
export function scheduleLines(node, script, configDir = process.env.CLAUDE_CONFIG_DIR) {
	const bad = [node, script].find((p) => !/^[A-Za-z0-9 _.:/\\()-]+$/.test(p));
	if (bad) return { ok: false, text: `watch: ${bad} holds a character the schedule line cannot quote safely (a $, a backtick or a quote); move the kit or node to a plain path first. Nothing printed to run.` };
	const lines = [`schtasks /Create /SC MINUTE /MO 5 /TN "Kit watcher" /TR "conhost.exe --headless '${node}' '${script}' once" /F`,
		'# Runs every 5 minutes while you are logged on; it only reads PRs you added and shows a desktop alert. To stop it:',
		'schtasks /Delete /TN "Kit watcher" /F'];
	// A note, never a value: the printout is pasted into a shell, so nothing from the environment goes in it.
	if (configDir) lines.push('# CLAUDE_CONFIG_DIR is set in this shell: the task reads it only if it is set for your account, not just this shell.');
	return { ok: true, text: lines.join('\n') };
}

/** The command line, with the read, the alert, the phone push, the clock and the folder injectable for tests. */
export function main(argv, { dir = path.join(home(), 'kit-watch'), read = ghRead, alert = toast, push = (t) => phonePush(dir, t), now = Date.now, print = (s) => process.stdout.write(`${s}\n`) } = {}) {
	const [cmd, ...rest] = argv;
	const file = path.join(dir, 'watch.json');
	const load = () => { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(j.entries) ? j.entries : []; } catch { return []; } };
	const save = (entries) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify({ entries }, null, 1)); fs.renameSync(`${file}.tmp`, file); };
	const log = (o) => logLine(dir, now, o);
	// A desktop alert that fails (a machine with no screen) must not stop the pass or the phone push.
	const safeAlert = (t) => { try { alert(clean(t)); } catch { /* desktop toast failed; log and phone push stand */ } };
	// What a hand-edited entry carries goes into the log cut short.
	const shown = (v) => JSON.stringify(v ?? null).slice(0, 120);
	const usage = () => { print(`usage: node ${posix(SELF)} add <owner/repo> <pr> [--hours <n>] | remove <owner/repo> <pr> | list | once | schedule | choice <act> --question <text> [--recommended <text>] [--non-undoable]`); return 2; };
	const target = () => {
		const [repo, n] = rest;
		const pr = /^\d+$/.test(String(n)) ? Number(n) : NaN;
		return validRepo(repo) && validPr(pr) ? { repo, pr } : null;
	};

	if (cmd === 'add') {
		const t = target();
		const i = rest.indexOf('--hours');
		const hours = i >= 0 ? Number(rest[i + 1]) : 48;
		if (!t || !Number.isFinite(hours) || hours <= 0 || hours > MAX_HOURS) { print(`watch: needs <owner/repo> <pr number> and at most ${MAX_HOURS} hours.`); return usage(); }
		const entries = load().filter((e) => !(e.repo === t.repo && e.pr === t.pr));
		if (entries.length >= MAX_ENTRIES) { print(`watch: the list holds ${MAX_ENTRIES} entries, its limit; remove one first. Nothing written.`); return 1; }
		entries.push({ ...t, expires: new Date(now() + hours * HOUR).toISOString(), last: null, fails: 0, stopped: false });
		save(entries);
		print(`watch: PR ${t.pr} in ${t.repo} until ${entries[entries.length - 1].expires}.`);
		return 0;
	}
	if (cmd === 'remove') {
		const t = target();
		if (!t) return usage();
		save(load().filter((e) => !(e.repo === t.repo && e.pr === t.pr)));
		print(`watch: PR ${t.pr} in ${t.repo} removed.`);
		return 0;
	}
	if (cmd === 'list') {
		const entries = load();
		print(entries.length ? entries.map((e) => `${e.repo}#${e.pr}  ${e.stopped ? 'stopped' : e.last || 'not read yet'}  until ${e.expires}`).join('\n') : 'watch: nothing is watched.');
		return 0;
	}
	if (cmd === 'once') {
		if (fs.existsSync(path.join(dir, 'watch-off'))) { log({ event: 'killed' }); return 0; }
		const keep = [];
		// The bounds hold at the pass too, not only at add: watch.json is a plain file, so a hand-edited list past the
		// cap, an expiry past the limit or a negative failure count is cut back here (the build 13 sweep).
		const all = load();
		if (all.length > MAX_ENTRIES) log({ event: 'triage', why: `the list holds ${all.length} entries; only the first ${MAX_ENTRIES} are read and kept` });
		for (const e of all.slice(0, MAX_ENTRIES)) {
			const expires = Date.parse(e && e.expires);
			if (!e || !Number.isFinite(expires) || expires <= now()) { log({ event: 'expired', repo: validRepo(e && e.repo) ? e.repo : shown(e && e.repo), pr: validPr(e && e.pr) ? e.pr : shown(e && e.pr) }); continue; }
			if (expires > now() + MAX_HOURS * HOUR) { log({ event: 'triage', why: `an expiry past ${MAX_HOURS} hours: ${shown([e.repo, e.pr, e.expires])}; dropped` }); continue; }
			if (!validRepo(e.repo) || !validPr(e.pr)) { log({ event: 'triage', why: `not a repo and PR number the watcher can read safely: ${shown([e.repo, e.pr])}` }); continue; }
			e.fails = Number.isInteger(e.fails) && e.fails > 0 ? e.fails : 0;
			e.stopped = e.stopped === true || e.fails >= STOP_AFTER;
			if (e.stopped) { keep.push(e); continue; }
			let p;
			try { p = read(e.repo, e.pr); } catch (err) {
				const why = String((err && (err.stderr || err.message)) || err).trim().split('\n')[0].slice(0, 200);
				e.fails = (e.fails || 0) + 1;
				log({ event: 'triage', repo: e.repo, pr: e.pr, fails: e.fails, why });
				if (e.fails >= STOP_AFTER) {
					e.stopped = true;
					safeAlert(`Kit watcher stopped watching PR ${e.pr} in ${e.repo} after ${STOP_AFTER} failed reads: ${why}`);
				}
				keep.push(e);
				continue;
			}
			e.fails = 0;
			const v = verdict(p || {});
			if (v !== e.last) {
				log({ event: 'change', repo: e.repo, pr: e.pr, was: e.last, now: v, head: String((p && p.headRefOid) || '').slice(0, 7) });
				if (v !== 'pending') safeAlert(`PR ${e.pr} in ${e.repo}: ${v}, ${SAYS[v] || 'its state changed'}`);
				if (v === 'green' || v === 'failed' || v === 'conflict') push(`Pull request ${e.pr} in ${e.repo} is ${v}: ${SAYS[v]}.`);
				e.last = v;
			} else log({ event: 'same', repo: e.repo, pr: e.pr, now: v });
			if (v !== 'merged' && v !== 'closed') keep.push(e);
		}
		save(keep);
		return 0;
	}
	if (cmd === 'choice') {
		const [act] = rest;
		const valueOf = (flag) => { const i = rest.indexOf(flag, 1); const v = i >= 0 ? rest[i + 1] : undefined; return v && !v.startsWith('--') ? v : ''; };
		const question = valueOf('--question');
		if (!act || act.startsWith('--') || !question) return usage();
		const recommended = valueOf('--recommended');
		const nonUndoable = rest.includes('--non-undoable');
		log({ event: 'choice', act, question, recommended: recommended || null, nonUndoable });
		const msg = clean(nonUndoable
			? `This step cannot be undone, so work waits on hold for your answer to \`${act}\`. The question: ${question}${recommended ? ` The recommended option: ${recommended}.` : ''}`
			: `A choice waits for your answer to \`${act}\`. The question: ${question} Work continues ${recommended ? `with the recommended option: ${recommended}.` : 'while it waits.'}`);
		print(msg);
		safeAlert(msg);
		push(msg);
		return 0;
	}
	// What the CI hook starts as a process of its own: one toast, and the phone push the watch folder names. Nothing is
	// read or kept.
	if (cmd === 'deliver') {
		const [text] = rest;
		if (!text) return usage();
		safeAlert(text);
		push(clean(text));
		return 0;
	}
	if (cmd === 'schedule') {
		// Both paths in single quotes inside /TR: schtasks turns them into double quotes, so a path with spaces holds.
		// conhost --headless runs node with no console window, so a pass every 5 minutes does not flash one.
		const s = scheduleLines(posix(process.execPath), posix(SELF));
		print(s.text);
		return s.ok ? 0 : 1;
	}
	return usage();
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) process.exitCode = main(process.argv.slice(2));
