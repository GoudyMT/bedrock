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
//   node scripts/verify.mjs --ci-parity [<base>] [--pr-body <file>] [--pr-title <t>] [--json]
//        CI's tracked-tree checks plus delta static parity (test-check --static-only, build-record, pr-body-audit)
//   node scripts/verify.mjs --delta-parity [<base>] [--pr-body <file>] [--pr-title <t>] [--json]
//        fast 0-exec delta static parity (test-check --static-only, rule-map, build-record, pr-body-audit)
//   node scripts/verify.mjs --lane-parity [<base>] [--files <csv>] [--json]
//        fast shift-left checks on changed files: ASCII, node --check, twin parity, and bounded test-check --files <= 2
//   node scripts/verify.mjs --closure [--input <closure.json>] [--json]
//        what a PR must have closed (scripts/pre-pr-closure.mjs)
//   node scripts/verify.mjs --doc-freshness <base> [--mode shadow|enforce] [--cid id] [--json]
//        warns when base...HEAD changes an agent role or a skill flag without its docs (shadow exits 0)
//
// Exit: 0 pass, 1 finding, 2 could not run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import safeSpawn from '../user/kit-tools/safe-spawn.cjs';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import { isMain } from '../project/.claude/cli.mjs';
import {
	checkM4bPrePushParity,
	checkM8CloseoutGate,
	computeCodeTestsTreeSha,
	DEFAULT_M4B_RECEIPT_REL,
	mintM4bReceipt,
	validateTestCheckFlags,
} from '../user/kit-tools/ci-fix-gates.mjs';
import { buildSeatTuple, checkCommonDir, hasSymlinkAncestor, readRedRunKey, signMemoryRow, validateMemoryOutcomeRow, verifyMemoryRow } from '../user/kit-tools/contracts.mjs';
import { appendEventBestEffort } from '../user/kit-tools/event-log.mjs';
import { assertSafeRegularFile, formatDelivery, loadShelf, rankCards } from '../user/kit-tools/memory-core.mjs';
import { isMemoryKilled } from '../user/kit-tools/memory-kill.mjs';
import { rank } from '../user/kit-tools/model-table.mjs';
import { EXIT_CODES, loadVendorIndex, scanSkillTree, verifyVendorEntry } from '../user/kit-tools/skill-scan-core.mjs';
import { docFreshnessDiff } from './doc-freshness.mjs';
import { check as runFullTestCheck } from './test-check.mjs';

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
	...['pr-body-audit.mjs', 'pr-body-audit-lean.mjs', 'pr-body-audit-core.mjs', 'canary-phrase.mjs', 'name-check.mjs', 'no-attribution.mjs', 'version-bump-check.mjs', 'visuals.mjs'].map((f) => [`project/.claude/${f}`, `user/kit-tools/audits/${f}`]),
	...['adr/audit.mjs', 'brainstorm/compile-record.mjs', 'brainstorm/sheet.mjs', 'closeout/answers.mjs', 'closeout/audit.mjs', 'pre-pr-sweep/approve.mjs', 'pre-pr-sweep/audit.mjs', 'pre-pr-sweep/slots.mjs', 'preview-test/audit.mjs', 'release-notes/audit.mjs', 'skill-path-core.mjs'].map((f) => [`user/skills/${f}`, `project/.agents/skills/${f}`]),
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
	const ok = common.ok && coherent && twins.every((t) => t.same);
	try {
		if (common.ok && common.commonDir) {
			const twinFaults = twins.filter((t) => !t.same).length;
			const faults = twinFaults + (coherent ? 0 : 1);
			appendEventBestEffort(common.commonDir, {
				kind: 'verify',
				tool: 'verify-quick',
				ok,
				faults,
				msg: ok ? `pass (${twins.length} twins)` : `fail (${faults} fault(s))`,
			});
		}
	} catch { /* best-effort only */ }
	return { ok, commonDir: common.commonDir, twins };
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
function gitObjectSha1(type, body) {
	return crypto.createHash('sha1').update(`${type} ${body.length}\0`, 'latin1').update(body).digest('hex');
}

function parseRawGitTree(body, prefix, childMap) {
	let pos = 0;
	while (pos < body.length) {
		const sp = body.indexOf(32, pos);
		const nul = sp >= 0 ? body.indexOf(0, sp + 1) : -1;
		if (sp < 0 || nul < 0 || nul + 21 > body.length) throw new CannotRun('corrupt git tree object in base unpack');
		const name = body.toString('utf8', sp + 1, nul);
		if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) throw new CannotRun('unsafe tree entry name in base unpack');
		const oid = body.subarray(nul + 1, nul + 21).toString('hex');
		childMap.set(prefix ? `${prefix}/${name}` : name, oid);
		pos = nul + 21;
	}
}

