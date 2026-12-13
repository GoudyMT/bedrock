#!/usr/bin/env node
// Reverse code-to-doc freshness (Intake #121 C5). Warning-only: an agent role or a skill flag that changed in
// base...head without its documentation is reported, never blocked. Every fact is read from the commit trees
// (git ls-tree and git cat-file --batch), never the working tree. Anything that cannot be read is a fault (exit 2),
// never a clean pass. Enforce mode is locked in code until the live shadow runs graduate (rule:outward-acts).
//
// Usage: node scripts/verify.mjs --doc-freshness <base> [--mode shadow|enforce] [--cid id] [--json]
import fs from 'node:fs';
import path from 'node:path';
import safeSpawn from '../user/kit-tools/safe-spawn.cjs';
import { commonDirFs } from '../project/.claude/cli.mjs';

/** Blocking stays off until canGraduate holds over real rows and the owner changes this constant. */
const GRADUATE_RUNS = 10;
const LATCH = 'c5-doc-freshness-rollback.json';
const LATCH_MAX = 4096;
const MAX_BUFFER = 64 * 1024 * 1024;
const CID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const AGENT_FILE = /^user\/agents\/([A-Za-z0-9_-]+)\.md$/;
const SKILL_SCRIPT = /^user\/skills\/([^/]+)\/([^/]+)\.(?:mjs|cjs|js)$/;
const SPAWN_CALL = /\b(?:spawnSync|spawn|execFileSync|execFile|execSync|exec|fork|git|gitRead|gitOut|tool|toolOut)\s*\(/g;
const FLAG_LITERAL = /(['"`])(--[a-z][a-z0-9-]*)(?:=[^'"`\n]*)?\1/g;

class Fault extends Error {
	constructor(code, message, hook = true) {
		super(message);
		this.code = code;
		this.hook = hook;
	}
}

const read = (root, args, opts = {}) => safeSpawn.gitRead(root, ['--no-replace-objects', ...args], { maxBuffer: MAX_BUFFER, ...opts });
const ascii = (text) => String(text).replace(/[^\x20-\x7e]/g, '?').slice(0, 160);

function checkRoot(root) {
	let st;
	try { st = fs.lstatSync(root); } catch { throw new Fault('BAD_ROOT', 'the root cannot be read'); }
	let linked = st.isSymbolicLink();
	if (!linked) { try { fs.readlinkSync(root); linked = true; } catch { /* a plain folder has no link target */ } }
	if (linked || !st.isDirectory()) throw new Fault('LINKED_ROOT', 'the root is a link or not a folder');
	const common = commonDirFs(root, root);
	if (!common) throw new Fault('NOT_GIT', 'the root is not a plain git checkout');
	return common;
}

function checkLatch(common) {
	const file = path.join(common, LATCH);
	let st;
	try { st = fs.lstatSync(file); } catch (e) {
		if (e.code === 'ENOENT') return;
		throw new Fault('BAD_LATCH', 'the rollback latch cannot be read');
	}
	if (st.isSymbolicLink() || !st.isFile() || st.size > LATCH_MAX) throw new Fault('BAD_LATCH', 'the rollback latch is a link, not a file or too large');
	let data;
	try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Fault('BAD_LATCH', 'the rollback latch is not JSON'); }
	if (!data || typeof data.tripped !== 'boolean') throw new Fault('BAD_LATCH', 'the rollback latch has no boolean tripped');
	return data.tripped;
}

// The explicit id wins over the Claude session id; an Antigravity id that says otherwise is a clash.
function pickCid(cid, env) {
	const agy = env.ANTIGRAVITY_CONVERSATION_ID || null;
	const chosen = cid ?? env.CLAUDE_CODE_SESSION_ID ?? agy ?? null;
	for (const id of [chosen, agy]) {
		if (id !== null && (typeof id !== 'string' || !CID_SHAPE.test(id))) throw new Fault('BAD_CID', 'the conversation id is not well formed');
	}
	if (agy !== null && chosen !== agy) throw new Fault('CID_CONFLICT', 'two different conversation ids are named');
	return chosen;
}

function commitOf(root, ref) {
	if (typeof ref !== 'string' || ref === '' || ref.startsWith('-') || ref.includes('\0')) throw new Fault('BAD_REF', 'a ref is empty or starts with a dash');
	const got = read(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { encoding: 'utf8' });
	if (got.status !== 0) throw new Fault('BAD_REF', `${ascii(ref)} names no commit here`);
	return got.stdout.trim();
}

/** path -> blob sha of one commit. */
function treeOf(root, commit) {
	const got = read(root, ['ls-tree', '-r', '-z', '--full-tree', commit], { encoding: 'utf8' });
	if (got.status !== 0) throw new Fault('GIT_LS_TREE_FAILED', 'a commit tree cannot be listed');
	const out = new Map();
	for (const row of got.stdout.split('\0')) {
		const m = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row);
		if (m) out.set(m[2], m[1]);
	}
	return out;
}

/** sha -> text, all blobs in one cat-file run. */
function blobs(root, shas) {
	const want = [...new Set(shas)];
	const out = new Map();
	if (!want.length) return out;
	const got = read(root, ['cat-file', '--batch'], { input: `${want.join('\n')}\n` });
	if (got.status !== 0 || !got.stdout || /corrupt|fatal:|error:/i.test(String(got.stderr || ''))) throw new Fault('GIT_CAT_FILE_FAILED', 'git cat-file failed');
	const buf = got.stdout;
	let at = 0;
	for (const sha of want) {
		const eol = buf.indexOf(10, at);
		if (eol < 0) throw new Fault('GIT_CAT_FILE_FAILED', 'git cat-file answered short');
		const head = buf.subarray(at, eol).toString('utf8');
		if (head.endsWith(' missing')) throw new Fault('MISSING_COMMIT_BLOB', 'a blob of the commit is missing');
		const m = /^[0-9a-f]+ blob (\d+)$/.exec(head);
		if (!m) throw new Fault('GIT_CAT_FILE_FAILED', 'git cat-file answered something else');
		const end = eol + 1 + Number(m[1]);
		if (end > buf.length) throw new Fault('GIT_CAT_FILE_FAILED', 'git cat-file answered short');
		out.set(sha, buf.subarray(eol + 1, end).toString('utf8'));
		at = end + 1;
	}
	return out;
}

// Blanks the arguments of every child-process call, so a flag handed to a child is not read as the script's own.
function maskSpawns(source) {
	const chars = source.split('');
	SPAWN_CALL.lastIndex = 0;
	let m;
	while ((m = SPAWN_CALL.exec(source))) {
		let depth = 1;
		let quote = '';
		let i = m.index + m[0].length;
		for (; i < source.length && depth > 0; i++) {
			const c = source[i];
			if (quote) {
				if (c === '\\') i++;
				else if (c === quote) quote = '';
			} else if (c === '"' || c === "'" || c === '`') quote = c;
			else if (c === '(') depth++;
			else if (c === ')') depth--;
		}
		for (let k = m.index + m[0].length; k < i - 1; k++) chars[k] = ' ';
	}
	return chars.join('');
}

const flagsOf = (source) => new Set([...maskSpawns(source).matchAll(FLAG_LITERAL)].map((x) => x[2]));
const hasWord = (text, word) => new RegExp(`(?<![A-Za-z0-9_-])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`).test(text);

// The user/agents/ row under "What is in it" is the one role list; a name elsewhere in the README does not count.
function roleList(readme) {
	const lines = readme.split(/\r?\n/);
	const from = lines.findIndex((l) => /^##\s+What is in it\s*$/.test(l));
	if (from < 0) return new Set();
	for (let i = from + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
		if (!lines[i].startsWith('|') || !lines[i].includes('`user/agents/`')) continue;
		const cell = lines[i].split('|')[3] || '';
		return new Set(cell.slice(cell.indexOf(':') + 1).match(/[A-Za-z0-9_-]+/g) || []);
	}
	return new Set();
}

function surfaces(root, baseCommit, headCommit) {
	const merged = read(root, ['merge-base', baseCommit, headCommit], { encoding: 'utf8' });
	const from = merged.status === 0 ? merged.stdout.trim() : baseCommit;
	const before = treeOf(root, from);
	const after = treeOf(root, headCommit);

	const roles = [];
	for (const file of new Set([...before.keys(), ...after.keys()])) {
		const m = AGENT_FILE.exec(file);
		if (m && before.has(file) !== after.has(file)) roles.push({ file, name: m[1], added: after.has(file) });
	}
	const scripts = [...after.keys()].filter((f) => SKILL_SCRIPT.test(f) && before.get(f) !== after.get(f));
	const docsOf = (skill) => [...after.keys()].filter((f) => f === `user/skills/${skill}/SKILL.md` || (f.startsWith(`user/skills/${skill}/references/`) && f.endsWith('.md')));

	const need = [];
	if (after.has('README.md')) need.push(after.get('README.md'));
	for (const file of scripts) {
		need.push(after.get(file));
		if (before.has(file)) need.push(before.get(file));
		for (const doc of docsOf(SKILL_SCRIPT.exec(file)[1])) need.push(after.get(doc));
	}
	const text = blobs(root, need);

	const warnings = [];
	const listed = roleList(after.has('README.md') ? text.get(after.get('README.md')) : '');
	for (const r of roles) {
		if (r.added && !listed.has(r.name)) warnings.push({ surface: 'S_AGENT', word: ascii(r.name), file: ascii(r.file), note: 'added role is not in the README role list' });
		if (!r.added && listed.has(r.name)) warnings.push({ surface: 'S_AGENT', word: ascii(r.name), file: ascii(r.file), note: 'removed role is still in the README role list' });
	}
	for (const file of scripts) {
		const [, skill, stem] = SKILL_SCRIPT.exec(file);
		const docs = docsOf(skill).map((d) => text.get(after.get(d))).join('\n');
		const source = text.get(after.get(file));
		const old = before.has(file) ? flagsOf(text.get(before.get(file))) : new Set();
		for (const flag of flagsOf(source)) {
			if (!old.has(flag) && !hasWord(docs, flag)) warnings.push({ surface: 'S_SKILL', word: flag, file: ascii(file), note: 'new flag is not in the skill docs' });
		}
		if (!before.has(file) && /\bUsage:/.test(source) && !hasWord(docs, `${stem}${path.extname(file)}`)) {
			warnings.push({ surface: 'S_SKILL', word: ascii(path.basename(file)), file: ascii(file), note: 'new script with a usage line is not in the skill docs' });
		}
	}
	return warnings;
}

/**
 * Compares base...head for code whose documentation did not move with it.
 *
 * Args:
 *     root: the repo's top folder; a link or a non-git folder is refused
 *     base: the ref the change is measured from
 *     head: the ref judged, HEAD by default
 *     cid: an explicit conversation id; wins over CLAUDE_CODE_SESSION_ID
 *     mode: 'shadow' (default, warnings exit 0) or 'enforce' (locked)
 *     env: the environment the conversation ids are read from
 *
 * Returns:
 *     { mode, exitCode, hookFault, code, cid, warnings }; never throws
 */
export function docFreshnessDiff({ root, base, head = 'HEAD', cid, mode = 'shadow', env = process.env, shadowRows = [] } = {}) {
	const out = { mode, exitCode: 0, hookFault: false, code: null, cid: null, warnings: [] };
	try {
		if (mode !== 'shadow' && mode !== 'enforce') throw new Fault('BAD_MODE', 'mode is shadow or enforce');
		if (mode === 'enforce' && !canGraduate(shadowRows)) throw new Fault('ENFORCE_LOCKED', 'enforce mode is locked until the live shadow runs graduate', false);
		out.cid = pickCid(cid, env);
		const common = checkRoot(root);
		// A tripped latch is the owner's rollback: the check stands down and reads no commit.
		if (checkLatch(common)) {
			out.tripped = true;
			return out;
		}
		out.warnings = surfaces(root, commitOf(root, base), commitOf(root, head));
	} catch (e) {
		out.exitCode = 2;
		out.hookFault = e instanceof Fault ? e.hook : true;
		out.code = e instanceof Fault ? e.code : 'DOC_FRESHNESS_FAILED';
		out.error = ascii(e && e.message);
	}
	return out;
}

/**
 * Whether the shadow rows earn blocking: 10 distinct clean live runs since the last live miss.
 *
 * Args:
 *     rows: run rows in order, each { rowSha256, canary, clean }
 *
 * Returns:
 *     true or false; canaries neither count nor reset
 */
export function canGraduate(rows) {
	const seen = new Set();
	for (const row of Array.isArray(rows) ? rows : []) {
		if (!row || row.canary !== false) continue;
		if (row.clean !== true) seen.clear();
		else if (typeof row.rowSha256 === 'string' && row.rowSha256) seen.add(row.rowSha256);
	}
	return seen.size >= GRADUATE_RUNS;
}
