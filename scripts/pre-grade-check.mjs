#!/usr/bin/env node
// The pre-grade check (build 5B U3, v1.56.0): what must hold before a consolidated rule set is graded. It fails closed:
// a ref, a config, a map or a file it cannot read is a fault, never a pass.
//   node scripts/pre-grade-check.mjs [--root <dir>] [--base <ref>] [--log <file>]
// Exit 0 when clean, 1 on any fault, 2 on a bad command line. Every fault is printed on stderr and appended to the log.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Retired (build 6): the frozen U0a files hold no retired tag now, so no file is allowed one. Kept as an empty, frozen
// export, so a caller that reads it cannot put an allowance back.
export const PINNED_U0A_ALLOWLIST = Object.freeze({});

const RETIRED_MAP = 'docs/migrations/2.0.0-retired.json';
const SIZE_BASELINE = 'project/.kit/size-baseline.json';
// The locked caps: a config or a baseline may lower one, never raise it.
const MAX_SKILL_CAP = 14000;
const MAX_BASELINE_CAP = 22000;
// #199: the AGENTS.md template (project/AGENTS.md) cap; kit.config.json caps.agentsMdTemplate may only tighten it, and an
// absent key counts as this value, so the check holds before the config names it.
export const MAX_AGENTS_TEMPLATE_CAP = 20000;
// Records of past builds, plans and evals name retired rules as history; the rule set itself is never skipped.
const SKIP_PREFIXES = ['docs/plans/', 'docs/migrations/', 'docs/evals/', 'docs/builds/', 'tests/', 'results/'];
const SKIP_NAMES = new Set(['.git', 'node_modules']);
// The changelog is the release history (kept by the release step); it names retired rules as past events.
const SKIP_FILES = new Set(['CHANGELOG.md']);
const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.pdf', '.zip', '.woff', '.woff2', '.ttf', '.eot', '.mp4', '.webm', '.exe', '.dll', '.so', '.dylib', '.node', '.wasm']);
const REF_SHAPE = /^[A-Za-z0-9._\/@{}^~][A-Za-z0-9._\/@{}^~-]*$/;
const MAX_SCAN_BYTES = 5 * 1024 * 1024;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v !== '';

function readJson(file) {
	try {
		return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
	} catch (e) {
		return { error: e && e.message ? e.message : String(e) };
	}
}

function git(root, args) {
	const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 30000 });
	return { ok: r.status === 0, out: r.stdout || '' };
}

// Every file under root that the scan reads, as root-relative paths, sorted. A folder that cannot be listed is a fault.
function walk(root, faults, rel = '', out = []) {
	let entries;
	try {
		entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
	} catch (e) {
		faults.add(`cannot scan ${rel || '.'}: ${e.code || e.message}`);
		return out;
	}
	for (const e of entries) {
		if (SKIP_NAMES.has(e.name)) continue;
		const p = rel ? `${rel}/${e.name}` : e.name;
		if (SKIP_FILES.has(p) || SKIP_PREFIXES.some((s) => `${p}/`.startsWith(s))) continue;
		if (e.isDirectory()) walk(root, faults, p, out);
		else if (e.isFile()) out.push(p);
	}
	return out.sort();
}

// A NUL byte alone does not excuse a file from the scan; only git's own binary attribute (.gitattributes) does.
const markedBinary = (root, rel) => /: binary: set$/m.test(git(root, ['check-attr', 'binary', '--', rel]).out);

// The text of one scanned file, or null for a binary one. Throws when it cannot be read or is too big to read.
function textOf(root, rel) {
	if (BINARY_EXTS.has(path.extname(rel).toLowerCase())) return null;
	const file = path.join(root, rel);
	if (fs.statSync(file).size > MAX_SCAN_BYTES) {
		if (markedBinary(root, rel)) return null;
		throw new Error(`it is over ${MAX_SCAN_BYTES} B`);
	}
	const buf = fs.readFileSync(file);
	// UTF-16 is full of NUL bytes and still text: its byte order mark says how to decode it.
	const mark = buf.length >= 2 ? buf.readUInt16BE(0) : 0;
	if (mark === 0xfffe) return buf.toString('utf16le');
	if (mark === 0xfeff) return Buffer.from(buf.subarray(0, buf.length - (buf.length % 2))).swap16().toString('utf16le');
	if (buf.includes(0) && markedBinary(root, rel)) return null;
	return buf.toString('utf8');
}