function unpackBase(root, commit, dir, paths = ['scripts', 'project', 'tests', 'user']) {
	const commitSha = commitOf(root, commit).toLowerCase();
	const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
	const listed = read(root, ['ls-tree', '-r', '-t', '-z', '--full-tree', commitSha, '--', ...paths]);
	if (listed.status !== 0) throw new CannotRun(`the base commit's files cannot be listed: ${String(listed.stderr).trim()}`);
	const trees = [];
	const blobs = [];
	for (const row of listed.stdout.split('\0')) {
		if (!row) continue;
		if (/^120000 /.test(row)) throw new CannotRun('symlink entry in base commit is refused');
		const m = /^(040000|100644|100755) (tree|blob) ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);
		if (!m) continue;
		const [, mode, kind, oid, rel] = m;
		if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.split('/').some((s) => !s || s === '.' || s === '..')) {
			throw new CannotRun(`unsafe path in base commit: ${rel}`);
		}
		if (kind === 'tree') trees.push({ oid: oid.toLowerCase(), rel });
		else blobs.push({ mode, oid: oid.toLowerCase(), rel });
	}
	if (!blobs.length) return;
	const requests = [
		{ spec: commitSha, expectOid: commitSha, kind: 'commit', rel: '<commit>' },
		{ spec: `${commitSha}^{tree}`, expectOid: '', kind: 'tree', rel: '' },
		...trees.map((t) => ({ spec: t.oid, expectOid: t.oid, kind: 'tree', rel: t.rel })),
		...blobs.map((b) => ({ spec: b.oid, expectOid: b.oid, kind: 'blob', rel: b.rel, mode: b.mode })),
	];
	// From node's own folder, so a git.exe planted in the tree is not the one found first on Windows.
	const got = spawnSync('git', ['--no-replace-objects', '-C', root, 'cat-file', '--batch'], { cwd: path.dirname(process.execPath), input: requests.map((r) => `${r.spec}\n`).join(''), env, timeout: 90000, maxBuffer: 4 * MAX_BUFFER, windowsHide: true });
	if (got.status !== 0 || !Buffer.isBuffer(got.stdout)) throw new CannotRun('the base commit\'s files cannot be read');
	let at = 0;
	let rootTreeSha = '';
	const childMap = new Map();
	const verifiedWrites = [];
	for (const req of requests) {
		const eol = got.stdout.indexOf(10, at);
		if (eol < 0) throw new CannotRun(`the base commit's ${req.rel || '<root-tree>'} header cannot be read`);
		const hdr = got.stdout.toString('latin1', at, eol).split(' ');
		const gotOid = String(hdr[0] || '').toLowerCase();
		const gotKind = hdr[1] || '';
		const size = Number(hdr[2]);
		if (hdr.length !== 3 || gotKind !== req.kind || !Number.isInteger(size) || size < 0 || eol + 2 + size > got.stdout.length || got.stdout[eol + 1 + size] !== 10) {
			throw new CannotRun(`the base commit's ${req.rel || '<root-tree>'} cannot be read`);
		}
		const body = got.stdout.subarray(eol + 1, eol + 1 + size);
		at = eol + 2 + size;
		const wantOid = req.expectOid || rootTreeSha;
		const actualSha1 = gitObjectSha1(req.kind, body);
		if (!wantOid || gotOid !== wantOid || actualSha1 !== wantOid) {
			throw new CannotRun(`git object SHA-1 mismatch on ${req.kind} ${req.rel || '<root-tree>'} (expected ${wantOid || 'unknown'}, got ${actualSha1})`);
		}
		if (req.kind === 'commit') {
			const tm = /^tree ([0-9a-f]{40})\r?$/m.exec(body.toString('latin1'));
			if (!tm) throw new CannotRun('base commit object has no tree header');
			rootTreeSha = tm[1].toLowerCase();
		} else if (req.kind === 'tree') {
			if (req.rel && childMap.get(req.rel) !== wantOid) {
				throw new CannotRun(`git tree lineage mismatch on ${req.rel}`);
			}
			parseRawGitTree(body, req.rel, childMap);
		} else {
			if (childMap.get(req.rel) !== wantOid) {
				throw new CannotRun(`git blob lineage mismatch on ${req.rel}`);
			}
			verifiedWrites.push({ rel: req.rel, mode: req.mode, body });
		}
	}
	if (at !== got.stdout.length) {
		throw new CannotRun('unexpected trailing bytes in cat-file --batch stream');
	}
	for (const w of verifiedWrites) {
		const file = path.join(dir, w.rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, w.body, w.mode === '100755' ? { mode: 0o755 } : undefined);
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

// Advisory closeout gate dry-run (#210 R3): loads trusted base closeout.mjs (when it exports gateDryRun), else SELF_ROOT's copy.
const GATE_DRY_RUN = `
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const [, baseScript, selfScript, root, base] = process.argv.slice(1);
(async () => {
	let fn = null;
	for (const cand of [baseScript, selfScript]) {
		if (!cand || !fs.existsSync(cand)) continue;
		try {
			const mod = await import(pathToFileURL(cand).href);
			if (typeof mod.gateDryRun === 'function') { fn = mod.gateDryRun; break; }
		} catch { /* fall through to next trusted candidate */ }
	}
	if (!fn) {
		console.log(JSON.stringify({ ok: true, skipped: true, problems: [] }));
		return;
	}
	const res = fn({ root, base });
	console.log(JSON.stringify({ ok: Boolean(res && res.ok), problems: Array.isArray(res && res.problems) ? res.problems : [] }));
})().catch((e) => {
	console.error(e && e.message ? e.message : String(e));
	process.exitCode = 1;
});
`;

const FETCH_TIMEOUT_MS = 15000;

function fetchOriginMain(root) {
	const ran = safeSpawn.git(root, [
		'-c', 'credential.interactive=never',
		'-c', 'http.lowSpeedLimit=1000',
		'-c', 'http.lowSpeedTime=10',
		'-c', 'protocol.ext.allow=never',
		'fetch', '--no-tags', '--quiet', 'origin', 'main',
	], {
		encoding: 'utf8',
		timeout: FETCH_TIMEOUT_MS,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	if (ran.status === 0) return null;
	const detail = `${ran.stderr || ''}${ran.error ? ran.error.message : ''}`.trim().split(/\r?\n/)[0] || `exit ${ran.status}`;
	return {
		id: 'fetch-origin-main',
		status: 'warn',
		output: `advisory: git fetch origin main failed (${detail}); falling back to local origin/main`,
	};
}

/**
 * The mode of the lane rules in a kit.config.json text: "enforce" only for that exact word. An absent key, a misspelling or text that
 * is not JSON reads as "shadow", the shipped default, so a missing or damaged config never turns a gate on.
 *
 * Args:
 *     text: the kit.config.json contents
 *
 * Returns:
 *     'enforce' or 'shadow'
 */
export function laneEnforcementOf(text) {
	try {
		const doc = JSON.parse(String(text));
		return doc && doc.laneEnforcement === 'enforce' ? 'enforce' : 'shadow';
	} catch {
		return 'shadow';
	}
}

/**
 * The mode of the cross-OS and CodeQL parity check in a kit.config.json text: "enforce" only for that exact word on
 * crossOsCodeqlParity.mode. An absent key, a misspelling or text that is not JSON reads as "shadow", the shipped default.
 *
 * Args:
 *     text: the kit.config.json contents
 *
 * Returns:
 *     'enforce' or 'shadow'
 */
export function crossOsCodeqlModeOf(text) {
	try {
		const doc = JSON.parse(String(text));
		return doc && doc.crossOsCodeqlParity && doc.crossOsCodeqlParity.mode === 'enforce' ? 'enforce' : 'shadow';
	} catch {
		return 'shadow';
	}
}

/**
 * The hunk-scoped cross-OS and CodeQL parity row (#225-C3): the base commit's copy of scripts/cross-os-codeql-check.mjs, else
 * this kit's own (never the checked tree's), run over base...HEAD. The mode is read from the base's kit.config.json, so a PR
 * cannot soften the check it is judged by. Exit 1 is a warning in shadow and a failure in enforce; exit 2 (the check could not
 * run) is a warning in both, as CI's Linux jobs still hold what it would have caught.
 *
 * Args:
 *     root: the repo folder
 *     baseDir: the unpacked base commit's scripts, or null
 *     base: the ref or commit the change starts from
 *
 * Returns:
 *     one row { id, status: 'pass'|'warn'|'fail'|'skip', output }
 */
export function crossOsCodeqlRow(root, baseDir, base) {
	const id = 'cross-os-codeql';
	const rel = path.join('scripts', 'cross-os-codeql-check.mjs');
	const script = [baseDir && path.join(baseDir, rel), path.join(SELF_ROOT, rel)].find((p) => p && fs.existsSync(p));
	if (!script) return { id, status: 'skip', output: '' };
	const cfg = read(root, ['show', `${base}:kit.config.json`]);
	const mode = cfg.status === 0 ? crossOsCodeqlModeOf(cfg.stdout) : 'shadow';
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^KIT_|^NODE_TEST_CONTEXT$|^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k)));
	const ran = spawnSync(process.execPath, [script, base, '--root', root], { cwd: root, env, encoding: 'utf8', timeout: 120000, maxBuffer: MAX_BUFFER, windowsHide: true });
	const detail = `${ran.stdout || ''}${ran.stderr || ''}${ran.error ? ran.error.message : ''}`.trim();
	if (ran.status === 0) return { id, status: 'pass', output: '' };
	if (ran.status === 1) {
		const head = mode === 'enforce' ? 'WHY: the lines this change adds carry a cross-OS or CodeQL pattern that cost a push before, and crossOsCodeqlParity is enforce on the base' : 'WHY: the lines this change adds carry a cross-OS or CodeQL pattern that cost a push before (crossOsCodeqlParity is shadow on the base, so this is a warning)';
		return { id, status: mode === 'enforce' ? 'fail' : 'warn', output: `${head}\n  FIX: fix each finding below, or set it aside with the owner\n  SCOPE: tests and scripts this change adds or edits\n${detail}`.slice(-4000) };
	}
	return { id, status: 'warn', output: `WHY: the cross-OS and CodeQL check could not run (exit ${ran.status === null ? 'none' : ran.status}), so its four patterns are unchecked here\n  FIX: fetch origin and run against origin/main (the Linux CI jobs still hold the checks)\n  SCOPE: the push door\n${detail}`.slice(-4000) };
}

// The commit types and the subject cap name-check.mjs holds (the commit-msg hook and CI use the same two).
const COMMIT_TYPES = ['feat', 'fix', 'refactor', 'test', 'docs', 'chore', 'security', 'perf', 'retest'];
const COMMIT_SUBJECT_MAX = 72;

/**
 * The commit door (#214 D1/D2, #202-E2E R2): each non-merge commit in base..HEAD is one line, "type: subject", with no body and no trailer.
 *
 * Args:
 *     root: the repo folder
 *     base: the ref or commit the range starts after
 *
 * Returns:
 *     array of three-line denials (WHY, FIX, SCOPE), one per bad commit; empty when every commit is clean. Throws CannotRun on an unreadable range.
 */
export function commitDoorFaults(root, base) {
	const r = read(root, ['log', '--no-merges', '--format=%h%x1f%B%x1e', `${base}..HEAD`]);
	if (r.status !== 0) throw new CannotRun(`the commits of ${base}..HEAD cannot be read: ${String(r.stderr || '').trim()}`);
	const faults = [];
	for (const rec of r.stdout.split('\x1e')) {
		const [sha, message = ''] = rec.replace(/^\s+/, '').split('\x1f');
		if (!sha) continue;
		const lines = message.split(/\r?\n/);
		const subject = lines[0].trim();
		const rest = lines.slice(1).filter((l) => l.trim() !== '');
		const why = [];
		if (!new RegExp(`^(${COMMIT_TYPES.join('|')})(\\([a-z0-9-]+\\))?: [a-z0-9\`]`).test(subject) || /\.$/.test(subject)) why.push(`the subject "${subject.slice(0, 60)}" is not "type: subject" (types ${COMMIT_TYPES.join(', ')}; lowercase; no period)`);
		if (subject.length > COMMIT_SUBJECT_MAX) why.push(`the subject is ${subject.length} characters, past ${COMMIT_SUBJECT_MAX}`);
		if (rest.length) why.push(rest.some((l) => /^[A-Za-z][A-Za-z-]*: \S/.test(l)) ? 'it carries a trailer' : 'it has a body');
		if (why.length) faults.push(`WHY: commit ${sha} ${why.join('; ')}\n  FIX: reword it to one line, "type: subject", with no body or trailer (git rebase -r, or git commit --amend)\n  SCOPE: every commit pushed or opened in a PR`);
	}
	return faults;
}

