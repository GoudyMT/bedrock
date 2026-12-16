#!/usr/bin/env node
// EVT-0445 recall order linter: validates the draft-PR CI-before-recall DAG as data, pins recall.mjs graded-tree vs
// safe release-meta hash coverage, verifies ci.yml ready_for_review + exact DRAFT=="true" recall branch + order-lint
// wiring + merge-gate F1, and replays .git/shadow/shadow-evt-0445-order-flip.jsonl with strict lstatSync refusal.
//
// Usage: node scripts/order-lint.mjs [--root <dir>] [--shadow <path>] [--json]
// Exit: 0 clean, 1 lint/replay/security fault, 2 bad arguments.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ORDER_NODES = Object.freeze([
	'draft-pr',
	'full-ci-green',
	'sweep-fixes-done',
	'recall',
	'receipt-push',
	'ready-for-review',
	'non-draft-kit-tests',
	'merge-gate',
]);

export const ORDER_EDGES = Object.freeze([
	Object.freeze({ from: 'draft-pr', to: 'full-ci-green', rule: 'NG#239', why: 'draft PR runs full CI while recall receipt is owed' }),
	Object.freeze({ from: 'full-ci-green', to: 'sweep-fixes-done', rule: 'NG#239', why: 'CI fixes and sweep fixes finish before recall starts' }),
	Object.freeze({ from: 'sweep-fixes-done', to: 'recall', rule: 'NG#239', why: 'recall starts only after head CI is green and sweep fixes are done' }),
	Object.freeze({ from: 'recall', to: 'receipt-push', rule: 'NG#242', why: 'receipt is pushed before Ready and no graded-tree edit follows' }),
	Object.freeze({ from: 'receipt-push', to: 'ready-for-review', rule: 'NG#240', why: 'Ready flip triggers ready_for_review CI with DRAFT=false' }),
	Object.freeze({ from: 'ready-for-review', to: 'non-draft-kit-tests', rule: 'NG#240', why: 'ready_for_review runs full non-draft kit-tests including recall gate' }),
	Object.freeze({ from: 'non-draft-kit-tests', to: 'merge-gate', rule: 'NG#240', why: 'merge-gate requires non-draft kit-tests success on headRefOid (F1)' }),
]);

export const HASH_TABLE = Object.freeze({
	graded: Object.freeze([
		'rules/core.md',
		'project/AGENTS.md',
		'user/CLAUDE.md',
		'scripts/kit.mjs',
		'scripts/recall.mjs',
		'scripts/recall-score.mjs',
		'scripts/recall-behave.mjs',
		'docs/evals/recall-questions.md',
		'docs/evals/recall-scorer-brief.md',
		'docs/evals/behaviour-scenarios.json',
	]),
	scoredTreeOnly: Object.freeze([
		'project/.claude/guard-outward.cjs',
		'project/.claude/guard-read.cjs',
		'project/.claude/settings.json',
		'user/kit-hooks/holds.json',
		'user/agents/reviewer.md',
		'user/skills/pr-body/SKILL.md',
	]),
	safeMeta: Object.freeze([
		'VERSION',
		'CHANGELOG.md',
		'README.md',
		'.github/workflows/ci.yml',
		'scripts/verify.mjs',
		'docs/builds/2.3.1.json',
		'docs/builds/2.3.1.closeout.json',
		'docs/builds/2.3.1.cutover.json',
		'docs/rule-map.json',
		'docs/evals/results/recall-scores.md',
	]),
});

export const SHADOW_CONTRACT = Object.freeze({
	relPath: 'shadow/shadow-evt-0445-order-flip.jsonl',
	maxBytes: 400,
	rollbackLatchPath: null,
	requiredFields: Object.freeze([
		'at',
		'canary',
		'order',
		'ciGreenAtRecall',
		'recallRuns',
		'wastedMin',
		'lint',
		'hookFault',
		'rowSha256',
	]),
});

const REQUIRED_PATHS = Object.freeze([
	['draft-pr', 'full-ci-green'],
	['full-ci-green', 'recall'],
	['recall', 'receipt-push'],
	['receipt-push', 'ready-for-review'],
	['ready-for-review', 'non-draft-kit-tests'],
	['non-draft-kit-tests', 'merge-gate'],
]);

