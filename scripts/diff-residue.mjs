#!/usr/bin/env node
// The residue report (Intake #1 Row 2, DRA-SubHunk): code a branch added that no test needs. The production lines the
// branch added (base...HEAD) are split into sub-hunks, each run of added lines in one file; each sub-hunk is reverted
// alone in a scratch clone of HEAD, and the map's tests that reach it run there. A sub-hunk whose tests all still pass is
// named residue: the tests would pass without it. A revert that no longer parses is skipped, never named.
//   node scripts/diff-residue.mjs --base <ref>
// Diagnostic only: it never reverts anything in the repo and exits 0 whatever it finds (the dropped blind auto-prune
// reverted a needed path-guard line), so a person reads each residue line and decides. Exit 2 on a usage error: no
// --base, or a --base that starts with a dash, which git would read as an option.
// Needs tests/.map.json (node scripts/test-run.mjs --map); a map of another commit is translated to HEAD's lines.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { runTests } from './mutation-check.mjs';
import { translateMap } from './flip-plan.mjs';

const { makeTemp, removeTemp } = kitTemp;
const RUN_TIMEOUT_MS = 120000;
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
// The same test-file test mutation-check uses: a test's own lines are not the change's code to judge.
const isTest = (f) => /(^|\/)tests?\/|\.test\.[cm]?js$/.test(f);
const JS = /\.[cm]?js$/;

// Each -U0 hunk that adds lines: its file, its HEAD-side run of added lines and the base lines it replaced.
function addedHunks(diff) {
	const out = [];
	let file = null;
	let cur = null;
	let inHeader = true;
	for (const l of diff.split('\n')) {
		if (l.startsWith('diff --git ')) { file = null; cur = null; inHeader = true; continue; }
		if (inHeader && l.startsWith('+++ ')) { file = l === '+++ /dev/null' ? null : l.slice(6).replace(/\t$/, ''); continue; }
		if (inHeader && l.startsWith('--- ')) continue;
		const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
		if (m) {
			inHeader = false;
			const count = Number(m[2] ?? 1);
			cur = file !== null && count > 0 ? { file, start: Number(m[1]), end: Number(m[1]) + count - 1, removed: [] } : null;
			if (cur) out.push(cur);
		} else if (!inHeader && cur && l.startsWith('-')) cur.removed.push(l.slice(1));
	}
	return out;
}

/**
 * The sub-hunks of a -U0 diff: each contiguous run of added lines, per file, by its HEAD-side line numbers.
 *
 * Args:
 *     diff: git diff -U0 text with a/ and b/ prefixes
 *
 * Returns:
 *     [{ file, start, end }] in diff order
 */
export function subHunks(diff) {
	return addedHunks(diff).map(({ file, start, end }) => ({ file, start, end }));
}

// Whether a file's text parses: a CommonJS or plain script through vm.Script, an ES module through node --check.
function parses(file, text) {
	if (!file.endsWith('.mjs')) {
		try { new vm.Script(text, { filename: file }); return true; } catch { return false; }
	}
	const dir = makeTemp('diff-residue-parse-');
	try {
		fs.writeFileSync(path.join(dir, 'check.mjs'), text);
		return spawnSync(process.execPath, ['--check', path.join(dir, 'check.mjs')], { encoding: 'utf8' }).status === 0;
	} finally {
		removeTemp(dir);
	}
}