function changedInDelta(root, base) {
	const r = read(root, ['diff', '--name-only', '--no-renames', '--diff-filter=AM', `${base}...HEAD`]);
	if (r.status !== 0) throw new CannotRun(`the diff from ${base} cannot be read: ${String(r.stderr || '').trim()}`);
	return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter((f) => Boolean(f) && fs.existsSync(path.join(root, f)));
}

/**
 * Fast 0-exec delta static parity checks (#169): test-check --static-only, rule-map, build-record (when VERSION or
 * docs/builds/*.json changes in delta), and pr-body-audit (when --pr-body is passed or a *.pr-body.md changes).
 */
export function deltaParityChecks(root, baseDir, base, { prBody = null, prTitle = null, noExec = false } = {}) {
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^KIT_|^NODE_TEST_CONTEXT$|^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k))), KIT_MAP_OFF: '1', KIT_CHECK_ROOT: root, KIT_RECORD_ROOT: root };
	const node = (args, extra) => spawnSync(process.execPath, args, { cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120000, maxBuffer: MAX_BUFFER, windowsHide: true });
	const results = [];
	const deltaFiles = changedInDelta(root, base);
	const check = (id, rel, run, fallbackSelf = true) => {
		let script = scriptFor(baseDir, root, rel);
		if (!script && fallbackSelf) {
			const selfCand = path.join(SELF_ROOT, rel);
			if (fs.existsSync(selfCand)) script = selfCand;
		}
		if (!script) {
			results.push({ id, status: 'skip', output: '' });
			return;
		}
		const ran = run(script);
		const ok = ran.status === 0;
		results.push({ id, status: ok ? 'pass' : 'fail', output: ok ? '' : `${ran.stdout || ''}${ran.stderr || ''}${ran.error ? ran.error.message : ''}`.slice(-4000) });
	};

	// R5-F7 / R3-F4: prefer trusted base copy (when it supports --static-only) or SELF_ROOT copy, never untrusted target root/scripts/test-check.mjs.
	const baseTc = baseDir && path.join(baseDir, 'scripts', 'test-check.mjs');
	const selfTc = path.join(SELF_ROOT, 'scripts', 'test-check.mjs');
	let tcRunner = null;
	if (baseTc && fs.existsSync(baseTc)) {
		try {
			if (fs.readFileSync(baseTc, 'utf8').includes('--static-only')) tcRunner = baseTc;
		} catch { /* fall through to SELF_ROOT */ }
	}
	if (!tcRunner && fs.existsSync(selfTc)) tcRunner = selfTc;
	if (!tcRunner) {
		results.push({ id: 'test-check-static', status: 'skip', output: '' });
	} else {
		const ran = node([tcRunner, base, '--static-only', '--strict']);
		const ok = ran.status === 0;
		results.push({ id: 'test-check-static', status: ok ? 'pass' : 'fail', output: ok ? '' : `${ran.stdout || ''}${ran.stderr || ''}${ran.error ? ran.error.message : ''}`.slice(-4000) });
	}

	if (isKitTree(root)) {
		check('rule-map', 'scripts/rule-map.mjs', (s) => node([s, 'check']));
	} else {
		results.push({ id: 'rule-map', status: 'skip', output: '' });
	}

	const buildRecordTouched = deltaFiles.some((f) => f === 'VERSION' || /^docs\/builds\/[^/]+\.json$/.test(f));
	if (buildRecordTouched) {
		// Push drift: CI runs this check with PR_BASE and PR_HEAD (the test counts and the notes audit need them), so the
		// local parity run passes the same two, from the delta's own base and HEAD, instead of skipping those parts.
		check('build-record', 'scripts/build-record.mjs', (s) => node([s, 'check'], { KIT_RECORD_ROOT: root, PR_BASE: base, PR_HEAD: 'HEAD' }));
	} else {
		results.push({ id: 'build-record', status: 'skip', output: '' });
	}

	// U11 pre-push parity (#225-C2): the record's static A5, A7 and E-4 checks, with 0 network I/O. A local trust pre-check
	// first: the base must be this repo's own origin/main commit. An older or stacked base, or a repo with no origin/main, is a
	// warning and a skip here (CI still holds the check), never a run against a base it cannot trust.
	if (buildRecordTouched) {
		const brRel = 'scripts/build-record.mjs';
		const brBase = baseDir && path.join(baseDir, brRel);
		const brSelf = path.join(SELF_ROOT, brRel);
		const supports = (p) => { try { return fs.readFileSync(p, 'utf8').includes('--parity-static'); } catch { return false; } };
		const brRunner = brBase && fs.existsSync(brBase) && supports(brBase) ? brBase : (fs.existsSync(brSelf) && supports(brSelf) ? brSelf : null);
		const rev = (ref) => { const r = read(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]); return r.status === 0 ? String(r.stdout).trim() : ''; };
		const tracking = rev('refs/remotes/origin/main');
		const baseSha = rev(base);
		if (!brRunner) {
			results.push({ id: 'build-record-parity', status: 'skip', output: '' });
		} else if (!tracking || !baseSha || baseSha !== tracking) {
			results.push({ id: 'build-record-parity', status: 'warn', output: `WHY: the base ${String(base).slice(0, 60)} is not this repo's origin/main commit, so the static A5, A7 and E-4 pass is skipped here\n  FIX: fetch origin and run against origin/main (CI still checks it)\n  SCOPE: the push door` });
		} else {
			const ran = node([brRunner, '--parity-static', '--base', baseSha, '--offline']);
			const ok = ran.status === 0;
			results.push({ id: 'build-record-parity', status: ok ? 'pass' : 'fail', output: ok ? '' : `${ran.stdout || ''}${ran.stderr || ''}${ran.error ? ran.error.message : ''}`.slice(-4000) });
		}
	}

	let bodyFile = prBody || deltaFiles.find((f) => /^docs\/builds\/[^/]+\.pr-body\.md$/.test(f)) || null;
	// No body named, but the VERSION or the build record moved: render the Standard body from the record and audit that, so a
	// record that writes a body the audit refuses fails here and not after the push (#225-C2). A record that is not whole renders
	// no body; build-record check names that.
	let renderedDir = null;
	if (!bodyFile && buildRecordTouched) {
		const brScript = scriptFor(baseDir, root, 'scripts/build-record.mjs') || path.join(SELF_ROOT, 'scripts', 'build-record.mjs');
		const rendered = fs.existsSync(brScript) ? node([brScript, 'pr'], { PR_BASE: base }) : null;
		if (rendered && rendered.status === 0 && rendered.stdout) {
			renderedDir = fs.realpathSync.native(kitTemp.makeTemp('kit-pr-body-'));
			bodyFile = path.join(renderedDir, 'rendered.pr-body.md');
			fs.writeFileSync(bodyFile, rendered.stdout);
		}
	}
	try {
	if (bodyFile) {
		const absBody = path.resolve(root, bodyFile);
		let titleArg = prTitle;
		if (!titleArg) {
			const verMatch = /^docs\/builds\/([^/]+)\.pr-body\.md$/.exec(String(bodyFile).replace(/\\/g, '/'));
			const ver = verMatch ? verMatch[1] : (() => {
				try { return fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { return ''; }
			})();
			if (ver) {
				try {
					const rec = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'builds', `${ver}.json`), 'utf8'));
					if (rec && typeof rec.title === 'string' && rec.title.trim()) titleArg = rec.title.trim();
				} catch { /* fall back */ }
			}
			if (!titleArg) titleArg = 'chore: pr body audit';
		}
		check('pr-body-audit', 'project/.claude/pr-body-audit.mjs', (s) => node([s, absBody, titleArg], { PR_BASE: base }));
	} else {
		results.push({ id: 'pr-body-audit', status: 'skip', output: '' });
	}
	} finally {
		if (renderedDir) kitTemp.removeTemp(renderedDir);
	}

	// #225-C3: the added lines carry none of the four cross-OS and CodeQL patterns (a pure git read plus one node child, so
	// --delta-parity (noExec) runs it too).
	results.push(crossOsCodeqlRow(root, baseDir, base));

	// #214 D1/D2 (the commit and push doors): every commit in base..HEAD is one line "type: subject" with no trailer, the same rule
	// the commit-msg hook holds at commit time and CI holds on a PR. A pure git read, so --delta-parity (noExec) runs it too.
	try {
		const faults = commitDoorFaults(root, base);
		// Shadow (the default, an absent laneEnforcement key included) only warns; the base's "enforce" makes it a failure.
		const cfg = read(root, ['show', `${base}:kit.config.json`]);
		const mode = cfg.status === 0 ? laneEnforcementOf(cfg.stdout) : 'shadow';
		results.push({ id: 'commit-door', status: faults.length ? (mode === 'enforce' ? 'fail' : 'warn') : 'pass', output: faults.join('\n').slice(-4000) });
	} catch (e) {
		results.push({ id: 'commit-door', status: 'warn', output: `WHY: the commits of ${base}..HEAD cannot be read (${String(e && e.message).slice(0, 160)})\n  FIX: fetch the base and run again\n  SCOPE: the push door` });
	}

	// Push #3 parity: ci.yml's unit-check backstop (base copy when it has ci-unit-check, else the PR's own) runs over
	// BASE..HEAD. In CI it is observe-only until the base kit.config.json reads laneEnforcement "enforce" (#202 B1), and so is it
	// here; under enforce a nonzero exit is a 'fail' (CI's only override is the owner-approved label, which a local run has not).
	// Skipped under --delta-parity (noExec: true) which must never execute tests.
	const ucRel = 'user/kit-tools/unit-check.mjs';
	const ucCands = [baseDir && path.join(baseDir, ucRel), path.join(root, ucRel), path.join(SELF_ROOT, ucRel)].filter((p) => p && fs.existsSync(p));
	const ucScript = ucCands.find((p) => { try { return fs.readFileSync(p, 'utf8').includes('ci-unit-check'); } catch { return false; } }) || ucCands[0] || null;
	if (noExec || !ucScript) {
		results.push({ id: 'unit-check', status: 'skip', output: '' });
	} else {
		const ran = node([ucScript, `${base}..HEAD`, '--repo', root, '--mode', 'ci-unit-check']);
		const cfg = read(root, ['show', `${base}:kit.config.json`]);
		const mode = cfg.status === 0 ? laneEnforcementOf(cfg.stdout) : 'shadow';
		const detail = `${ran.stdout || ''}${ran.stderr || ''}${ran.error ? ran.error.message : ''}`;
		if (ran.status !== 0 && mode === 'enforce') {
			results.push({ id: 'unit-check', status: 'fail', output: `WHY: the unit-check backstop failed (exit ${ran.status}) and laneEnforcement is enforce on the base\n  FIX: fix the unit commits; on GitHub only the owner-approved label lifts it\n  SCOPE: every PR\n${detail}`.slice(-4000) });
		} else {
			const note = ran.status === 0 ? '' : `unit-check backstop exit ${ran.status} is observe-only (laneEnforcement ${mode}, as in CI): ${detail}`.slice(-4000);
			results.push({ id: 'unit-check', status: 'pass', output: note });
		}
	}

	// #210 R3: advisory closeout gate dry-run against base..HEAD (0 grant/TTL reads, never fails exit code).
	// Skipped under --delta-parity (noExec: true) which must remain pure 0-exec.
	const coRel = path.join('user', 'kit-tools', 'closeout.mjs');
	const baseCo = baseDir && path.join(baseDir, coRel);
	const selfCo = path.join(SELF_ROOT, coRel);
	const hasBaseCo = Boolean(baseCo && fs.existsSync(baseCo));
	const hasSelfCo = fs.existsSync(selfCo);
	if (noExec || (!hasBaseCo && !hasSelfCo)) {
		results.push({ id: 'gate-dry-run', status: 'skip', output: '' });
	} else {
		// 'gate-dry-run' occupies process.argv[1] so closeout.mjs's CLI entry-point guard stays false on import.
		const ran = node(['-e', GATE_DRY_RUN, 'gate-dry-run', hasBaseCo ? baseCo : '', hasSelfCo ? selfCo : '', root, base]);
		if (ran.status !== 0) {
			const msg = `${ran.stdout || ''}${ran.stderr || ''}${ran.error ? ran.error.message : ''}`.trim().slice(-4000);
			results.push({ id: 'gate-dry-run', status: 'warn', output: `advisory gate-dry-run could not finish (exit ${ran.status}): ${msg}` });
		} else {
			let parsed = null;
			try { parsed = JSON.parse((ran.stdout || '').trim().split(/\r?\n/).pop() || ''); } catch { parsed = null; }
			if (!parsed) {
				results.push({ id: 'gate-dry-run', status: 'warn', output: `advisory gate-dry-run returned unreadable output: ${String(ran.stdout || '').slice(-400)}` });
			} else if (parsed.skipped) {
				results.push({ id: 'gate-dry-run', status: 'skip', output: '' });
			} else if (parsed.ok) {
				results.push({ id: 'gate-dry-run', status: 'pass', output: '' });
			} else {
				results.push({ id: 'gate-dry-run', status: 'warn', output: (parsed.problems || []).join('\n').slice(-4000) });
			}
		}
	}

	return results;
}