function reachable(adj, start, target) {
	const seen = new Set();
	const stack = [start];
	while (stack.length) {
		const cur = stack.pop();
		if (cur === target) return true;
		if (seen.has(cur)) continue;
		seen.add(cur);
		for (const next of adj.get(cur) || []) stack.push(next);
	}
	return false;
}

/** Validate the recall-order DAG encoded as data edges. */
export function checkEdges(edges = ORDER_EDGES) {
	const faults = [];
	if (!Array.isArray(edges) || edges.length === 0) {
		return { ok: false, faults: ['ORDER_EDGES must be a non-empty array'], order: [] };
	}
	const nodes = new Set();
	const adj = new Map();
	const indeg = new Map();
	const seenEdges = new Set();
	const ensure = (n) => {
		if (!nodes.has(n)) {
			nodes.add(n);
			adj.set(n, []);
			indeg.set(n, 0);
		}
	};
	for (const e of edges) {
		if (!e || typeof e.from !== 'string' || !e.from || typeof e.to !== 'string' || !e.to) {
			faults.push(`invalid edge entry: ${JSON.stringify(e)}`);
			continue;
		}
		if (e.from === e.to) {
			faults.push(`self-loop edge on ${e.from}`);
			continue;
		}
		const key = `${e.from}->${e.to}`;
		if (seenEdges.has(key)) {
			faults.push(`duplicate edge ${key}`);
			continue;
		}
		seenEdges.add(key);
		ensure(e.from);
		ensure(e.to);
		adj.get(e.from).push(e.to);
		indeg.set(e.to, indeg.get(e.to) + 1);
	}
	for (const req of ORDER_NODES) {
		if (!nodes.has(req)) faults.push(`missing required stage node: ${req}`);
	}
	const queue = [...nodes].filter((n) => indeg.get(n) === 0);
	const order = [];
	while (queue.length) {
		const n = queue.shift();
		order.push(n);
		for (const m of adj.get(n) || []) {
			const next = indeg.get(m) - 1;
			indeg.set(m, next);
			if (next === 0) queue.push(m);
		}
	}
	if (order.length !== nodes.size) {
		faults.push('cycle detected in ORDER_EDGES');
	} else {
		for (const [a, b] of REQUIRED_PATHS) {
			if (!reachable(adj, a, b)) {
				faults.push(`required precedence violated: ${a} must precede ${b}`);
			}
		}
	}
	return { ok: faults.length === 0, faults, order };
}

