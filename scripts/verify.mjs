#!/usr/bin/env node
// The repo checks a session runs before it trusts a checkout. It judges the repo of the folder it is run in.
//
// Usage:
//   node scripts/verify.mjs --quick [--json]
//        every twin pair is byte-identical, the git common folder reads, and scripts/coherence-audit.mjs (when this is
//        the script's own kit tree and the file is there) passes
//   node scripts/verify.mjs --seat-tuple --provider P --model M --effort E [--json]
//   node scripts/verify.mjs --motion <base> [--provider P --model M --effort E] [--json]
//        whether base...HEAD changes motion; a motion change on a seat below the floor fails
//   node scripts/verify.mjs --base-parity <base>
//        the base's copy of the model table check judges this tree
//   node scripts/verify.mjs --ci-parity [<base>] [--json]
//        CI's 11 tracked-tree checks, each by the base commit's copy, run here before the push (not the build record,
//        which only a finished PR owes); a tree that is not the kit's has none to run
//   node scripts/verify.mjs --closure [--input <closure.json>] [--json]
//        what a PR must have closed (scripts/pre-pr-closure.mjs)
//   node scripts/verify.mjs --doc-freshness <base> [--mode shadow|enforce] [--cid id] [--json]
//        warns when base...HEAD changes an agent role or a skill flag without its docs (shadow exits 0)
//
// Exit: 0 pass, 1 finding, 2 could not run.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import safeSpawn from '../user/kit-tools/safe-spawn.cjs';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import { isMain } from '../project/.claude/cli.mjs';
import { buildSeatTuple, checkCommonDir } from '../user/kit-tools/contracts.mjs';
import { rank } from '../user/kit-tools/model-table.mjs';
import { docFreshnessDiff } from './doc-freshness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = path.join(HERE, 'runtime');
const SELF_ROOT = fs.existsSync(path.join(RUNTIME_ROOT, 'VERSION')) ? RUNTIME_ROOT : path.resolve(HERE, '..');
const MOTION_FLOOR_RANK = 2;
const COHERENCE = 'scripts/coherence-audit.mjs';
const MODEL_TABLE = 'user/kit-tools/model-table.mjs';
const MAX_BUFFER = 64 * 1024 * 1024;

// Files the kit ships in two places; each copy must be the same bytes as its source.
const TWINS = [
	...['user/kit-hooks', 'user/kit-tools', 'user/kit-tools/audits'].map((d) => ['project/.claude/safe-spawn.cjs', `${d}/safe-spawn.cjs`]),
	...['ci-digest.mjs', 'owner-yes.cjs', 'kit-temp.cjs', 'plan-graph.mjs'].map((f) => [`project/.claude/${f}`, `user/kit-tools/${f}`]),
	...['pr-body-audit.mjs', 'pr-body-audit-lean.mjs', 'canary-phrase.mjs', 'name-check.mjs', 'no-attribution.mjs', 'version-bump-check.mjs', 'visuals.mjs'].map((f) => [`project/.claude/${f}`, `user/kit-tools/audits/${f}`]),
	...['adr/audit.mjs', 'brainstorm/compile-record.mjs', 'brainstorm/sheet.mjs', 'closeout/answers.mjs', 'closeout/audit.mjs', 'pre-pr-sweep/approve.mjs', 'pre-pr-sweep/audit.mjs', 'pre-pr-sweep/slots.mjs', 'preview-test/audit.mjs', 'release-notes/audit.mjs'].map((f) => [`user/skills/${f}`, `project/.agents/skills/${f}`]),
];