/**
 * Triple-Regression P2 (v2.7.3 U2): runs scripts/ci-static-checks.mjs from the base commit copy
 * (falling back to the checkout's own copy when absent in base). Returns status 'skip' when the
 * script is not present in either location.
 */
export function ciStaticChecksRow(root, baseDir = null, baseRef = null) {
	const id = 'ci-static-checks';
	const script = scriptFor(baseDir, root, 'scripts/ci-static-checks.mjs');
	if (!script) return { id, status: 'skip', output: '' };
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^KIT_|^NODE_TEST_CONTEXT$|^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k))), KIT_MAP_OFF: '1', KIT_CHECK_ROOT: root };
	// Checked against HEAD's committed tree when root is a git repo (what a push actually sends),
	// matching build-fresh so unstaged working-tree edits (e.g. hook test stubs) do not pollute parity.
	const hasHead = fs.existsSync(path.join(root, '.git')) && read(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).status === 0;
	const runIn = (targetRoot, extraArgs = []) => spawnSync(process.execPath, [script, '--root', targetRoot, ...extraArgs], { cwd: targetRoot, env, encoding: 'utf8', timeout: 180000, maxBuffer: MAX_BUFFER, windowsHide: true });
	const addedArgs = () => {
		const ref = [baseRef, process.env.BASE_SHA, 'origin/main', 'main', 'master']
			.find((r) => r && !String(r).startsWith('-') && read(root, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]).status === 0);
		if (!ref) return [];
		let diff = read(root, ['diff', '--name-only', '--diff-filter=A', `${ref}...HEAD`]);
		if (diff.status !== 0) diff = read(root, ['diff', '--name-only', '--diff-filter=A', ref, 'HEAD']);
		if (diff.status !== 0) return [];
		const added = String(diff.stdout || '').split(/\r?\n/).map((f) => f.trim().replace(/\\/g, '/')).filter((f) => /\.(?:mjs|cjs|js)$/.test(f) && !f.startsWith('tests/')).sort();
		return added.length ? ['--added', added.join(',')] : [];
	};
	const ran = hasHead
		? kitTemp.withTemp('kit-ci-static-', (headDir) => {
			unpackBase(root, 'HEAD', headDir, ['scripts', 'project', 'user', 'tests', '.github']);
			return runIn(headDir, addedArgs());
		})
		: runIn(root);
	const ok = ran.status === 0;
	return {
		id,
		status: ok ? 'pass' : 'fail',
		output: ok ? '' : `${ran.stdout || ''}${ran.stderr || ''}${ran.error ? ran.error.message : ''}`.slice(-4000),
	};
}

/** CI's tracked-tree checks over this checkout; returns [{ id, status: 'pass'|'fail'|'skip', output }]. */
function treeChecks(root, baseDir, base, opts = {}) {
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
			unpackBase(root, 'HEAD', headDir, ['rules', 'project', 'user', 'scripts', 'standards', 'kit.config.json']);
			const kitScript = changed ? path.join(headDir, 'scripts', 'kit.mjs') : s;
			return node(['-e', BUILD_FRESH, kitScript, headDir]);
		});
	});
	simple('model-table', MODEL_TABLE, 'check', root);
	simple('hold-check', 'user/kit-tools/hold-check.mjs', '.');
	simple('spawn-check', 'scripts/spawn-check.mjs', '.');
	results.push(ciStaticChecksRow(root, baseDir, base));
	for (const row of deltaParityChecks(root, baseDir, base, opts)) {
		if (row.id === 'rule-map') continue;
		results.push(row);
	}
	const push1 = checkPush1Parity(root, base, { receiptPath: opts.receiptPath || null });
	results.push({
		id: 'm4b-parity',
		status: push1.m4b.ok ? (push1.m4b.skipped ? 'skip' : 'pass') : 'fail',
		output: push1.m4b.ok ? '' : `${push1.m4b.code}: ${(push1.m4b.errors || []).join('; ')}`,
	});
	results.push({
		id: 'm8-closeout',
		status: push1.m8.ok ? (push1.m8.skipped ? 'skip' : 'pass') : 'fail',
		output: push1.m8.ok ? '' : `${push1.m8.code}: ${(push1.m8.errors || []).join('; ')}`,
	});
	return results;
}

/**
 * Intake #182 Push #1 parity check: verifies M4b full test-check pre-push parity (respecting
 * docs-only skip when HEAD codeTestsTreeSha === base codeTestsTreeSha) and M8 closeout gate.
 */