function loadRecallPatterns(root) {
	const file = path.join(root, 'scripts', 'recall.mjs');
	let text;
	try {
		text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
	} catch (e) {
		return { ok: false, faults: [`cannot read scripts/recall.mjs: ${e.code || e.message}`] };
	}
	const g = /^const GRADED = \/(.+)\/([a-z]*);$/m.exec(text);
	const tg = /^export const TEXT_GRADED = new RegExp\(`\(\?:\$\{GRADED\.source\}\)\|([^`]+)`, '([a-z]*)'\);$/m.exec(text);
	const hg = /^export const HARNESS_GRADED = \/(.+)\/([a-z]*);$/m.exec(text);
	const bgt = /^export const BEHAVE_GRADED_TREE = new RegExp\(`\(\?:\$\{TEXT_GRADED\.source\}\)\|\(\?:\$\{HARNESS_GRADED\.source\}\)`, '([a-z]*)'\);$/m.exec(text);
	const faults = [];
	if (!g) faults.push('scripts/recall.mjs: cannot parse GRADED regex');
	if (!tg) faults.push('scripts/recall.mjs: cannot parse TEXT_GRADED regex');
	if (!hg) faults.push('scripts/recall.mjs: cannot parse HARNESS_GRADED regex');
	if (!bgt) faults.push('scripts/recall.mjs: cannot parse BEHAVE_GRADED_TREE regex');
	if (faults.length) return { ok: false, faults };
	try {
		const gradedRe = new RegExp(g[1], g[2]);
		const tail = tg[1].replace(/\\\\/g, '\\');
		const textGradedRe = new RegExp(`(?:${gradedRe.source})|${tail}`, tg[2]);
		const harnessGradedRe = new RegExp(hg[1], hg[2]);
		const behaveTreeRe = new RegExp(`(?:${textGradedRe.source})|(?:${harnessGradedRe.source})`, bgt[1]);
		return { ok: true, faults: [], gradedRe, behaveTreeRe };
	} catch (e) {
		return { ok: false, faults: [`scripts/recall.mjs: invalid regex: ${e.message}`] };
	}
}

/** Verify recall.mjs graded vs scored-tree vs safe-meta hash table coverage (T2, T3, T4, C2). */
export function checkHashTable(root) {
	const pat = loadRecallPatterns(root);
	if (!pat.ok) return { ok: false, faults: pat.faults, gradedCount: 0, scoredTreeOnlyCount: 0, safeMetaCount: 0 };
	const faults = [];
	for (const rel of HASH_TABLE.graded) {
		if (!pat.gradedRe.test(rel)) faults.push(`hash table: ${rel} must match GRADED`);
		if (!pat.behaveTreeRe.test(rel)) faults.push(`hash table: ${rel} must match BEHAVE_GRADED_TREE`);
	}
	for (const rel of HASH_TABLE.scoredTreeOnly) {
		if (pat.gradedRe.test(rel)) faults.push(`hash table: ${rel} unexpectedly matches GRADED (expected scoredTreeOnly)`);
		if (!pat.behaveTreeRe.test(rel)) faults.push(`hash table: ${rel} must match BEHAVE_GRADED_TREE (T2/C2)`);
	}
	for (const rel of HASH_TABLE.safeMeta) {
		if (pat.gradedRe.test(rel) || pat.behaveTreeRe.test(rel)) faults.push(`hash table: release meta ${rel} must remain outside GRADED and BEHAVE_GRADED_TREE (T4)`);
	}
	return {
		ok: faults.length === 0,
		faults,
		gradedCount: HASH_TABLE.graded.length,
		scoredTreeOnlyCount: HASH_TABLE.scoredTreeOnly.length,
		safeMetaCount: HASH_TABLE.safeMeta.length,
	};
}

/** Check whether files edited after a recall receipt void the scored-tree hash (C2). */
export function checkAfterReceipt(changedFiles, root) {
	const pat = loadRecallPatterns(root);
	if (!pat.ok) return { ok: false, voided: [], safe: [], faults: pat.faults };
	const voided = [];
	const safe = [];
	for (const raw of Array.isArray(changedFiles) ? changedFiles : []) {
		const rel = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
		if (!rel) continue;
		if (pat.behaveTreeRe.test(rel)) voided.push(rel);
		else safe.push(rel);
	}
	const faults = voided.map((f) => `post-receipt edit voids scored-tree hash (C2 / NG #242): ${f}`);
	return { ok: faults.length === 0, voided, safe, faults };
}

function extractStep(text, stepName) {
	const marker = `- name: ${stepName}\n`;
	const at = text.indexOf(marker);
	if (at < 0) return null;
	const rest = text.slice(at + marker.length);
	const next = rest.search(/\n\s+- (?:name|uses):/);
	return next < 0 ? rest : rest.slice(0, next);
}