// The {#id} anchors of one rule file's headings. A heading inside a fenced code block is an example, not a rule.
function anchorsIn(text) {
	const found = [];
	let fence = '';
	for (const line of text.split(/\r?\n/)) {
		const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = '';
		} else if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) {
			fence = mark[1];
		} else {
			const m = /^#{1,6} .*\{#([a-z0-9-]+)\}\s*$/.exec(line);
			if (m) found.push(m[1]);
		}
	}
	return found;
}

// What is wrong with the retired map, or '' when its two lists can be trusted.
function mapFault(value) {
	if (!value || !Array.isArray(value.surviving) || !Array.isArray(value.retired) || !value.surviving.length || !value.retired.length) return 'it needs a non-empty surviving list and a non-empty retired list';
	if (!value.surviving.every(isText)) return 'a surviving entry is not a rule id';
	if (!value.retired.every((e) => e && isText(e.id))) return 'a retired entry has no id';
	const ids = [...value.surviving, ...value.retired.map((e) => e.id)];
	const twice = ids.find((id, i) => ids.indexOf(id) !== i);
	if (twice) return `${twice} is listed twice`;
	const lost = value.retired.find((e) => !(isText(e.preservedIn) || (e.preservedIn === null && e.action === 'remove')));
	return lost ? `${lost.id} needs a preservedIn path (null only with action remove)` : '';
}

// The surviving list is exactly the rules at the head, and no rule at the base is dropped without a retired entry.
function checkRules(root, map, baseRef, faults) {
	const surviving = new Set(map.surviving);
	const dir = path.join(root, 'rules');
	let isDir = false;
	try { isDir = fs.statSync(dir).isDirectory(); } catch { /* missing: a fault below */ }
	// A deleted rules/ folder must not read as clean (R2-F7).
	if (!isDir) faults.add('rules/ is missing or unreadable');
	else {
		const head = new Set(fs.readdirSync(dir).filter((f) => f.endsWith('.md')).flatMap((f) => anchorsIn(fs.readFileSync(path.join(dir, f), 'utf8'))));
		const extra = [...head].filter((id) => !surviving.has(id)).sort();
		const gone = [...surviving].filter((id) => !head.has(id)).sort();
		if (extra.length) faults.add(`rules not in the surviving list: ${extra.join(', ')}`);
		if (gone.length) faults.add(`surviving rules with no heading in rules/*.md: ${gone.join(', ')}`);
	}
	if (!baseRef) return;
	const listed = git(root, ['ls-tree', '-z', '--name-only', baseRef, '--', 'rules/']);
	if (!listed.ok) faults.add(`git ls-tree failed for rules/ at ${baseRef}`);
	const known = new Set([...surviving, ...map.retired.map((e) => e.id)]);
	for (const rel of listed.out.split('\0').filter((p) => /^rules\/[^/]+\.md$/.test(p))) {
		const shown = git(root, ['show', `${baseRef}:${rel}`]);
		if (!shown.ok) faults.add(`git show failed for ${rel} at ${baseRef}`);
		for (const id of anchorsIn(shown.out)) if (!known.has(id)) faults.add(`base rule ${id} (${rel} at ${baseRef}) is neither surviving nor retired`);
	}
}

// K537: a retired rule preserved as "<file>#<anchor>" must still find that heading, unfenced, in the file at HEAD.
function checkAnchors(root, retired, faults) {
	for (const e of retired) {
		if (typeof e.preservedIn !== 'string' || !e.preservedIn.includes('#')) continue;
		const at = e.preservedIn.indexOf('#');
		let found = [];
		try {
			found = anchorsIn(fs.readFileSync(path.join(root, e.preservedIn.slice(0, at)), 'utf8'));
		} catch {
			// An unreadable file holds no anchor, so the fault below names it.
		}
		if (!found.includes(e.preservedIn.slice(at + 1))) faults.add(`retired anchor missing: ${e.preservedIn}`);
	}
}

