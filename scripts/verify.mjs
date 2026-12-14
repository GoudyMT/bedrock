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
	throw new CannotRun('usage: verify.mjs --quick | --seat-tuple | --motion <base> | --base-parity <base> | --doc-freshness <base>');
}

if (isMain(import.meta.url, process.argv[1])) {
	try {
		process.exitCode = main(process.argv.slice(2));
	} catch (e) {
		console.error(`verify could not run: ${e.message}`);
		process.exitCode = 2;
	}
}