export function checkPush1Parity(root, base, { receiptPath = null, key = null, nowMs = Date.now(), consumeM8Nonce = false, changedFiles = null } = {}) {
	const absRoot = path.resolve(root);
	const baseCommit = commitOf(absRoot, base);
	const m4b = checkM4bPrePushParity(absRoot, {
		baseSha: baseCommit,
		receiptPath,
		key,
		nowMs,
		log: true,
	});
	const m8 = checkM8CloseoutGate(absRoot, {
		baseSha: baseCommit,
		changedFiles,
		receiptPath,
		key,
		consumeNonce: Boolean(consumeM8Nonce),
		nowMs,
		log: true,
	});
	return {
		ok: Boolean(m4b.ok && m8.ok),
		baseSha: baseCommit,
		skipped: Boolean(m4b.skipped && m8.skipped),
		m4b,
		m8,
	};
}

/**
 * Intake #182 U3 carry-over: mint an M4b HMAC receipt ONLY after a verified passing full
 * test-check check() result (staticChecked && a1Checked && plantedChecked && findings.length === 0).
 */
export function mintVerifiedM4bReceipt(root, { baseSha, receiptPath = null, key = null, checkFn = null, extraArgs = [] } = {}) {
	const absRoot = path.resolve(root);
	const flagCheck = validateTestCheckFlags(extraArgs);
	if (!flagCheck.ok) {
		return { ok: false, minted: false, skipped: false, exitCode: 1, code: 'FORBIDDEN_FLAGS', errors: flagCheck.errors, receipt: null };
	}
	const dirty = safeSpawn.gitRead(absRoot, ['status', '--porcelain', '--', 'scripts', 'user', 'project', 'tests', 'rules', 'kit.config.json'], { encoding: 'utf8' });
	if (dirty.status !== 0 || String(dirty.stdout || '').trim() !== '') {
		return { ok: false, minted: false, skipped: false, exitCode: 1, code: 'DIRTY_WORKTREE', errors: ['uncommitted changes in guarded paths; commit before minting M4b receipt'], receipt: null };
	}
	const baseCommit = commitOf(absRoot, baseSha);
	const baseTreeSha = computeCodeTestsTreeSha(absRoot, baseCommit);
	const headTreeSha = computeCodeTestsTreeSha(absRoot, 'HEAD');
	if (baseTreeSha === headTreeSha) {
		const diffNames = safeSpawn.gitRead(absRoot, ['diff', '--name-only', '--no-renames', `${baseCommit}...HEAD`], { encoding: 'utf8' });
		const touchedCloseout = diffNames.status === 0
			&& String(diffNames.stdout || '').split(/\r?\n/).some((f) => /^docs\/builds\/[^/]+\.closeout\.json$/i.test(f.trim()));
		if (!touchedCloseout) {
			return { ok: true, minted: false, skipped: true, exitCode: 0, code: 'SKIP_DOCS_ONLY_DIFF', codeTestsTreeSha: headTreeSha, errors: [], receipt: null };
		}
	}
	const checkOpts = { strict: true, staticOnly: false, a1Only: false, slice: null, budget: null };
	const res = typeof checkFn === 'function'
		? checkFn(absRoot, baseCommit, checkOpts)
		: runFullTestCheck(absRoot, baseCommit, checkOpts);
	const errors = [];
	if (!res || typeof res !== 'object') {
		errors.push('full test-check returned no result object');
	} else {
		if (res.code !== 0) errors.push(`test-check exited with code ${res.code}`);
		if (res.mode !== 'full') errors.push(`M4b requires mode==="full", got ${JSON.stringify(res.mode)}`);
		if (res.staticOnly === true) errors.push('M4b refuses staticOnly test-check result');
		if (res.a1Only === true) errors.push('M4b refuses a1Only test-check result');
		if (res.staticChecked !== true) errors.push('M4b requires staticChecked: true');
		if (res.a1Checked !== true) errors.push('M4b requires a1Checked: true');
		if (res.plantedChecked !== true) errors.push('M4b requires plantedChecked: true');
		if (res.deadlineHit !== false) errors.push('M4b refuses deadlineHit: true');
		if (!Array.isArray(res.findings) || res.findings.length !== 0) errors.push(`test-check reported ${Array.isArray(res.findings) ? res.findings.length : 'invalid'} finding(s)`);
	}
	if (errors.length > 0) {
		return { ok: false, minted: false, skipped: false, exitCode: 1, code: 'M4B_CHECK_FAILED', errors, receipt: null };
	}
	let targetPath = receiptPath ? path.resolve(receiptPath) : null;
	if (!targetPath) {
		const common = checkCommonDir(absRoot);
		if (!common.ok) {
			return { ok: false, minted: false, skipped: false, exitCode: 2, code: 'COMMON_DIR_FAULT', errors: common.errors, receipt: null };
		}
		targetPath = path.join(common.commonDir, DEFAULT_M4B_RECEIPT_REL);
	}
	const receipt = mintM4bReceipt({
		repoRoot: absRoot,
		baseSha: baseCommit,
		codeTestsTreeSha: headTreeSha,
		key,
		receiptPath: targetPath,
		mode: 'full',
		staticChecked: true,
		a1Checked: true,
		plantedChecked: true,
		slice: null,
		budget: null,
		deadlineHit: false,
		findingsCount: 0,
		exitCode: 0,
	});
	return { ok: true, minted: true, skipped: false, exitCode: 0, code: 'MINTED', path: targetPath, errors: [], receipt };
}

/**
 * Weekly #8 (U1 carry-over): verify owner-rooted vendor-index.json tree hashes and
 * script-hash locks fail-closed via skill-scan-core.mjs.
 */
export function verifyVendorIndex(root, { indexPath = null, vendorDir = null } = {}) {
	const absRoot = path.resolve(root);
	const indexFile = indexPath ? path.resolve(absRoot, indexPath) : path.join(absRoot, 'vendor-index.json');
	const loaded = loadVendorIndex(indexFile, { cwd: absRoot });
	if (!loaded.ok) {
		return {
			ok: false,
			exitCode: loaded.exitCode || EXIT_CODES.ERROR,
			indexPath: indexFile,
			vendorDir: null,
			checked: 0,
			entries: [],
			findings: [],
			error: loaded.error,
		};
	}
	let resolvedVendorDir = vendorDir ? path.resolve(absRoot, vendorDir) : null;
	if (!resolvedVendorDir) {
		try {
			const cfg = JSON.parse(fs.readFileSync(path.join(absRoot, 'kit.config.json'), 'utf8'));
			if (cfg && cfg.vendor && typeof cfg.vendor.dir === 'string' && cfg.vendor.dir.trim()) {
				resolvedVendorDir = path.resolve(absRoot, cfg.vendor.dir);
			}
		} catch { /* fall back */ }
	}
	if (!resolvedVendorDir) resolvedVendorDir = path.resolve(absRoot, '../kit-vendor');

	const entries = [];
	const findings = [];
	let checked = 0;
	for (const [section, map] of [['plugins', loaded.index.plugins], ['skillGroups', loaded.index.skillGroups]]) {
		const sub = section === 'plugins' ? 'plugins' : 'skills';
		for (const [name, entry] of Object.entries(map)) {
			checked += 1;
			const vRes = verifyVendorEntry(resolvedVendorDir, loaded.index, section, name);
			if (!vRes.ok) {
				findings.push({ section, name, rule: 'VENDOR_TREE_HASH', detail: vRes.reason || 'vendor entry verification failed' });
				entries.push({ section, name, ok: false, reason: vRes.reason });
				continue;
			}
			const hasScriptMap = Object.hasOwn(entry, 'scriptHashes') && entry.scriptHashes !== undefined;
			if (hasScriptMap && (entry.scriptHashes === null || typeof entry.scriptHashes !== 'object' || Array.isArray(entry.scriptHashes))) {
				findings.push({ section, name, rule: 'R1_INVALID_SCRIPT_HASHES', detail: `${section}.${name} has invalid scriptHashes map` });
				entries.push({ section, name, ok: false, reason: 'invalid scriptHashes map' });
				continue;
			}
			const folder = path.join(resolvedVendorDir, sub, name);
			const allowedScriptHashes = hasScriptMap ? entry.scriptHashes : null;
			const scan = scanSkillTree(folder, { allowedScriptHashes });
			const entryFindings = [...scan.findings];
			if (hasScriptMap) {
				for (const rel of Object.keys(entry.scriptHashes)) {
					if (!Object.hasOwn(scan.fileHashes, rel)) {
						entryFindings.push({ file: rel, line: 0, rule: 'R1_MISSING_HASHED_SCRIPT', detail: `hashed script missing from ${section}.${name}: ${rel}` });
					}
				}
			}
			if (entryFindings.length > 0) {
				for (const f of entryFindings) findings.push({ section, name, ...f });
				entries.push({ section, name, ok: false, findings: entryFindings });
			} else {
				entries.push({ section, name, ok: true, treeHash: vRes.treeHash });
			}
		}
	}
	const ok = findings.length === 0;
	return {
		ok,
		exitCode: ok ? EXIT_CODES.CLEAN : EXIT_CODES.POLICY_BLOCK,
		indexPath: indexFile,
		vendorDir: resolvedVendorDir,
		checked,
		entries,
		findings,
	};
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|woff2?|ttf|eot|mp[34]|wav|wasm|exe|dll|so|dylib)$/i;
const JS_SYNTAX_EXT = /\.(js|mjs|cjs)$/i;
const LANE_TEST_FILE = /^tests\/.*\.test\.mjs$/;