// What counts as motion: declarations in style and markup files, animation calls and libraries in code.
const STYLE_FILE = /\.(css|scss|sass|less|styl|html|vue|svelte|astro|jsx|tsx)$/i;
const CODE_FILE = /\.(js|mjs|cjs|ts|jsx|tsx|vue|svelte|astro|html)$/i;
const STYLE_MOTION = /\b(transition|animation)(-[a-z-]+)?\s*:|@keyframes|@starting-style/i;
const CODE_MOTION = /\.animate\(|requestAnimationFrame\(|startViewTransition\(|view-transition|['"](framer-motion|motion\/react|gsap|animejs|@react-spring\/[a-z-]+)['"]|<motion\./;

const read = (root, args) => safeSpawn.gitRead(root, ['--no-replace-objects', ...args], { encoding: 'utf8', maxBuffer: MAX_BUFFER });

class CannotRun extends Error {}

function rootOf(start) {
	let cur = path.resolve(start);
	for (;;) {
		if (fs.existsSync(path.join(cur, '.git'))) return cur;
		const up = path.dirname(cur);
		if (up === cur) throw new CannotRun(`${start} is in no git checkout`);
		cur = up;
	}
}

const bytesOf = (file) => { try { return fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const sameTree = (a, b) => {
	const norm = (p) => { const real = fs.realpathSync.native(p); return process.platform === 'win32' ? real.toLowerCase() : real; };
	return norm(a) === norm(b);
};

const isKitTree = (root) => fs.existsSync(path.join(root, 'kit.config.json')) && fs.existsSync(path.join(root, 'scripts', 'kit.mjs')) && fs.existsSync(path.join(root, 'rules'));

/** The twin pairs, the common folder and the coherence audit; needs no git program. */
function quick(root) {
	const twins = [];
	for (const [source, copy] of TWINS) {
		const a = bytesOf(path.join(root, source));
		const b = bytesOf(path.join(root, copy));
		// A repo that holds neither side is not a kit tree, so there is nothing to hold alike.
		if (!a && !b) continue;
		twins.push({ source, copy, same: Boolean(a && b && a.equals(b)) });
	}
	const common = checkCommonDir(root);
	let coherent = true;
	// Run the trusted script from SELF_ROOT against any kit tree (including linked worktrees), failing closed if missing.
	if (isKitTree(root)) {
		const auditScript = path.join(SELF_ROOT, COHERENCE);
		if (!fs.existsSync(auditScript)) {
			coherent = false;
			process.stderr.write(`${COHERENCE} is missing from ${SELF_ROOT}\n`);
		} else {
			const ran = spawnSync(process.execPath, [auditScript, '--root', root], { cwd: root, encoding: 'utf8', timeout: 90000, maxBuffer: MAX_BUFFER, windowsHide: true });
			coherent = ran.status === 0;
			if (!coherent) process.stderr.write(`${COHERENCE} failed (exit ${ran.status}):\n${ran.stdout || ''}${ran.stderr || ''}`);
		}
	}
	return { ok: common.ok && coherent && twins.every((t) => t.same), commonDir: common.commonDir, twins };
}

function commitOf(root, ref) {
	const got = read(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
	if (got.status !== 0) throw new CannotRun(`${ref} names no commit here`);
	return got.stdout.trim();
}

/** Whether any line added or removed by base...HEAD is motion. */
function motionIn(root, base) {
	const got = read(root, ['diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--text', '--src-prefix=a/', '--dst-prefix=b/', `${commitOf(root, base)}...HEAD`]);
	if (got.status !== 0) throw new CannotRun(`the diff from ${base} cannot be read: ${String(got.stderr).trim()}`);
	let file = '';
	let inHunk = false;
	for (const line of got.stdout.split('\n')) {
		if (line.startsWith('diff --git ')) { inHunk = false; file = ''; continue; }
		if (line.startsWith('@@')) { inHunk = true; continue; }
		if (!inHunk) {
			const name = /^(?:\+\+\+|---) "?[ab]\/(.*?)"?\t?$/.exec(line);
			if (name) file = name[1];
			continue;
		}
		if (line[0] !== '+' && line[0] !== '-') continue;
		const text = line.slice(1);
		if ((STYLE_FILE.test(file) && STYLE_MOTION.test(text)) || (CODE_FILE.test(file) && CODE_MOTION.test(text))) return true;
	}
	return false;
}

/** Run the base's copy of the model table check on this tree; the head's copy only where the base has none. */
function baseParity(root, base) {
	const commit = commitOf(root, base);
	const dir = fs.realpathSync.native(kitTemp.makeTemp('kit-parity-'));
	try {
		const listed = read(root, ['ls-tree', '--name-only', commit, '--', MODEL_TABLE]);
		if (listed.status !== 0) throw new CannotRun(`could not inspect ${commit}:${MODEL_TABLE}: ${String(listed.stderr).trim()}`);
		let script = path.join(dir, 'model-table.mjs');
		if (listed.stdout.trim()) {
			const shown = read(root, ['show', `${commit}:${MODEL_TABLE}`]);
			if (shown.status !== 0) throw new CannotRun(`${commit}:${MODEL_TABLE} could not be read: ${String(shown.stderr).trim()}`);
			fs.writeFileSync(script, shown.stdout);
		} else {
			script = path.join(root, MODEL_TABLE);
			if (!fs.existsSync(script)) throw new CannotRun(`neither ${base} nor this tree has ${MODEL_TABLE}`);
			console.log(`${base} has no ${MODEL_TABLE}: this tree's own copy runs`);
		}
		const ran = spawnSync(process.execPath, [script, 'check', root], { cwd: root, encoding: 'utf8', timeout: 90000, windowsHide: true });
		process.stdout.write(ran.stdout || '');
		process.stderr.write(ran.stderr || '');
		if (ran.status === null) throw new CannotRun(`the model-table check did not finish: ${ran.error ? ran.error.message : ran.signal}`);
		console.log(ran.status === 0 ? `model-table parity with ${base}: pass` : `model-table parity with ${base}: FAIL (exit ${ran.status})`);
		return ran.status === 0 ? 0 : 1;
	} finally {
		kitTemp.removeTemp(dir);
	}
}

// The base commit's copy of one check, else this tree's own (as CI runs them), else null.
function scriptFor(baseDir, root, rel) {
	for (const dir of [baseDir, root]) {
		const file = dir && path.join(dir, rel);
		if (file && fs.existsSync(file)) return file;
	}
	return null;
}

// The base commit's scripts, project, tests and user folders, written from git's own objects: no tar, and no replace ref
// that would hand this branch's blob back as the base's.
function unpackBase(root, commit, dir, paths = ['scripts', 'project', 'tests', 'user']) {
	const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
	const listed = read(root, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...paths]);
	if (listed.status !== 0) throw new CannotRun(`the base commit's files cannot be listed: ${String(listed.stderr).trim()}`);
	const rows = listed.stdout.split('\0')
		.map((row) => /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row))
		.filter((m) => m && !m[2].split(/[\\/]/).includes('..'));
	if (!rows.length) return;
	// From node's own folder, so a git.exe planted in the tree is not the one found first on Windows.
	const got = spawnSync('git', ['--no-replace-objects', '-C', root, 'cat-file', '--batch'], { cwd: path.dirname(process.execPath), input: rows.map((m) => `${m[1]}\n`).join(''), env, timeout: 90000, maxBuffer: 4 * MAX_BUFFER, windowsHide: true });
	if (got.status !== 0) throw new CannotRun('the base commit\'s files cannot be read');
	let at = 0;
	for (const [, , rel] of rows) {
		const eol = got.stdout.indexOf(10, at);
		const size = Number(got.stdout.toString('latin1', at, eol).split(' ')[2]);
		if (eol < 0 || !Number.isInteger(size) || size < 0 || eol + 1 + size > got.stdout.length) throw new CannotRun(`the base commit's ${rel} cannot be read`);
		const file = path.join(dir, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, got.stdout.subarray(eol + 1, eol + 1 + size));
		at = eol + 2 + size;
	}
}

// The base a push is measured from: the one given, BASE_SHA, or where HEAD left the remote's main branch.
function parityBase(root, given) {
	const named = given || process.env.BASE_SHA;
	if (named) return commitOf(root, named);
	for (const ref of ['origin/HEAD', 'origin/main', 'main']) {
		const got = read(root, ['merge-base', 'HEAD', ref]);
		if (got.status === 0) return got.stdout.trim();
	}
	return commitOf(root, 'HEAD');
}

// Build is fresh, read only: what the build would write is compared with what is there, and nothing is written.
const BUILD_FRESH = `
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const [script, tree] = process.argv.slice(1);
import(pathToFileURL(script).href).then(({ build }) => {
	const lf = (s) => s.split('\\r\\n').join('\\n');
	const stale = [];
	for (const [rel, text] of build({ kit: tree })) {
		const file = path.join(tree, rel);
		if (!fs.existsSync(file) || lf(fs.readFileSync(file, 'utf8')) !== lf(text)) stale.push(rel);
	}
	for (const rel of stale) console.log('stale: ' + rel);
	process.exitCode = stale.length ? 1 : 0;
}).catch((e) => { console.error(e.message); process.exitCode = 1; });
`;

/** CI's tracked-tree checks over this checkout; returns [{ id, status: 'pass'|'fail'|'skip', output }]. */
function treeChecks(root, baseDir, base) {
	// The kit's switches and a hook's git variables stay out of the checks; KIT_MAP_OFF keeps map vars from coming back.
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^KIT_|^NODE_TEST_CONTEXT$|^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k))), KIT_MAP_OFF: '1', KIT_CHECK_ROOT: root };
	const node = (args, extra) => spawnSync(process.execPath, args, { cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 180000, maxBuffer: MAX_BUFFER, windowsHide: true });
	const results = [];
	const check = (id, rel, run) => {
		const script = scriptFor(baseDir, root, rel);
		if (!script) {
			results.push({ id, status: 'skip', output: '' });
			return;
		}
		const ran = run(script);
		const ok = ran.status === 0;
		results.push({ id, status: ok ? 'pass' : 'fail', output: ok ? '' : `${ran.stdout || ''}${ran.stderr || ''}${ran.error ? ran.error.message : ''}`.slice(-4000) });
	};
	const simple = (id, rel, ...args) => check(id, rel, (s) => node([s, ...args]));

	check('names', 'project/.claude/name-check.mjs', (s) => {
		const branch = read(root, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
		if (branch && !['HEAD', 'main', 'master'].includes(branch)) {
			const ran = node([s, 'branch', branch]);
			if (ran.status !== 0) return ran;
		}
		const commits = read(root, ['rev-list', '--no-merges', `${base}..HEAD`]).stdout.split('\n').filter(Boolean);
		const msgRes = kitTemp.withTemp('kit-parity-msg-', (dir) => {
			const file = path.join(dir, 'msg.txt');
			for (const c of commits) {
				fs.writeFileSync(file, read(root, ['log', '-1', '--format=%B', c]).stdout);
				const ran = node([s, 'message', file]);
				if (ran.status !== 0) return { status: ran.status, stdout: `commit ${c}\n${ran.stdout || ''}`, stderr: ran.stderr };
			}
			return { status: 0 };
		});
		if (msgRes.status !== 0) return msgRes;
		const allCommits = read(root, ['rev-list', `${base}..HEAD`]).stdout.split('\n').filter(Boolean);
		for (const c of allCommits) {
			const [an = '', ae = '', cn = '', ce = ''] = read(root, ['log', '-1', '--format=%an%x00%ae%x00%cn%x00%ce', c]).stdout.replace(/\r?\n$/, '').split('\0');
			const ran = node([s, 'ident'], {
				GIT_AUTHOR_NAME: an,
				GIT_AUTHOR_EMAIL: ae,
				GIT_COMMITTER_NAME: cn,
				GIT_COMMITTER_EMAIL: ce,
			});
			if (ran.status !== 0) return { status: ran.status, stdout: `commit ${c}\n${ran.stdout || ''}`, stderr: ran.stderr };
		}
		return { status: 0 };
	});
	simple('secret-scan', 'project/.claude/secret-shapes.mjs', base);
	simple('scrub', 'scripts/kit.mjs', 'scrub');
	simple('word-check', 'scripts/word-check.mjs', '.');
	simple('project-map', 'project/.claude/project-map.mjs', 'check');
	simple('rule-map', 'scripts/rule-map.mjs', 'check');
	check('link-scan', 'project/.claude/link-scan.cjs', (s) => {
		const ran = node([s, '.']);
		return /links OUTSIDE: 0\s*$/.test(ran.stdout || '') ? ran : { ...ran, status: 1 };
	});
	// A change to the build's own code is built by this tree's copy, as CI's last step does.
	// Checked against HEAD's committed tree (what a push actually sends), not unstaged working-tree edits.
	check('build-fresh', 'scripts/kit.mjs', (s) => {
		const changed = read(root, ['diff', '--quiet', base, 'HEAD', '--', 'scripts']).status !== 0;
		return kitTemp.withTemp('kit-build-fresh-', (headDir) => {
			unpackBase(root, 'HEAD', headDir, ['rules', 'project', 'user', 'scripts', 'kit.config.json']);
			const kitScript = changed ? path.join(headDir, 'scripts', 'kit.mjs') : s;
			return node(['-e', BUILD_FRESH, kitScript, headDir]);
		});
	});
	simple('model-table', MODEL_TABLE, 'check', root);
	simple('hold-check', 'user/kit-tools/hold-check.mjs', '.');
	simple('spawn-check', 'scripts/spawn-check.mjs', '.');
	return results;
}

function ciParity(root, given, asJson) {
	// Only the kit's own tree has these checks: another project's same-named scripts are never run from here.
	let results = [];
	if (isKitTree(root)) {
		const base = parityBase(root, given);
		const dir = fs.realpathSync.native(kitTemp.makeTemp('kit-ci-parity-'));
		try {
			unpackBase(root, base, dir);
			results = treeChecks(root, dir, base);
		} finally {
			kitTemp.removeTemp(dir);
		}
	}
	const failed = results.filter((r) => r.status === 'fail');
	if (asJson) console.log(JSON.stringify({ ok: failed.length === 0, checks: results }));
	else {
		for (const r of failed) console.log(`FAIL  ${r.id}\n${r.output}`);
		console.log(results.length ? `verify --ci-parity: ${failed.length ? 'FAIL' : 'pass'} (${results.filter((r) => r.status === 'pass').length} passed, ${failed.length} failed)` : 'verify --ci-parity: not the kit tree, no tracked-tree check to run');
	}
	return failed.length ? 1 : 0;
}

function main(args) {
	const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
	const asJson = args.includes('--json');
	const need = (name) => {
		const value = opt(name);
		if (!value || value.startsWith('-')) throw new CannotRun(`${name} needs a value`);
		return value;
	};
	const root = rootOf(process.cwd());
	if (args.includes('--doc-freshness')) {
		for (const flag of ['--doc-freshness', '--mode', '--cid', '--json']) {
			if (args.indexOf(flag) !== args.lastIndexOf(flag)) throw new CannotRun(`${flag} is given twice`);
		}
		const out = docFreshnessDiff({
			root,
			base: need('--doc-freshness'),
			mode: args.includes('--mode') ? need('--mode') : undefined,
			cid: args.includes('--cid') ? need('--cid') : undefined,
		});
		if (asJson) {
			const payload = { mode: out.mode, exitCode: out.exitCode, hookFault: out.hookFault, code: out.code, warnings: out.warnings };
			if (out.tripped) payload.tripped = true;
			if (out.error) payload.error = out.error;
			console.log(JSON.stringify(payload));
		}
		else {
			for (const w of out.warnings) console.log(`WARN  ${w.surface} ${w.word}: ${w.note} (${w.file})`);
			console.log(`doc-freshness (${out.mode}): ${out.exitCode ? `FAULT ${out.code}` : `${out.warnings.length} warning(s)`}`);
		}
		return out.exitCode;
	}
	if (args.includes('--quick')) {
		const out = quick(root);
		if (asJson) console.log(JSON.stringify(out));
		else {
			for (const t of out.twins.filter((x) => !x.same)) console.log(`FAIL  ${t.copy} differs from ${t.source}`);
			console.log(`verify --quick: ${out.ok ? 'pass' : 'FAIL'} (${out.twins.length} twin pairs)`);
		}
		return out.ok ? 0 : 1;
	}
	if (args.includes('--seat-tuple')) {
		const seatTuple = buildSeatTuple({ provider: need('--provider'), model: need('--model'), reasoningOption: need('--effort'), commitSha: commitOf(root, 'HEAD') });
		console.log(JSON.stringify({ seatTuple }));
		return 0;
	}
	if (args.includes('--motion')) {
		const motion = motionIn(root, need('--motion'));
		const model = args.includes('--model') ? need('--model') : undefined;
		const low = motion && model !== undefined && rank(model, opt('--effort')) < MOTION_FLOOR_RANK;
		if (asJson) console.log(JSON.stringify({ motion }));
		else console.log(`motion: ${motion ? 'yes' : 'no'}`);
		if (low) process.stderr.write(`FAIL  a motion change needs a seat of rank ${MOTION_FLOOR_RANK} or above; ${model} is below it\n`);
		return low ? 1 : 0;
	}
	if (args.includes('--base-parity')) return baseParity(root, need('--base-parity'));
	if (args.includes('--ci-parity')) {
		const given = opt('--ci-parity');
		return ciParity(root, given && !given.startsWith('-') ? given : undefined, asJson);
	}
	if (args.includes('--closure')) {
		const rest = args.filter((a) => a !== '--closure');
		const ran = spawnSync(process.execPath, [path.join(SELF_ROOT, 'scripts', 'pre-pr-closure.mjs'), ...rest], { cwd: root, encoding: 'utf8', timeout: 90000, maxBuffer: MAX_BUFFER, windowsHide: true });
		process.stdout.write(ran.stdout || '');
		process.stderr.write(ran.stderr || '');
		if (ran.status === null) throw new CannotRun(`the closure check did not finish: ${ran.error ? ran.error.message : ran.signal}`);
		return ran.status;
	}
	throw new CannotRun('usage: verify.mjs --quick | --seat-tuple | --motion <base> | --base-parity <base> | --ci-parity [<base>] | --closure | --doc-freshness <base>');
}

if (isMain(import.meta.url, process.argv[1])) {
	try {
		process.exitCode = main(process.argv.slice(2));
	} catch (e) {
		console.error(`verify could not run: ${e.message}`);
		process.exitCode = 2;
	}
}