// The standing-rule files the size baseline names stay within its cap, counted with LF line ends.
function checkSizes(root, faults) {
	const base = readJson(path.join(root, SIZE_BASELINE));
	if (base.error || !isObject(base.value)) {
		faults.add(`size baseline ${SIZE_BASELINE} is unreadable or not an object${base.error ? `: ${base.error}` : ''}`);
		return;
	}
	const { capBytes, files } = base.value;
	if (!(typeof capBytes === 'number' && capBytes > 0 && capBytes <= MAX_BASELINE_CAP)) {
		faults.add(`size baseline capBytes must be a number from 1 to ${MAX_BASELINE_CAP}, got ${JSON.stringify(capBytes) ?? 'nothing'}`);
		return;
	}
	if (!isObject(files) || !Object.keys(files).length) faults.add(`size baseline ${SIZE_BASELINE} names no files`);
	for (const rel of isObject(files) ? Object.keys(files) : []) {
		let raw;
		try {
			raw = fs.readFileSync(path.join(root, rel), 'utf8');
		} catch {
			faults.add(`size baseline file ${rel} is missing or unreadable`);
			continue;
		}
		const size = Buffer.byteLength(raw.replace(/\r\n/g, '\n'), 'utf8');
		if (size > capBytes) faults.add(`${rel} is ${size} B against capBytes ${capBytes} in ${SIZE_BASELINE}`);
	}
}

/**
 * Check a kit tree before it is graded.
 *
 * Args:
 *     root: the tree to check (the top of a git repository)
 *     opts: { baseRef: a git ref the tree is compared with (required), logPath: a file the faults are appended to }
 *
 * Returns:
 *     { ok, faults }: faults is a sorted list of plain sentences, empty when the tree is clean. It never throws.
 */
export function preGradeCheck(root, opts = {}) {
	const faults = new Set();
	try {
		check(path.resolve(String(root)), opts || {}, faults);
	} catch (e) {
		faults.add(`check error: ${e && e.message ? e.message : String(e)}`);
	}
	const list = [...faults].sort();
	if (opts && typeof opts.logPath === 'string' && opts.logPath && list.length) logFaults(opts.logPath, list);
	return { ok: list.length === 0, faults: list };
}