/**
 * Fast shift-left lane parity checks (#256): pure-ASCII scan and node --check on changed files,
 * twin byte-identity summary, and bounded test-check --static-only --files (at most 2 test files).
 */
export function laneParity(root, { base = null, files = null, runTestCheck = true } = {}) {
	const absRoot = path.resolve(root);
	let resolvedBase = null;
	try { resolvedBase = base ? commitOf(absRoot, base) : commitOf(absRoot, 'HEAD'); } catch { resolvedBase = null; }
	let changedFiles = [];
	if (Array.isArray(files)) {
		changedFiles = [...new Set(files.map((f) => String(f).trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '')).filter(Boolean))];
	} else {
		const seen = new Set();
		const diffRef = resolvedBase || 'HEAD';
		const tracked = read(absRoot, ['diff', '--name-only', '--no-renames', '--diff-filter=AM', diffRef]);
		if (tracked.status === 0) {
			for (const line of String(tracked.stdout || '').split(/\r?\n/)) {
				const f = line.trim().replace(/\\/g, '/');
				if (f) seen.add(f);
			}
		}
		const untracked = read(absRoot, ['ls-files', '--others', '--exclude-standard']);
		if (untracked.status === 0) {
			for (const line of String(untracked.stdout || '').split(/\r?\n/)) {
				const f = line.trim().replace(/\\/g, '/');
				if (f && !f.startsWith('.t3/')) seen.add(f);
			}
		}
		changedFiles = [...seen].sort();
	}
	const existing = changedFiles.filter((f) => {
		const abs = path.join(absRoot, f);
		try { return fs.lstatSync(abs).isFile(); } catch { return false; }
	});
	const checks = [];

	// 1. Pure ASCII check on changed text files.
	const asciiBad = [];
	for (const rel of existing) {
		if (BINARY_EXT.test(rel)) continue;
		const buf = fs.readFileSync(path.join(absRoot, rel));
		for (let i = 0; i < buf.length; i++) {
			if (buf[i] > 0x7f) {
				const line = buf.subarray(0, i).toString('latin1').split('\n').length;
				asciiBad.push(`${rel}:${line} non-ASCII byte 0x${buf[i].toString(16)}`);
				break;
			}
		}
	}
	checks.push({
		id: 'ascii',
		status: asciiBad.length ? 'fail' : 'pass',
		output: asciiBad.join('\n'),
	});

	// 2. node --check syntax check on changed JS/MJS/CJS files.
	const jsFiles = existing.filter((f) => JS_SYNTAX_EXT.test(f));
	const syntaxBad = [];
	for (const rel of jsFiles) {
		const ran = spawnSync(process.execPath, ['--check', path.join(absRoot, rel)], { cwd: absRoot, encoding: 'utf8', timeout: 30000, windowsHide: true });
		if (ran.status !== 0) {
			syntaxBad.push(`${rel}: ${(ran.stderr || ran.stdout || `exit ${ran.status}`).trim()}`);
		}
	}
	checks.push({
		id: 'syntax',
		status: syntaxBad.length ? 'fail' : (jsFiles.length ? 'pass' : 'skip'),
		output: syntaxBad.join('\n'),
	});

	// 3. Twin byte-identity summary.
	const twins = [];
	for (const [source, copy] of TWINS) {
		const a = bytesOf(path.join(absRoot, source));
		const b = bytesOf(path.join(absRoot, copy));
		if (!a && !b) continue;
		twins.push({ source, copy, same: Boolean(a && b && a.equals(b)) });
	}
	const badTwins = twins.filter((t) => !t.same);
	checks.push({
		id: 'twins',
		status: badTwins.length ? 'fail' : 'pass',
		output: badTwins.map((t) => `${t.copy} differs from ${t.source}`).join('\n'),
	});

	// 4. Bounded test-check --static-only --files (at most 2 changed test files).
	const testFiles = existing.filter((f) => LANE_TEST_FILE.test(f));
	const tcScript = path.join(SELF_ROOT, 'scripts', 'test-check.mjs');
	if (!runTestCheck || !testFiles.length || !resolvedBase || !fs.existsSync(tcScript)) {
		checks.push({ id: 'test-check', status: 'skip', output: '' });
	} else if (testFiles.length > 2) {
		checks.push({ id: 'test-check', status: 'warn', output: `${testFiles.length} changed test files exceeds K150 local cap of 2; pass --files <1..2 files>` });
	} else {
		const ran = spawnSync(process.execPath, [tcScript, resolvedBase, '--static-only', '--strict', '--files', testFiles.join(',')], {
			cwd: absRoot,
			encoding: 'utf8',
			timeout: 60000,
			maxBuffer: MAX_BUFFER,
			windowsHide: true,
		});
		checks.push({
			id: 'test-check',
			status: ran.status === 0 ? 'pass' : 'fail',
			output: ran.status === 0 ? '' : `${ran.stdout || ''}${ran.stderr || ''}`.trim().slice(-4000),
		});
	}

	const ok = checks.every((c) => c.status !== 'fail');
	return { ok, base: resolvedBase, changedFiles: existing, checks };
}

function ciParity(root, given, asJson, opts = {}) {
	// Only the kit's own tree has these checks: another project's same-named scripts are never run from here.
	let results = [];
	if (isKitTree(root)) {
		const fetchWarn = (given || process.env.BASE_SHA) ? null : fetchOriginMain(root);
		const base = parityBase(root, given);
		const dir = fs.realpathSync.native(kitTemp.makeTemp('kit-ci-parity-'));
		try {
			unpackBase(root, base, dir);
			results = treeChecks(root, dir, base, opts);
		} finally {
			kitTemp.removeTemp(dir);
		}
		if (fetchWarn) results.unshift(fetchWarn);
	}
	const failed = results.filter((r) => r.status === 'fail');
	const advised = results.filter((r) => r.status !== 'fail' && r.output && r.output.trim());
	const warned = results.filter((r) => r.status === 'warn');
	if (asJson) console.log(JSON.stringify({ ok: failed.length === 0, checks: results }));
	else {
		for (const r of failed) console.log(`FAIL  ${r.id}\n${r.output}`);
		for (const r of advised) console.log(`${r.status === 'warn' ? 'WARN' : 'NOTE'}  ${r.id}\n${r.output}`);
		const warnTail = warned.length ? `, ${warned.length} warned` : '';
		console.log(results.length ? `verify --ci-parity: ${failed.length ? 'FAIL' : 'pass'} (${results.filter((r) => r.status === 'pass').length} passed, ${failed.length} failed${warnTail})` : 'verify --ci-parity: not the kit tree, no tracked-tree check to run');
	}
	return failed.length ? 1 : 0;
}

function deltaParity(root, given, asJson, opts = {}) {
	const base = parityBase(root, given);
	let results;
	if (isKitTree(root)) {
		const dir = fs.realpathSync.native(kitTemp.makeTemp('kit-delta-parity-'));
		try {
			unpackBase(root, base, dir, ['scripts', 'project', 'user']);
			results = deltaParityChecks(root, dir, base, { ...opts, noExec: true });
		} finally {
			kitTemp.removeTemp(dir);
		}
	} else {
		results = deltaParityChecks(root, null, base, { ...opts, noExec: true });
	}
	const failed = results.filter((r) => r.status === 'fail');
	const advised = results.filter((r) => r.status !== 'fail' && r.output && r.output.trim());
	const warned = results.filter((r) => r.status === 'warn');
	if (asJson) console.log(JSON.stringify({ ok: failed.length === 0, base, checks: results }));
	else {
		for (const r of failed) console.log(`FAIL  ${r.id}\n${r.output}`);
		for (const r of advised) console.log(`${r.status === 'warn' ? 'WARN' : 'NOTE'}  ${r.id}\n${r.output}`);
		const warnTail = warned.length ? `, ${warned.length} warned` : '';
		console.log(`verify --delta-parity: ${failed.length ? 'FAIL' : 'pass'} (${results.filter((r) => r.status === 'pass').length} passed, ${failed.length} failed${warnTail})`);
	}
	return failed.length ? 1 : 0;
}