async function main(argv) {
	const at = argv.indexOf('--base');
	const base = at >= 0 ? argv[at + 1] : undefined;
	if (typeof base !== 'string' || base === '' || base.startsWith('-')) {
		process.stderr.write('diff-residue: usage: node scripts/diff-residue.mjs --base <ref> (a ref cannot start with a dash)\n');
		return 2;
	}
	const say = (s) => process.stdout.write(`${s}\n`);
	const top = git(process.cwd(), 'rev-parse', '--show-toplevel');
	if (top.status !== 0) { say('note: not inside a git repo; no residue measured'); return 0; }
	const root = path.resolve(top.stdout.trim());
	const sha = git(root, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`).stdout.trim();
	if (!/^[0-9a-f]{40,64}$/.test(sha)) { say(`note: base "${base}" is not a commit; no residue measured`); return 0; }
	const head = git(root, 'rev-parse', 'HEAD').stdout.trim();
	const diff = git(root, '-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', `${sha}...HEAD`, '--');
	if (diff.status !== 0) { say('note: git cannot read the diff; no residue measured'); return 0; }
	let tests;
	let staleMap = '';
	try {
		const map = JSON.parse(fs.readFileSync(path.join(root, 'tests', '.map.json'), 'utf8'));
		if (map.sha === head) tests = map.tests;
		else {
			if (typeof map.sha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(map.sha)) throw new Error('bad map sha');
			const td = git(root, '-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', map.sha, head, '--');
			if (td.status !== 0) throw new Error('map diff failed');
			tests = translateMap(map.tests, td.stdout);
			staleMap = map.sha;
		}
	} catch {
		say('note: no readable tests/.map.json (node scripts/test-run.mjs --map); no residue measured');
		return 0;
	}
	const hunks = addedHunks(diff.stdout).filter((h) => !isTest(h.file) && JS.test(h.file));
	say(`sub-hunks: ${hunks.length}`);
	if (!hunks.length) return 0;
	kitTemp.sessionRoot();
	const copy = makeTemp('diff-residue-');
	const claudeDir = makeTemp('claude-home-');
	const userHome = makeTemp('user-home-');
	try { fs.copyFileSync(path.join(os.homedir(), '.gitconfig'), path.join(userHome, '.gitconfig')); } catch { /* none */ }
	const home = { KIT_CLAUDE_HOME: claudeDir, CLAUDE_CONFIG_DIR: claudeDir, HOME: userHome, USERPROFILE: userHome };
	let residue = 0;
	let unmapped = 0;
	try {
		// A scratch clone, as mutation-check makes it: no revert ever reaches the repo, its config or its hooks.
		const made = git(path.dirname(copy), 'clone', '--quiet', '--no-hardlinks', '--no-checkout', root, copy);
		const out = made.status === 0 ? git(copy, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', head) : made;
		if (out.status !== 0) { say('note: could not make a scratch clone of HEAD; no residue measured'); return 0; }
		for (const h of hunks) {
			const where = `${h.file}:${h.start}${h.end > h.start ? `-${h.end}` : ''}`;
			const file = path.join(copy, h.file);
			const original = fs.readFileSync(file, 'utf8');
			const lines = original.split('\n');
			const reverted = [...lines.slice(0, h.start - 1), ...h.removed, ...lines.slice(h.end)].join('\n');
			if (!parses(h.file, reverted)) { say(`skipped: ${where}: its revert alone does not parse (syntax)`); continue; }
			const keys = Object.entries(tests || {}).filter(([, t]) => (t?.lines?.[h.file] || []).some((n) => n >= h.start && n <= h.end)).map(([k]) => k);
			if (!keys.length && staleMap) {
				unmapped++;
				say(`unmapped: ${where}: tests/.map.json is for ${staleMap.slice(0, 12)}, not HEAD`);
				continue;
			}
			let r = { caught: false, caughtBy: [] };
			fs.writeFileSync(file, reverted);
			try {
				if (keys.length) r = await runTests(copy, keys, RUN_TIMEOUT_MS, home);
			} finally {
				fs.writeFileSync(file, original);
			}
			if (r.caught) say(`needed: ${where} (${r.caughtBy.join(', ')})`);
			else { residue++; say(`residue: ${where}: ${keys.length ? `its ${keys.length} test(s) still pass without it` : 'no test reaches it'}`); }
		}
	} finally {
		removeTemp(copy);
		removeTemp(claudeDir);
		removeTemp(userHome);
	}
	say(`residue total: ${residue} of ${hunks.length} sub-hunk(s)${unmapped ? `, ${unmapped} unmapped` : ''} (report only)`);
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