/** Verify .github/workflows/ci.yml trigger, draft-owed recall step, and order-lint wire (NG #240). */
export function checkCiTrigger(root) {
	const file = path.join(root, '.github', 'workflows', 'ci.yml');
	let ci;
	try {
		ci = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
	} catch (e) {
		return { ok: false, faults: [`cannot read .github/workflows/ci.yml: ${e.code || e.message}`] };
	}
	const faults = [];
	const prMatch = /^on:\n  pull_request:\n    branches: \[main\]\n    types: \[([^\]]+)\]$/m.exec(ci);
	if (!prMatch) {
		faults.push('ci.yml: missing on.pull_request.types block');
	} else {
		const types = prMatch[1].split(',').map((s) => s.trim());
		for (const req of ['opened', 'synchronize', 'reopened', 'ready_for_review']) {
			if (!types.includes(req)) faults.push(`ci.yml: pull_request.types missing ${req}`);
		}
	}

	const staticIdx = ci.search(/^  static:$/m);
	const staticText = staticIdx >= 0 ? ci.slice(staticIdx).split(/^  [a-z-]+:$/m)[1] ?? ci.slice(staticIdx) : '';
	const recall = extractStep(staticText, 'Rule changes carry a passing recall score');
	if (!recall) {
		faults.push('ci.yml: static job missing recall gate step');
	} else {
		if (!/DRAFT:\s*\$\{\{\s*github\.event\.pull_request\.draft\s*\}\}/.test(recall)) {
			faults.push('ci.yml: recall step missing DRAFT=${{ github.event.pull_request.draft }} env');
		}
		if (!/\[\s*"\$\{DRAFT:-\}"\s*=\s*"true"\s*\]|\[\s*"\$DRAFT"\s*=\s*"true"\s*\]/.test(recall)) {
			faults.push('ci.yml: recall step must match exact DRAFT == "true"');
		}
		if (!recall.includes('recall receipt owed (draft)')) {
			faults.push('ci.yml: recall step missing "recall receipt owed (draft)" message');
		}
		if (!/owner-accepted/.test(recall)) {
			faults.push('ci.yml: recall step must never swallow K198 owner-accepted');
		}
		if (!/behaviour-scenarios\\?\.json/.test(recall)) {
			faults.push('ci.yml: recall step must never swallow missing behaviour-scenarios.json');
		}
		if (/continue-on-error:\s*true|set\s+\+e|\|\|\s*(true|exit\s+0|:)(\s|$)/.test(recall)) {
			faults.push('ci.yml: recall step must remain fail-closed without continue-on-error or unconditional exit 0');
		}
	}

	const orderStep = extractStep(staticText, 'Order lint');
	if (!orderStep) {
		faults.push('ci.yml: static job missing Order lint step');
	} else {
		if (!orderStep.includes('scripts/order-lint.mjs')) {
			faults.push('ci.yml: Order lint step must run scripts/order-lint.mjs');
		}
		if (/continue-on-error:\s*true|set\s+\+e|\|\|\s*(true|exit\s+0|:)(\s|$)/.test(orderStep)) {
			faults.push('ci.yml: Order lint step must not soften failures');
		}
	}
	return { ok: faults.length === 0, faults };
}

/** Verify user/kit-tools/merge-gate.mjs enforces F1 non-draft kit-tests on headRefOid (NG #240). */
export function checkMergeGateF1(root) {
	const file = path.join(root, 'user', 'kit-tools', 'merge-gate.mjs');
	let src;
	try {
		src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
	} catch (e) {
		return { ok: false, faults: [`cannot read user/kit-tools/merge-gate.mjs: ${e.code || e.message}`] };
	}
	const faults = [];
	if (!/export function nonDraftKitTestsFaults\b/.test(src)) {
		faults.push('merge-gate.mjs: missing exported nonDraftKitTestsFaults (F1)');
	}
	if (!/ready_for_review/.test(src)) {
		faults.push('merge-gate.mjs: F1 check missing ready_for_review timeline guard');
	}
	if (!/check-runs\?check_name=kit-tests/.test(src)) {
		faults.push('merge-gate.mjs: F1 check missing headRefOid kit-tests check-runs lookup');
	}
	return { ok: faults.length === 0, faults };
}

/** Compute canonical SHA-256 hex for a shadow row object (excluding rowSha256). */
export function computeRowSha256(row) {
	const keys = Object.keys(row || {}).filter((k) => k !== 'rowSha256').sort();
	const canon = {};
	for (const k of keys) canon[k] = row[k];
	return crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}