const RECEIPTS_MAX_BYTES = 1048576;

// Before an append would near the size cap (which makes the file unreadable, a fault for every later check), the oldest
// rows are dropped, byte for byte, so the newest rows and their signatures stay as written. The file is replaced whole.
function compactReceipts(file, incomingBytes) {
	let size;
	try { size = fs.statSync(file).size; } catch (e) { if (e.code === 'ENOENT') return; throw e; }
	if (size + incomingBytes <= RECEIPTS_MAX_BYTES * 0.75) return;
	const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
	const kept = [];
	let total = incomingBytes;
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const n = Buffer.byteLength(lines[i]) + 1;
		if (total + n > RECEIPTS_MAX_BYTES * 0.5) break;
		kept.unshift(lines[i]);
		total += n;
	}
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
		fs.renameSync(tmp, file);
	} catch (e) {
		try { fs.unlinkSync(tmp); } catch { /* no temp file was made */ }
		throw e;
	}
}

function resolveTrustedBase(root, baseRef) {
	if (/^[0-9a-f]{40}$/i.test(String(baseRef || ''))) return String(baseRef);
	if (baseRef) {
		const r = read(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`]);
		if (r.status === 0 && /^[0-9a-f]{40}$/i.test(r.stdout.trim())) return r.stdout.trim();
		return null;
	}
	const sym = read(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
	const candidates = [];
	if (sym.status === 0 && sym.stdout.trim()) candidates.push(sym.stdout.trim());
	candidates.push('origin/main', 'origin/master', 'main', 'master');
	for (const ref of candidates) {
		const r = read(root, ['merge-base', 'HEAD', ref]);
		const sha = r.status === 0 ? r.stdout.trim() : '';
		if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
	}
	return null;
}

function readReceiptsFile(commonDir) {
	const dir = path.join(path.resolve(commonDir), 'kit-memory');
	if (hasSymlinkAncestor(dir, commonDir)) {
		return { ok: false, hookFault: true, error: `kit-memory traverses symlink/junction: ${dir}`, rows: [] };
	}
	const file = path.join(dir, 'receipts.jsonl');
	try {
		const st = assertSafeRegularFile(file, { maxBytes: RECEIPTS_MAX_BYTES, stopAt: commonDir });
		if (!st) return { ok: true, hookFault: false, file, rows: [] };
	} catch (err) {
		return { ok: false, hookFault: true, file, error: String((err && err.message) || err), rows: [] };
	}
	let raw;
	try {
		raw = fs.readFileSync(file, 'utf8');
	} catch (err) {
		return { ok: false, hookFault: true, file, error: String((err && err.message) || err), rows: [] };
	}
	const rows = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			return { ok: false, hookFault: true, file, error: 'corrupt JSONL line in receipts.jsonl', rows: [] };
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return { ok: false, hookFault: true, file, error: 'non-object row in receipts.jsonl', rows: [] };
		}
		rows.push(parsed);
	}
	return { ok: true, hookFault: false, file, rows };
}

/**
 * S5 CI Q(u) re-verification of <commonDir>/kit-memory/receipts.jsonl.
 * When local red-run.key is present (or requireKey is true), every row's HMAC is verified fail-closed (exitCode 2).
 * In CI without a local red-run.key and requireKey=false, schema/shape validation runs and hmacVerified is false.
 */
export function verifyQualityReceipts(root, { claudeHome = null, requireKey = false } = {}) {
	const common = checkCommonDir(root);
	if (!common.ok) return { ok: false, exitCode: 2, hookFault: true, checked: 0, hmacVerified: false, errors: common.errors };
	const loaded = readReceiptsFile(common.commonDir);
	if (!loaded.ok) return { ok: false, exitCode: 2, hookFault: true, checked: 0, hmacVerified: false, errors: [loaded.error] };
	const key = readRedRunKey([root, common.commonDir], { claudeHome: claudeHome || undefined });
	if (requireKey && loaded.rows.length > 0 && !key) {
		return { ok: false, exitCode: 2, hookFault: true, checked: loaded.rows.length, hmacVerified: false, errors: ['red-run.key missing; cannot verify receipt HMACs'] };
	}
	const errors = [];
	for (let i = 0; i < loaded.rows.length; i += 1) {
		const row = loaded.rows[i];
		const shape = validateMemoryOutcomeRow(row);
		if (!shape.ok) {
			errors.push(`row ${i}: ${shape.errors.join('; ')}`);
			continue;
		}
		if (key) {
			if (!row.hmac || !verifyMemoryRow(row, key)) {
				errors.push(`row ${i}: hmac verification failed`);
			}
		}
	}
	if (errors.length > 0) return { ok: false, exitCode: 2, hookFault: true, checked: loaded.rows.length, hmacVerified: Boolean(key), errors };
	return { ok: true, exitCode: 0, hookFault: false, checked: loaded.rows.length, hmacVerified: Boolean(key), errors: [] };
}

/** Ring 3 1-process pre-commit memory check & --no-verify CI backstop. */
export function memoryPreCommitCheck({ root, baseSha = null, staged = true, ack = [], claudeHome = null, sessionId = 'pre-commit' } = {}) {
	try {
		if (isMemoryKilled({ repoRoot: root, claudeHome })) {
			return { ok: true, killed: true, exitCode: 0, hookFault: false, bytes: 0, text: '', matched: [], late: false };
		}
		const common = checkCommonDir(root);
		if (!common.ok) {
			return { ok: false, killed: false, exitCode: 2, hookFault: true, bytes: 0, text: '', matched: [], late: false, error: common.errors.join('; ') };
		}
		const loaded = readReceiptsFile(common.commonDir);
		if (!loaded.ok) {
			return { ok: false, killed: false, exitCode: 2, hookFault: true, bytes: 0, text: '', matched: [], late: false, error: loaded.error };
		}
		const resolvedBase = resolveTrustedBase(root, baseSha);
		if (!resolvedBase) {
			if (baseSha || !staged) {
				return { ok: false, killed: false, exitCode: 2, hookFault: true, bytes: 0, text: '', matched: [], late: false, error: 'trusted base commit could not be resolved' };
			}
			return { ok: true, killed: false, exitCode: 0, hookFault: false, bytes: 0, text: '', matched: [], late: false };
		}
		const diffArgs = staged
			? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
			: ['diff', '--name-only', '--diff-filter=ACMR', `${resolvedBase}...HEAD`];
		const diffRes = read(root, [...diffArgs, '-z']);
		if (diffRes.status !== 0) {
			return { ok: false, killed: false, exitCode: 2, hookFault: true, bytes: 0, text: '', matched: [], late: false, error: String(diffRes.stderr || 'git diff failed').trim() };
		}
		const files = diffRes.stdout.split('\0').filter(Boolean);
		if (files.length === 0) {
			return { ok: true, killed: false, exitCode: 0, hookFault: false, bytes: 0, text: '', matched: [], late: false };
		}
		const shelf = loadShelf({ repoRoot: root, commonDir: common.commonDir, baseSha: resolvedBase });
		const trapsOnly = shelf.cards.filter((c) => c && c.kind === 'trap');
		const ranked = rankCards(trapsOnly, { files });
		if (ranked.length === 0) {
			return { ok: true, killed: false, exitCode: 0, hookFault: false, bytes: 0, text: '', matched: [], late: false };
		}
		const delivery = formatDelivery(ranked, { stage: 'preCommit' });
		// One listing of the index (or of HEAD) gives every blob id at once; a per-file lookup would spawn git once per file.
		const listing = staged ? read(root, ['ls-files', '--stage', '-z']) : read(root, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
		if (listing.status !== 0) {
			return { ok: false, killed: false, exitCode: 2, hookFault: true, bytes: 0, text: '', matched: [], late: false, error: String(listing.stderr || 'git blob listing failed').trim() };
		}
		const wanted = new Set(files);
		const blobMap = {};
		for (const entry of listing.stdout.split('\0')) {
			const m = staged ? /^\d+ ([0-9a-f]+) 0\t([\s\S]+)$/.exec(entry) : /^\d+ \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
			if (m && wanted.has(m[2])) blobMap[m[2]] = m[1];
		}
		const blobRaw = Object.keys(blobMap).sort().map((f) => `${f}:${blobMap[f]}`).join('\n');
		const blobHash = crypto.createHash('sha256').update(blobRaw).digest('hex');
		const ackSet = new Set((Array.isArray(ack) ? ack : []).map((s) => String(s).trim()).filter(Boolean));
		const matched = ranked.map((r) => ({ id: r.card.id, sev: r.card.sev ?? 1, score: r.score }));

		// Inspect existing receipts for current blob acks vs stale prior blob acks (late:true). With the signing key here, an
		// ack row that is malformed or whose HMAC does not verify is a forgery: the check fails closed (exit 2).
		const key = readRedRunKey([root, common.commonDir], { claudeHome: claudeHome || undefined });
		const ackedForBlob = new Set();
		const ackedPriorBlob = new Set();
		for (let i = 0; i < loaded.rows.length; i += 1) {
			const row = loaded.rows[i];
			if (row.kind !== 'mem:ack') continue;
			if (key) {
				const shape = validateMemoryOutcomeRow(row);
				if (!shape.ok || !verifyMemoryRow(row, key)) {
					return { ok: false, killed: false, exitCode: 2, hookFault: true, bytes: 0, text: '', matched: [], late: false, error: `receipts.jsonl row ${i}: mem:ack row failed verification${shape.ok ? ' (hmac)' : `: ${shape.errors.join('; ')}`}` };
				}
			}
			if (typeof row.cardId !== 'string') continue;
			if (row.outcome === blobHash) ackedForBlob.add(row.cardId);
			else ackedPriorBlob.add(row.cardId);
		}
		let late = false;
		const memDir = path.join(path.resolve(common.commonDir), 'kit-memory');
		const receiptsPath = path.join(memDir, 'receipts.jsonl');
		const unacked = [];
		for (const m of matched) {
			if (ackedForBlob.has(m.id)) continue;
			if (ackSet.has(m.id)) {
				fs.mkdirSync(memDir, { recursive: true });
				const baseRow = {
					at: new Date().toISOString(),
					kind: 'mem:ack',
					sessionId: String(sessionId || 'pre-commit').slice(0, 48),
					cardId: m.id,
					stage: staged ? 'preCommit' : 'backstop',
					outcome: blobHash,
					bytes: delivery.bytes,
				};
				const row = key ? signMemoryRow(baseRow, key, 'k1') : baseRow;
				const rowLine = `${JSON.stringify(row)}\n`;
				compactReceipts(receiptsPath, Buffer.byteLength(rowLine));
				fs.appendFileSync(receiptsPath, rowLine, { encoding: 'utf8', mode: 0o600 });
				ackedForBlob.add(m.id);
				continue;
			}
			if (ackedPriorBlob.has(m.id)) late = true;
			if (m.sev >= 5) unacked.push(m);
		}
		const exitCode = unacked.length > 0 ? 1 : 0;
		return { ok: exitCode === 0, killed: false, exitCode, hookFault: false, bytes: delivery.bytes, text: delivery.text, matched, unacked, late };
	} catch (err) {
		return { ok: false, killed: false, exitCode: 2, hookFault: true, bytes: 0, text: '', matched: [], late: false, error: String((err && err.message) || err) };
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
	if (args.includes('--memory-pre-commit') || args.includes('--memory-backstop')) {
		const staged = args.includes('--staged') || args.includes('--memory-pre-commit') && !args.includes('--memory-backstop');
		const baseArg = args.includes('--memory-backstop') ? opt('--memory-backstop') : opt('--base');
		const acks = [];
		for (let i = 0; i < args.length; i += 1) {
			if (args[i] === '--ack' && args[i + 1]) acks.push(args[i + 1]);
		}
		const res = memoryPreCommitCheck({ root, baseSha: baseArg && !baseArg.startsWith('-') ? baseArg : null, staged, ack: acks });
		if (asJson) console.log(JSON.stringify(res));
		else if (res.hookFault) process.stderr.write(`memory pre-commit fault: ${res.error}\n`);
		else if (res.exitCode === 1) process.stderr.write(`Memory pre-commit traps (re-run with --ack <id>):\n${res.text}\n`);
		return res.exitCode;
	}
	if (args.includes('--verify-q')) {
		const res = verifyQualityReceipts(root, { requireKey: args.includes('--require-key') });
		if (asJson) console.log(JSON.stringify(res));
		else console.log(`verify --verify-q: ${res.ok ? 'pass' : 'FAIL'} (${res.checked} receipt(s))`);
		return res.exitCode;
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
	if (args.includes('--vendor-index')) {
		const idxArg = opt('--vendor-index');
		const res = verifyVendorIndex(root, {
			indexPath: idxArg && !idxArg.startsWith('-') ? idxArg : null,
			vendorDir: opt('--vendor-dir') || null,
		});
		if (asJson) console.log(JSON.stringify(res));
		else {
			if (res.error) process.stderr.write(`verify --vendor-index fault: ${res.error}\n`);
			for (const f of res.findings) process.stderr.write(`FAIL  ${f.section}/${f.name}  ${f.rule}: ${f.detail}\n`);
			console.log(`verify --vendor-index: ${res.ok ? 'pass' : 'FAIL'} (${res.checked} entries, ${res.findings.length} findings)`);
		}
		return res.exitCode;
	}
	if (args.includes('--mint-m4b')) {
		const given = opt('--mint-m4b');
		const base = parityBase(root, given && !given.startsWith('-') ? given : undefined);
		const res = mintVerifiedM4bReceipt(root, {
			baseSha: base,
			receiptPath: opt('--receipt') || null,
			extraArgs: args,
		});
		if (asJson) console.log(JSON.stringify(res));
		else if (!res.ok) process.stderr.write(`verify --mint-m4b FAIL (${res.code}): ${(res.errors || []).join('; ')}\n`);
		else console.log(`verify --mint-m4b: ${res.skipped ? 'skip (docs-only)' : `minted ${res.path}`}`);
		return res.exitCode;
	}
	if (args.includes('--m4b-parity')) {
		const given = opt('--m4b-parity');
		const base = parityBase(root, given && !given.startsWith('-') ? given : undefined);
		const res = checkPush1Parity(root, base, {
			receiptPath: opt('--receipt') || null,
			consumeM8Nonce: args.includes('--consume-nonce'),
		});
		if (asJson) console.log(JSON.stringify(res));
		else console.log(`verify --m4b-parity: ${res.ok ? 'pass' : 'FAIL'} (M4b=${res.m4b.code}, M8=${res.m8.code})`);
		return res.ok ? 0 : 1;
	}
	if (args.includes('--lane-parity')) {
		const given = opt('--lane-parity');
		const baseArg = given && !given.startsWith('-') ? given : opt('--base');
		const filesArg = opt('--files');
		const filesList = filesArg && !filesArg.startsWith('-') ? filesArg.split(',').map((s) => s.trim()).filter(Boolean) : null;
		const out = laneParity(root, { base: baseArg || null, files: filesList });
		if (asJson) console.log(JSON.stringify(out));
		else {
			for (const c of out.checks) {
				if (c.status === 'fail' || c.status === 'warn') console.log(`${c.status.toUpperCase()}  ${c.id}${c.output ? `\n${c.output}` : ''}`);
			}
			const passed = out.checks.filter((c) => c.status === 'pass').length;
			const failed = out.checks.filter((c) => c.status === 'fail').length;
			console.log(`verify --lane-parity: ${out.ok ? 'pass' : 'FAIL'} (${passed} passed, ${failed} failed, ${out.changedFiles.length} file(s))`);
		}
		return out.ok ? 0 : 1;
	}
	if (args.includes('--ci-parity')) {
		const given = opt('--ci-parity');
		return ciParity(root, given && !given.startsWith('-') ? given : undefined, asJson, {
			prBody: opt('--pr-body'),
			prTitle: opt('--pr-title'),
			receiptPath: opt('--receipt') || null,
		});
	}
	if (args.includes('--delta-parity')) {
		const given = opt('--delta-parity');
		return deltaParity(root, given && !given.startsWith('-') ? given : undefined, asJson, {
			prBody: opt('--pr-body'),
			prTitle: opt('--pr-title'),
		});
	}
	if (args.includes('--closure')) {
		const rest = args.filter((a) => a !== '--closure');
		const ran = spawnSync(process.execPath, [path.join(SELF_ROOT, 'scripts', 'pre-pr-closure.mjs'), ...rest], { cwd: root, encoding: 'utf8', timeout: 90000, maxBuffer: MAX_BUFFER, windowsHide: true });
		process.stdout.write(ran.stdout || '');
		process.stderr.write(ran.stderr || '');
		if (ran.status === null) throw new CannotRun(`the closure check did not finish: ${ran.error ? ran.error.message : ran.signal}`);
		return ran.status;
	}
	throw new CannotRun('usage: verify.mjs --quick | --lane-parity [<base>] | --seat-tuple | --motion <base> | --base-parity <base> | --ci-parity [<base>] | --delta-parity [<base>] | --closure | --doc-freshness <base>');
}

if (isMain(import.meta.url, process.argv[1])) {
	try {
		process.exitCode = main(process.argv.slice(2));
	} catch (e) {
		console.error(`verify could not run: ${e.message}`);
		process.exitCode = 2;
	}
}