function check(root, opts, faults) {
	const { baseRef } = opts;
	const isRepo = fs.existsSync(path.join(root, '.git'));
	let baseOk = false;

	// Step 1: the ref the tree is compared with
	if (!isRepo) faults.add('cannot verify baseRef: root is not a git repository');
	if (typeof baseRef !== 'string' || baseRef === '') faults.add('baseRef is missing: pass a git ref such as origin/main');
	else if (!REF_SHAPE.test(baseRef)) faults.add(`baseRef ${JSON.stringify(baseRef)} is not a usable git ref`);
	else if (isRepo) {
		baseOk = git(root, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]).ok;
		if (!baseOk) faults.add(`baseRef ${baseRef} does not resolve to a commit`);
	}

	// Step 2: the config that holds the caps
	const cfg = readJson(path.join(root, 'kit.config.json'));
	if (cfg.error || !cfg.value || typeof cfg.value !== 'object') faults.add(`kit.config.json is unreadable or not an object${cfg.error ? `: ${cfg.error}` : ''}`);
	const caps = cfg.value && cfg.value.caps;

	// Step 3: the retired map, and the rules it must account for
	const unreadable = (why) => faults.add(`retired map unreadable: ${why}`);
	const map = readJson(path.join(root, RETIRED_MAP));
	let retired = [];
	const wrong = map.error || mapFault(map.value);
	if (wrong) unreadable(wrong);
	else {
		retired = map.value.retired;
		checkRules(root, map.value, baseOk ? baseRef : '', faults);
		checkAnchors(root, retired, faults);
	}

	// Step 4: every graded file the map points to is still there
	const missing = (rel) => faults.add(`graded file missing: ${rel}`);
	const graded = [...new Set(retired.map((e) => (typeof e.preservedIn === 'string' ? e.preservedIn.split('#')[0] : '')).filter(Boolean))].sort();
	for (const rel of graded) if (!fs.existsSync(path.join(root, rel))) missing(rel);
	if (graded.length && baseOk) {
		const gone = git(root, ['diff', '--name-status', '--diff-filter=D', baseRef, '--', ...graded]);
		if (!gone.ok) faults.add('git diff failed for graded files');
		for (const line of gone.out.split('\n')) {
			const m = /^D\t(.+)$/.exec(line.trim());
			if (m) missing(m[1]);
		}
	}

	// Step 5: no retired rule tag anywhere the scan reads
	if (retired.length) {
		const tags = new RegExp(`rule:\\s*(${retired.map((e) => escapeRe(e.id)).join('|')})(?![a-z0-9-])`, 'gi');
		for (const rel of walk(root, faults)) {
			let text;
			try {
				text = textOf(root, rel);
			} catch (e) {
				faults.add(`cannot scan ${rel}: ${e.code || e.message}`);
				continue;
			}
			if (text === null) continue;
			const found = [...text.matchAll(tags)].map((m) => m[1].toLowerCase());
			const pinned = PINNED_U0A_ALLOWLIST[rel] ?? 0;
			if (found.length > pinned) for (const id of new Set(found)) faults.add(`retired tag rule:${id} in ${rel}`);
		}
	}

	// Step 6: every skill folder holds a SKILL.md under the skill cap, and the cap is a real number no higher than locked
	if (!(typeof caps?.skill === 'number' && caps.skill > 0 && caps.skill <= MAX_SKILL_CAP)) faults.add(`caps.skill in kit.config.json must be a number from 1 to ${MAX_SKILL_CAP}, got ${JSON.stringify(caps?.skill) ?? 'nothing'}`);
	let dirs = [];
	try {
		dirs = fs.readdirSync(path.join(root, 'user', 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
	} catch {
		faults.add('user/skills is missing or unreadable');
	}
	for (const name of dirs) {
		const rel = `user/skills/${name}/SKILL.md`;
		let size;
		try {
			size = fs.statSync(path.join(root, rel)).size;
		} catch {
			faults.add(`user/skills/${name} has no SKILL.md`);
			continue;
		}
		if (!(caps?.skill > 0) || size > caps.skill) faults.add(`${rel} is ${size} B against caps.skill ${caps && caps.skill !== undefined ? JSON.stringify(caps.skill) : 'missing'} in kit.config.json`);
	}

	// Step 7: the size baseline, where the tree, HEAD or the base has one: deleting it from the tree must not skip it (R2-F7).
	const committed = (ref) => isRepo && git(root, ['cat-file', '-e', `${ref}:${SIZE_BASELINE}`]).ok;
	if (fs.existsSync(path.join(root, SIZE_BASELINE)) || committed('HEAD') || (baseOk && committed(baseRef))) checkSizes(root, faults);

	// Step 8 (#199): the shipped AGENTS.md template stays under MAX_AGENTS_TEMPLATE_CAP, counted with LF line ends. The
	// config may lower the cap (caps.agentsMdTemplate), never raise it; a config with no such key gets the code's cap.
	checkAgentsTemplate(root, caps, faults);
}

// The template (project/AGENTS.md) holds the installed rules every session loads; its cap sits under the 22,000 B baseline cap.
function checkAgentsTemplate(root, caps, faults) {
	const rel = 'project/AGENTS.md';
	let raw;
	try {
		raw = fs.readFileSync(path.join(root, rel), 'utf8');
	} catch {
		return;
	}
	const given = caps?.agentsMdTemplate;
	const cap = given === undefined ? MAX_AGENTS_TEMPLATE_CAP : given;
	if (!(typeof cap === 'number' && cap > 0 && cap <= MAX_AGENTS_TEMPLATE_CAP)) {
		faults.add(`caps.agentsMdTemplate in kit.config.json must be a number from 1 to ${MAX_AGENTS_TEMPLATE_CAP}, got ${JSON.stringify(given) ?? 'nothing'}`);
		return;
	}
	const size = Buffer.byteLength(raw.replace(/\r\n/g, '\n'), 'utf8');
	if (size > cap) faults.add(`${rel} is ${size} B against caps.agentsMdTemplate ${cap} (counted with LF line ends)`);
}

// One format for stderr and the log, so what is printed is what is kept.
function formatFault(text) {
	return `pre-grade fault: ${text}`;
}

function logFaults(logPath, list) {
	try {
		fs.mkdirSync(path.dirname(path.resolve(logPath)), { recursive: true });
		fs.appendFileSync(logPath, `${list.map(formatFault).join('\n')}\n`);
	} catch {
		// A log that cannot be written must not hide the fault: it is still printed and returned.
	}
}

function main(argv) {
	const args = { root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), base: process.env.PRE_GRADE_BASE_REF || 'origin/main', log: '' };
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (!['--root', '--base', '--log'].includes(flag) || value === undefined) {
			process.stderr.write('usage: node scripts/pre-grade-check.mjs [--root <dir>] [--base <ref>] [--log <file>]\n');
			return 2;
		}
		args[flag.slice(2)] = value;
	}
	const res = preGradeCheck(args.root, { baseRef: args.base, logPath: args.log });
	for (const f of res.faults) process.stderr.write(`${formatFault(f)}\n`);
	if (res.ok) process.stdout.write('pre-grade check: clean\n');
	return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