/** Validate a single raw JSONL line against the shadow-evt-0445-order-flip contract. */
export function validateShadowRow(rawLine) {
	const faults = [];
	const line = String(rawLine ?? '');
	const bytes = Buffer.byteLength(line, 'utf8');
	if (bytes === 0) return { ok: false, faults: ['empty shadow row'], row: null };
	if (bytes > SHADOW_CONTRACT.maxBytes) {
		faults.push(`shadow row is ${bytes} B, over max ${SHADOW_CONTRACT.maxBytes} B`);
	}
	if (!/^[\x20-\x7e]+$/.test(line)) {
		faults.push('shadow row must be pure printable ASCII');
	}
	let row = null;
	try {
		row = JSON.parse(line);
	} catch (e) {
		faults.push(`shadow row is not valid JSON: ${e.message}`);
		return { ok: false, faults, row: null };
	}
	if (!row || typeof row !== 'object' || Array.isArray(row)) {
		faults.push('shadow row must be a JSON object');
		return { ok: false, faults, row: null };
	}
	if (typeof row.at !== 'string' || !row.at) faults.push('shadow row missing string field at');
	if (typeof row.canary !== 'boolean') faults.push('shadow row missing boolean field canary');
	if (typeof row.order !== 'string' || !row.order) faults.push('shadow row missing string field order');
	if (typeof row.ciGreenAtRecall !== 'boolean') faults.push('shadow row missing boolean field ciGreenAtRecall');
	if (!Number.isInteger(row.recallRuns) || row.recallRuns < 0) faults.push('shadow row missing non-negative integer recallRuns');
	if (typeof row.wastedMin !== 'number' || !Number.isFinite(row.wastedMin) || row.wastedMin < 0) faults.push('shadow row missing non-negative number wastedMin');
	if (row.lint !== 'pass' && row.lint !== 'fail') faults.push('shadow row lint must be "pass" or "fail"');
	if (typeof row.hookFault !== 'boolean') faults.push('shadow row missing boolean field hookFault');
	if (typeof row.rowSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.rowSha256)) faults.push('shadow row rowSha256 must be 64-char lowercase hex');
	else if (row.rowSha256 !== computeRowSha256(row)) faults.push('shadow row rowSha256 mismatch (tampered row)');
	if (Object.hasOwn(row, 'head') && (typeof row.head !== 'string' || !/^[0-9a-f]{12,40}$/.test(row.head))) {
		faults.push('shadow row head must be 12..40-char lowercase hex');
	}
	if (Object.hasOwn(row, 'rollbackLatchPath') && row.rollbackLatchPath !== null) {
		faults.push('shadow row rollbackLatchPath must be null (NG #242)');
	}
	return { ok: faults.length === 0, faults, row };
}

/** Replay .git/shadow/shadow-evt-0445-order-flip.jsonl with lstatSync symlink/junction/nlink!=1 refusal. */
export function replayShadowLog(logPath) {
	const faults = [];
	const parent = path.dirname(logPath);
	try {
		const pStat = fs.lstatSync(parent);
		if (pStat.isSymbolicLink()) {
			return { ok: false, present: true, rows: 0, nonCanary: 0, canaries: 0, hookFault: true, faults: [`shadow directory is a symlink/junction (refused): ${parent}`] };
		}
	} catch (e) {
		if (e.code === 'ENOENT') {
			return { ok: true, present: false, rows: 0, nonCanary: 0, canaries: 0, hookFault: false, faults: [] };
		}
		return { ok: false, present: false, rows: 0, nonCanary: 0, canaries: 0, hookFault: true, faults: [`cannot lstat shadow directory: ${e.code || e.message}`] };
	}

	let st;
	try {
		st = fs.lstatSync(logPath);
	} catch (e) {
		if (e.code === 'ENOENT') {
			return { ok: true, present: false, rows: 0, nonCanary: 0, canaries: 0, hookFault: false, faults: [] };
		}
		return { ok: false, present: false, rows: 0, nonCanary: 0, canaries: 0, hookFault: true, faults: [`cannot lstat shadow log: ${e.code || e.message}`] };
	}
	if (st.isSymbolicLink()) {
		return { ok: false, present: true, rows: 0, nonCanary: 0, canaries: 0, hookFault: true, faults: [`shadow log is a symlink/junction (refused): ${logPath}`] };
	}
	if (!st.isFile()) {
		return { ok: false, present: true, rows: 0, nonCanary: 0, canaries: 0, hookFault: true, faults: [`shadow log is not a regular file (refused): ${logPath}`] };
	}
	if (st.nlink !== 1) {
		return { ok: false, present: true, rows: 0, nonCanary: 0, canaries: 0, hookFault: true, faults: [`shadow log has nlink=${st.nlink} != 1 (hardlink refused): ${logPath}`] };
	}

	let text;
	try {
		text = fs.readFileSync(logPath, 'utf8');
	} catch (e) {
		return { ok: false, present: true, rows: 0, nonCanary: 0, canaries: 0, hookFault: true, faults: [`cannot read shadow log: ${e.code || e.message}`] };
	}

	const lines = text.split(/\r?\n/);
	let rows = 0;
	let nonCanary = 0;
	let canaries = 0;
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i];
		if (raw === '') continue;
		rows++;
		const v = validateShadowRow(raw);
		if (!v.ok) {
			for (const f of v.faults) faults.push(`shadow line ${i + 1}: ${f}`);
			continue;
		}
		if (v.row.canary) {
			canaries++;
		} else {
			nonCanary++;
			if (v.row.ciGreenAtRecall === false && Number(v.row.recallRuns || 0) > 0) {
				faults.push(`shadow line ${i + 1}: non-canary row has ciGreenAtRecall=false (C1 / NG #239)`);
			}
			if (v.row.hookFault === true) {
				faults.push(`shadow line ${i + 1}: non-canary row recorded hookFault=true`);
			}
		}
	}
	return { ok: faults.length === 0, present: true, rows, nonCanary, canaries, hookFault: false, faults };
}

function resolveCommonGitDir(root) {
	const dotGit = path.join(root, '.git');
	let st;
	try {
		st = fs.lstatSync(dotGit);
	} catch {
		return null;
	}
	if (st.isSymbolicLink()) return { symlink: dotGit };
	if (st.isDirectory()) return { dir: dotGit };
	if (!st.isFile()) return null;
	const first = fs.readFileSync(dotGit, 'utf8').split(/\r?\n/)[0] || '';
	const m = /^gitdir:\s*(.+)$/.exec(first.trim());
	if (!m) return null;
	const gitDir = path.resolve(root, m[1].trim());
	const commonFile = path.join(gitDir, 'commondir');
	try {
		const rel = fs.readFileSync(commonFile, 'utf8').trim();
		if (rel) return { dir: path.resolve(gitDir, rel) };
	} catch {
		/* standalone gitdir */
	}
	return { dir: gitDir };
}

/** Run all EVT-0445 order-lint checks on a repository root and optional shadow log path. */
export function lintRepo({ root = process.cwd(), shadowPath = null } = {}) {
	const resolvedRoot = path.resolve(root);
	const edges = checkEdges(ORDER_EDGES);
	const hashTable = checkHashTable(resolvedRoot);
	const ciTrigger = checkCiTrigger(resolvedRoot);
	const mergeGateF1 = checkMergeGateF1(resolvedRoot);

	let shadow;
	if (shadowPath) {
		shadow = replayShadowLog(path.resolve(shadowPath));
	} else {
		const gitInfo = resolveCommonGitDir(resolvedRoot);
		if (gitInfo?.symlink) {
			shadow = { ok: false, present: true, rows: 0, nonCanary: 0, canaries: 0, hookFault: true, faults: [`.git is a symlink/junction (refused): ${gitInfo.symlink}`] };
		} else if (gitInfo?.dir) {
			shadow = replayShadowLog(path.join(gitInfo.dir, SHADOW_CONTRACT.relPath));
		} else {
			shadow = { ok: true, present: false, rows: 0, nonCanary: 0, canaries: 0, hookFault: false, faults: [] };
		}
	}

	const faults = [...edges.faults, ...hashTable.faults, ...ciTrigger.faults, ...mergeGateF1.faults, ...shadow.faults];
	return { ok: faults.length === 0, faults, edges, hashTable, ciTrigger, mergeGateF1, shadow };
}

function parseCli(argv) {
	let root = process.cwd();
	let shadowPath = null;
	let asJson = false;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--json') {
			asJson = true;
		} else if (a === '--root') {
			const v = argv[++i];
			if (!v || v.startsWith('-')) throw new Error('usage: node scripts/order-lint.mjs [--root <dir>] [--shadow <path>] [--json]');
			root = v;
		} else if (a === '--shadow') {
			const v = argv[++i];
			if (!v || v.startsWith('-')) throw new Error('usage: node scripts/order-lint.mjs [--root <dir>] [--shadow <path>] [--json]');
			shadowPath = v;
		} else {
			throw new Error(`unknown option: ${a}`);
		}
	}
	return { root, shadowPath, asJson };
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
	let opts;
	try {
		opts = parseCli(process.argv.slice(2));
	} catch (e) {
		console.error(`order-lint: ${e.message}`);
		process.exit(2);
	}
	const res = lintRepo(opts);
	if (opts.asJson) {
		console.log(JSON.stringify(res));
	} else if (res.ok) {
		console.log(`order-lint: PASS (edges=${ORDER_EDGES.length}, hashTable=${res.hashTable.gradedCount}/${res.hashTable.scoredTreeOnlyCount}/${res.hashTable.safeMetaCount}, shadowRows=${res.shadow.rows})`);
	} else {
		console.log(`order-lint: FAIL (${res.faults.length} fault(s))`);
		for (const f of res.faults) console.log(`  - ${f}`);
	}
	process.exit(res.ok ? 0 : 1);
}
