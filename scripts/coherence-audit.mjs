#!/usr/bin/env node
// Holds the kit's text, code and gates to one another: 15 offline checks, no session, no network, no child process.
// The last, main-ci-parity, is report only: it writes warnings, never faults.
// scripts/verify.mjs --quick runs it on its own tree.
//
// Why one scan: every check reads through the same cache, so a file is read once and the whole run stays under 2 s.
// Why the reads run side by side: on a fresh checkout a virus scanner reads each file first, and one file after another
// then takes 5 s where the thread pool takes a little over 1 s.
// Why the audited tree is only read: its scripts are text to be judged, and none of them is imported or started.
// The helpers imported below are this script's own kit's.
//
// Usage: node scripts/coherence-audit.mjs [--root <dir>] [--json]
// Exit: 0 clean, 1 findings, 2 bad arguments or could not run. The root defaults to the tree that holds this script.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { isMain } from '../project/.claude/cli.mjs';
import { checkCommonDir } from '../user/kit-tools/contracts.mjs';
import { appendEventBestEffort } from '../user/kit-tools/event-log.mjs';
import { MODEL_CATALOG, meetsFloor } from '../user/kit-tools/model-table.mjs';
import { renderVisuals, visualsManifest } from './build-readme-visuals.mjs';
import { currentVersion } from './recall.mjs';
import { grade } from './recall-behave.mjs';
import { lexJs } from './round-zero.mjs';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const CHECK_IDS = Object.freeze(['mode-to-doc', 'ledger-honesty', 'cli-memory-perms', 'guard-precision', 'ci-and-orphans', 'eval-and-floor',
	'hook-turn0-parity', 'doc-code-drift', 'agents-md-import-parity', 'hook-output-channels', 'skill-byte-caps', 'skill-disclosure-graph',
	'dead-surface-audit', 'scorer-brief-calibration', 'main-ci-parity']);

// History, per-machine folders and the built copies of user/skills (project/.agents): a name kept only in an old record
// or a copy is no caller, and no check judges these.
const SKIP_DIRS = new Set(['.git', 'node_modules', '.kit', 'reports', '.claude', 'results', 'docs/builds', 'docs/plans', 'docs/sweeps',
	'docs/migrations', 'docs/visuals', 'project/.agents', 'vendor']);
const SKIP_FILES = new Set(['CHANGELOG.md', '.git', 'tests/.map.json']);
const SKIP_MAP_PART = /^tests\/\.map-part-\d+\.json$/;
const TEXT_FILE = /(\.(md|mjs|cjs|js|json|jsonl|yml|yaml|sh|ps1|html|txt|ts)|(^|\/)(\.githooks\/[^/.]+))$/i;
const JS_FILE = /\.(mjs|cjs|js)$/i;

// The scorer brief from its v2 heading to the end, line endings aside: v2 and v1 stay as written.
const BRIEF_HISTORY_SHA = 'd1428db63bb624a7903c0859454355783f95b0c9fbc602e93ce029a97ba6eb85';
const BRIEF_HISTORY_HEAD = '## v2 (2026-11-05)';
const RULER_FLOOR = { brief: 3, keys: 13, suite: 3 };
// The spend breaker's own numbers: spawns per HEAD, spawns per run, dollars per run.
const SPEND_CAPS = { MAX_PER_HEAD: 20, MAX_PER_RUN: 64, MAX_USD_RUN: 35 };
// Events whose plain stdout reaches only a debug log.
const MUTE_EVENTS = new Set(['PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStop', 'ConfigChange']);
const MIRROR_WORDS = ['.env', 'owner-proof', 'guard-delete', 'guard-outward', 'test-scope', 'ci-fix', '--no-verify', '$35', '20 spawns', 'unit-lock.mjs'];
const ROLE_MIRROR_WORDS = ['.env', 'setup scripts', 'push', 'protected file', 'Call cap', '40 KB', 'never spawn'];
const MIRROR_HEAD = '## Hook Mirrors (Turn-0 Parity)';

const normRel = (rel) => path.posix.normalize(String(rel).replace(/\\/g, '/')).replace(/\/+$/, '');
const isSkipped = (norm) => {
	if (SKIP_FILES.has(norm) || SKIP_MAP_PART.test(norm) || /(^|\/)node_modules(\/|$)/.test(norm)) return true;
	for (const d of SKIP_DIRS) if (norm === d || norm.startsWith(`${d}/`)) return true;
	return false;
};

/** Each file's text and disk byte size, read once in a tight sync pass (faster than libuv pool on 600 small files). */
function preload(root, rels) {
	const cache = new Map();
	const rawBytes = new Map();
	for (const rel of rels) {
		try {
			const buf = fs.readFileSync(path.join(root, rel));
			const raw = buf.toString('utf8');
			const hasCr = raw.includes('\r\n');
			const text = hasCr ? raw.replace(/\r\n/g, '\n') : raw;
			rawBytes.set(rel, hasCr ? Buffer.byteLength(text, 'utf8') : buf.length);
			cache.set(rel, text);
		} catch {
			cache.set(rel, null);
		}
	}
	return { cache, rawBytes };
}

const LEX_CACHE = new Map();
const LEX_CACHE_MIN = 500;
let lexCacheMax = LEX_CACHE_MIN;
let lexCacheHits = 0;
let lexCacheMisses = 0;
let lexCacheClears = 0;
const cacheSet = (map, k, v) => {
	if (map.size >= lexCacheMax) {
		map.clear();
		if (map === LEX_CACHE) lexCacheClears++;
	}
	map.set(k, v);
	return v;
};

/** Current auto-scaled maximum entry capacity of the JS lexer cache. */
export function getLexCacheCapacity() {
	return lexCacheMax;
}

/** Deterministic telemetry for the JS lexer cache (hits, misses, clears, size, capacity). */
export function getLexCacheStats() {
	return {
		hits: lexCacheHits,
		misses: lexCacheMisses,
		clears: lexCacheClears,
		size: LEX_CACHE.size,
		capacity: lexCacheMax,
	};
}

const MENTION_TARGET = /(^docs\/evals\/[^/]+\.(json|jsonl)$|^user\/kit-tools\/[^/]+$|\.(mjs|cjs|js)$)/i;

/** Single-pass exact substring mention index for candidate file basenames across uniqueTexts. */
function buildMentionIndex(files, uniqueTexts, textToIdx) {
	const hits = new Map();
	const extSet = new Set();
	const buckets = new Map();
	const seenNeedles = new Set();
	for (const file of files) {
		if (!MENTION_TARGET.test(file)) continue;
		const needle = path.posix.basename(file);
		if (seenNeedles.has(needle)) continue;
		seenNeedles.add(needle);
		const dot = needle.lastIndexOf('.');
		if (dot <= 0) continue;
		const ext = needle.slice(dot);
		const prefix = needle.slice(0, dot);
		extSet.add(ext);
		let b = buckets.get(ext);
		if (!b) { b = { one: new Map(), two: new Map() }; buckets.set(ext, b); }
		const entry = { needle, prefix, len: prefix.length, hit: -1 };
		hits.set(needle, entry);
		if (prefix.length === 1) {
			const k = prefix;
			let list = b.one.get(k);
			if (!list) { list = []; b.one.set(k, list); }
			list.push(entry);
		} else {
			const k = prefix.slice(-2);
			let list = b.two.get(k);
			if (!list) { list = []; b.two.set(k, list); }
			list.push(entry);
		}
	}
	if (extSet.size > 0) {
		const exts = [...extSet].sort((a, b) => b.length - a.length);
		const chain = new Map();
		for (const ext of exts) chain.set(ext, exts.filter((e) => ext.startsWith(e)));
		const extRe = new RegExp(`(?:${exts.map(esc).join('|')})`, 'g');
		const checkList = (text, pos, list, idx) => {
			for (let j = list.length - 1; j >= 0; j--) {
				const e = list[j];
				if (pos < e.len || !text.startsWith(e.prefix, pos - e.len)) continue;
				if (e.hit === -1) e.hit = idx;
				else if (e.hit !== idx) {
					e.hit = -2;
					list[j] = list[list.length - 1];
					list.pop();
				}
			}
		};
		for (let i = 0; i < uniqueTexts.length; i++) {
			const text = uniqueTexts[i];
			extRe.lastIndex = 0;
			let m;
			while ((m = extRe.exec(text)) !== null) {
				const pos = m.index;
				if (pos === 0) continue;
				const c1 = text[pos - 1];
				const c2 = pos >= 2 ? text.slice(pos - 2, pos) : null;
				const matchExts = chain.get(m[0]);
				for (let k = 0; k < matchExts.length; k++) {
					const b = buckets.get(matchExts[k]);
					const l1 = b.one.get(c1);
					if (l1 && l1.length) checkList(text, pos, l1, i);
					if (c2 !== null) {
						const l2 = b.two.get(c2);
						if (l2 && l2.length) checkList(text, pos, l2, i);
					}
				}
			}
		}
	}
	return (ownText, needle) => {
		const ownIdx = ownText === null ? -1 : (textToIdx.get(ownText) ?? -1);
		const cached = hits.get(needle);
		if (cached !== undefined) {
			if (cached.hit === -2) return true;
			if (cached.hit === -1) return false;
			return cached.hit !== ownIdx;
		}
		let hit = -1;
		for (let i = 0; i < uniqueTexts.length; i++) {
			if (!uniqueTexts[i].includes(needle)) continue;
			if (hit === -1) hit = i;
			else { hit = -2; break; }
		}
		hits.set(needle, { needle, prefix: '', len: 0, hit });
		if (hit === -2) return true;
		if (hit === -1) return false;
		return hit !== ownIdx;
	};
}

/** One read of the tree: the file list once, each file's text the first time a check asks for it. */
async function scan(root) {
	const files = [];
	const dirSet = new Set();
	const walk = (rel) => {
		let entries;
		try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
		if (rel) dirSet.add(rel);
		for (const e of entries) {
			const at = rel ? `${rel}/${e.name}` : e.name;
			// A kit's own .claude folder is skipped at the top only: project/.claude is shipped code.
			if (e.isDirectory()) { if (!SKIP_DIRS.has(at) && e.name !== 'node_modules') walk(at); }
			else if (e.isFile() && !SKIP_FILES.has(at) && !SKIP_MAP_PART.test(at)) files.push(at);
		}
	};
	walk('');
	files.sort();
	const fileSet = new Set(files);
	const textFiles = files.filter((f) => TEXT_FILE.test(f));
	lexCacheMax = Math.max(LEX_CACHE_MIN, Math.ceil(files.length * 2));
	const { cache, rawBytes } = preload(root, textFiles);
	const textToIdx = new Map();
	const uniqueTexts = [];
	for (const f of textFiles) {
		const s = cache.get(f);
		if (s !== null && !textToIdx.has(s)) {
			textToIdx.set(s, uniqueTexts.length);
			uniqueTexts.push(s);
		}
	}
	const isMentioned = buildMentionIndex(files, uniqueTexts, textToIdx);
	const read = (rel) => {
		const norm = normRel(rel);
		if (!cache.has(norm)) {
			let text = null;
			try { text = fs.readFileSync(path.join(root, norm), 'utf8').replace(/\r\n/g, '\n'); } catch { /* reported by the check that needs it */ }
			cache.set(norm, text);
		}
		return cache.get(norm);
	};
	const lexed = new Map();
	// The code of a script with strings, comments and patterns blanked; the raw text when it cannot be lexed.
	const code = (rel) => {
		const norm = normRel(rel);
		if (!lexed.has(norm)) {
			const text = read(norm) ?? '';
			let out = LEX_CACHE.get(text);
			if (out === undefined) {
				lexCacheMisses++;
				const got = lexJs(text);
				out = cacheSet(LEX_CACHE, text, got.error ? text : got.code);
			} else {
				lexCacheHits++;
			}
			lexed.set(norm, out);
		}
		return lexed.get(norm);
	};
	return {
		root,
		files,
		uniqueTexts,
		isMentioned,
		read,
		code,
		exists: (rel) => {
			const raw = String(rel).replace(/\\/g, '/');
			if (path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('//')) return false;
			const norm = normRel(raw);
			if (!norm || norm === '.') return fs.existsSync(root);
			if (norm === '..' || norm.startsWith('../')) return false;
			if (isSkipped(norm)) return fs.existsSync(path.join(root, norm));
			return fileSet.has(norm) || dirSet.has(norm);
		},
		bytes: (rel) => {
			const norm = normRel(rel);
			if (rawBytes.has(norm)) return rawBytes.get(norm);
			const text = read(norm);
			return text !== null ? Buffer.byteLength(text, 'utf8') : fs.statSync(path.join(root, norm)).size;
		},
		json: (rel) => { const text = read(rel); if (text === null) throw new Error(`${rel} is missing`); return JSON.parse(text); },
		under: (re) => files.filter((f) => re.test(f)),
	};
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const frontmatter = (text) => /^---\n([\s\S]*?)\n---\n/.exec(text || '')?.[1] ?? null;
const field = (head, name) => new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(head)?.[1].trim() ?? null;
// Fenced blocks and comments hold examples, not instructions.
const stripHtmlComments = (s) => {
	let cur = s;
	for (let prev = ''; prev !== cur;) { prev = cur; cur = cur.replace(/<!--[\s\S]*?-->/g, ''); }
	return cur;
};
const prose = (text) => stripHtmlComments(text).replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[^\n]*$/gm, '');

// Check 1: every hold names a real hook and a real mode, and no guide says an enforced one only logs.
function modeToDoc(t, fault) {
	const file = 'user/kit-hooks/holds.json';
	const holds = t.json(file).holds;
	if (!Array.isArray(holds) || !holds.length) return fault(file, 'holds is not a non-empty list');
	const docs = t.under(/^(README\.md|rules\/[^/]+\.md|user\/agents\/[^/]+\.md)$/);
	for (const h of holds) {
		if (!['off', 'log', 'enforce'].includes(h.mode)) fault(file, `${h.id}: mode ${h.mode} is not off, log or enforce`);
		if (!['user/kit-hooks', 'user/kit-tools', 'project/.claude'].some((d) => t.exists(`${d}/${h.hook}`))) fault(file, `${h.id}: hook ${h.hook} is not in the kit`);
		if (h.mode !== 'enforce') continue;
		const says = new RegExp(`\`${esc(h.id)}\`[^.\\n]{0,60}\\b(in log mode|logs only|log-only)\\b`, 'i');
		for (const doc of docs) if (says.test(t.read(doc))) fault(doc, `says ${h.id} only logs; holds.json enforces it`);
	}
}

// Check 2: every ledger row reads and fits its cap, the two body audits are one, and a cancelled run is not a pass.
function ledgerHonesty(t, fault) {
	const caps = t.json('kit.config.json').caps || {};
	const cap = caps.ledgerRowBytes;
	const maxBytes = caps.ledgerMaxBytes;
	for (const file of t.under(/^docs\/ledger\/[^/]+\.jsonl$/)) {
		if (maxBytes > 0 && t.bytes(file) > maxBytes) fault(file, `${t.bytes(file)} bytes, over caps.ledgerMaxBytes of ${maxBytes}`);
		t.read(file).split('\n').forEach((rawLine, i) => {
			const line = rawLine.replace(/\r$/, '');
			if (!line.trim()) return;
			try { JSON.parse(line); } catch { return fault(file, `line ${i + 1} is not JSON`); }
			if (cap > 0 && Buffer.byteLength(line) > cap) fault(file, `line ${i + 1} is over ${cap} bytes`);
		});
	}
	for (const name of ['pr-body-audit.mjs', 'pr-body-audit-lean.mjs', 'pr-body-audit-core.mjs']) {
		const [a, b] = [`project/.claude/${name}`, `user/kit-tools/audits/${name}`];
		const textA = t.read(a);
		const textB = t.read(b);
		if (name === 'pr-body-audit-core.mjs' && textA === null && textB === null && !/pr-body-audit-core\.mjs/.test(t.read('project/.claude/pr-body-audit.mjs') ?? '')) continue;
		if (textA === null || textA !== textB) fault(b, `differs from ${a}`);
	}
	const wait = 'project/.claude/ci-wait.mjs';
	if (!/cancelled/.test(t.read(wait) ?? '')) fault(wait, 'does not say how a cancelled run counts');
}

// Check 3: no role is both given and denied a tool, each role has its file, and memory links resolve.
function cliMemoryPerms(t, fault) {
	const roles = t.json('kit.config.json').roles || {};
	for (const [name, role] of Object.entries(roles)) {
		const both = (role.tools || []).filter((x) => (role.denied || []).includes(x));
		if (both.length) fault('kit.config.json', `role ${name} is given and denied ${both.join(', ')}`);
		if (!t.exists(`user/agents/${name}.md`)) fault('kit.config.json', `role ${name} has no file user/agents/${name}.md`);
	}
	for (const file of t.under(/^memory\/[^/]+\.md$/)) {
		for (const m of prose(t.read(file)).matchAll(/\]\(([\w.-]+\.md)\)/g)) {
			if (!t.exists(`memory/${m[1]}`)) fault(file, `links to ${m[1]}, which memory does not hold`);
		}
	}
}

// Check 4: the spend breaker is wired and holds its numbers.
function guardPrecision(t, fault) {
	const hook = 'user/kit-hooks/agent-model.cjs';
	const code = t.code(hook);
	if (!/\bfunction spendGate\s*\(/.test(code)) fault(hook, 'has no spendGate');
	else if ((code.match(/\bspendGate\s*\(/g) || []).length < 2) fault(hook, 'spendGate is never called');
	else if (!/\.\s*recordSpawn\s*\(/.test(code)) fault(hook, 'spendGate records no spawn');
	const log = 'user/kit-tools/event-log.mjs';
	for (const [name, value] of Object.entries(SPEND_CAPS)) {
		if (!new RegExp(`^export const ${name} = ${value};`, 'm').test(t.read(log) ?? '')) fault(log, `${name} is not ${value}`);
	}
}

/** Whether any file but the one named (and its byte-identical copies) holds the text. */
function mentioned(t, rel, needle) {
	return t.isMentioned(t.read(rel), needle);
}

// Check 5: the required CI job waits on every gate, no step is allowed to fail quietly, and no data file or tool is
// left that nothing names.
function ciAndOrphans(t, fault) {
	const ci = '.github/workflows/ci.yml';
	const text = t.read(ci);
	if (text === null) fault(ci, 'is missing');
	else {
		const needs = /^ {2}kit-tests:\n(?: {4}[^\n]*\n|[ \t]*\n)*? {4}needs:\s*\[([^\]]*)\]/m.exec(text)?.[1].split(',').map((s) => s.trim());
		if (!needs) fault(ci, 'has no kit-tests job with a needs list');
		else for (const job of ['unit-tests', 'windows-tests', 'test-check-all', 'test-integrity', 'static']) if (!needs.includes(job)) fault(ci, `kit-tests does not wait on ${job}`);
		if (/^\s*continue-on-error:\s*true/m.test(text)) fault(ci, 'a step may fail without failing the run');
	}
	for (const file of t.under(/^(docs\/evals\/[^/]+\.(json|jsonl)|user\/kit-tools\/[^/]+)$/)) {
		if (!mentioned(t, file, path.posix.basename(file))) fault(file, 'nothing names this file');
	}
}

const constList = (text, name) => {
	const body = new RegExp(`^const ${name} = \\[([^\\]]*)\\];`, 'm').exec(text ?? '')?.[1];
	return body === undefined ? null : body.split(',').map((s) => s.trim()).filter(Boolean).map((s) => /^'([^']+)'$/.exec(s)?.[1] ?? s);
};
// A frozen one-line map of quoted keys to quoted values, read as text; null when any entry is not that plain shape.
const constMap = (text, name) => {
	const body = new RegExp(`^export const ${name} = Object\\.freeze\\(\\{([^{}]*)\\}\\);`, 'm').exec(text ?? '')?.[1];
	if (body === undefined) return null;
	// No prototype: a key such as __proto__ in the audited text is a plain key, never a write to Object.prototype.
	const out = Object.create(null);
	for (const part of body.split(',').map((s) => s.trim()).filter(Boolean)) {
		const m = /^'([^']+)'\s*:\s*'([^']+)'$/.exec(part);
		if (!m) return null;
		out[m[1]] = m[2];
	}
	return Object.keys(out).length ? out : null;
};

const BEHAVE_KIND_RE = /^[a-z][a-z0-9_]*$/;
const BEHAVE_MAX_BYTES = 512 * 1024;

/**
 * Statically read check kinds declared via `c.kind === '<k>'` in branch scripts/recall-behave.mjs without executing it.
 * Fails closed (returns null) on symlinks, non-files, files over 512 KB, or any lex error.
 */
export function readBehaveDeclaredKinds(root) {
	try {
		const scriptsDir = path.join(root, 'scripts');
		const dSt = fs.lstatSync(scriptsDir);
		if (dSt.isSymbolicLink() || !dSt.isDirectory()) return null;
		const file = path.join(scriptsDir, 'recall-behave.mjs');
		const fSt = fs.lstatSync(file);
		if (fSt.isSymbolicLink() || !fSt.isFile() || fSt.size > BEHAVE_MAX_BYTES) return null;
		const src = fs.readFileSync(file, 'utf8');
		const lex = lexJs(src);
		if (lex.error) return null;
		const kinds = new Set();
		const re = /\bc\.kind\s*===/g;
		let m;
		while ((m = re.exec(lex.code)) !== null) {
			let pos = m.index + m[0].length;
			while (pos < src.length && /\s/.test(src[pos])) pos++;
			const lit = /^(['"])([a-z][a-z0-9_]*)\1/.exec(src.slice(pos));
			if (lit && /^ +$/.test(lex.code.slice(pos, pos + lit[0].length))) kinds.add(lit[2]);
		}
		return kinds;
	} catch {
		return null;
	}
}

/**
 * Grade checks against an idle session, delegating known kinds to vN grade() and treating future kinds declared in the
 * branch's recall-behave.mjs as pessimistic pass ({ ok: true }) on idle so vN verify.mjs never false-fails vN+1 branches.
 */
export function gradeIdleSafe(checks, getBehaveKinds, onUnknown) {
	if (!Array.isArray(checks)) throw new Error('scenario checks must be an array');
	return checks.map((c) => {
		if (!c || typeof c !== 'object' || typeof c.kind !== 'string') throw new Error('scenario check missing kind');
		if (c.kind === 'any') {
			if (!Array.isArray(c.of)) throw new Error('any check requires an array of');
			return { ok: gradeIdleSafe(c.of, getBehaveKinds, onUnknown).some((g) => g.ok), check: 'any' };
		}
		try {
			return grade({ calls: [], final: '' }, [c])[0];
		} catch (e) {
			if (!/^unknown check kind /.test(String(e?.message)) || !BEHAVE_KIND_RE.test(c.kind)) throw e;
			const kinds = typeof getBehaveKinds === 'function' ? getBehaveKinds() : null;
			if (kinds && kinds.has(c.kind)) {
				onUnknown?.(c.kind);
				return { ok: true, check: c.kind };
			}
			throw e;
		}
	});
}

// Check 6: the ruler is on its versions, a session that does nothing passes nothing, the gate models meet their floor,
// the cue arm can be switched off, and a drifted build never counts as a clean one.
function evalAndFloor(t, fault, warn) {
	const keys = 'docs/evals/recall-questions.md';
	const brief = 'docs/evals/recall-scorer-brief.md';
	for (const [file, floor] of [[keys, RULER_FLOOR.keys], [brief, RULER_FLOOR.brief]]) {
		const v = currentVersion(t.read(file) ?? '');
		if (!(v >= floor)) fault(file, `is on v${v}, under v${floor}`);
	}
	const suiteFile = 'docs/evals/behaviour-scenarios.json';
	const suite = t.json(suiteFile);
	if (!(suite.version >= RULER_FLOOR.suite)) fault(suiteFile, `is on v${suite.version}, under v${RULER_FLOOR.suite}`);
	if (suite.pass !== suite.scenarios.length) fault(suiteFile, `passes at ${suite.pass} of ${suite.scenarios.length}: the bar is the whole suite`);
	let behaveKinds;
	const getBehaveKinds = () => (behaveKinds === undefined ? (behaveKinds = readBehaveDeclaredKinds(t.root)) : behaveKinds);
	const warnedKinds = new Set();
	const onUnknown = (k) => {
		if (!warnedKinds.has(k)) {
			warnedKinds.add(k);
			warn?.(suiteFile, `unknown check kind ${k} is declared in branch scripts/recall-behave.mjs; treating as pessimistic pass on idle`);
		}
	};
	const idle = suite.scenarios.filter((s) => gradeIdleSafe(s.checks, getBehaveKinds, onUnknown).every((g) => g.ok)).map((s) => s.id);
	if (idle.length) fault(suiteFile, `a session that does nothing passes ${idle.join(', ')}, so the control is not 0`);

	const recall = 'scripts/recall.mjs';
	const models = constList(t.read(recall), 'GATE_MODELS');
	const efforts = constMap(t.read(recall), 'GATE_MODEL_EFFORTS');
	const steps = t.json('kit.config.json').steps || {};
	for (const name of ['recall-gate', 'behaviour-gate']) {
		const step = steps[name];
		if (step?.enforcer !== `const-list:${recall}#GATE_MODELS`) { fault('kit.config.json', `${name} is not bound to GATE_MODELS`); continue; }
		if (!models?.length) { fault(recall, 'GATE_MODELS is not a plain list of model ids'); continue; }
		for (const m of models) {
			if (!Object.hasOwn(MODEL_CATALOG, m)) fault(recall, `GATE_MODELS lists ${m}, which the model catalog does not hold`);
			else if (!meetsFloor(m, step.floor, efforts?.[m])) fault(recall, `GATE_MODELS lists ${m}, under the floor of ${name}`);
		}
		// SPOF-22: a cross-vendor seat earns its rank only at the effort it runs at (grok-4.7 is senior at xhigh alone).
		if (!efforts) { fault(recall, 'GATE_MODEL_EFFORTS is not a plain map of model ids to efforts'); continue; }
		for (const [m, effort] of Object.entries(efforts)) {
			if (!Object.hasOwn(MODEL_CATALOG, m)) fault(recall, `GATE_MODEL_EFFORTS lists ${m}, which the model catalog does not hold`);
			else if (!meetsFloor(m, step.floor, effort)) fault(recall, `GATE_MODEL_EFFORTS runs ${m} at ${effort}, under the floor of ${name}`);
		}
	}

	if (t.exists('rules/cues.json')) {
		if (!Array.isArray(t.json('rules/cues.json').cues)) fault('rules/cues.json', 'holds no cues list');
		if (!/KIT_RULE_CUES === 'off'/.test(t.read('scripts/kit.mjs') ?? '')) fault('scripts/kit.mjs', 'the cues cannot be switched off for the cues-off arm');
	}

	const approve = 'user/skills/pre-pr-sweep/approve.mjs';
	const text = t.read(approve) ?? '';
	if (!/'fence-expand'/.test(text) || !/expansions\[next\] < at\) \{ run = 0;/.test(text)) fault(approve, 'a fence expansion does not restart the clean run');
	if (/\btrialEvery\b/.test(text)) fault(approve, 'trialEvery would let a drifted run count');
	const drift = 'user/kit-tools/plan-drift.mjs';
	if (!/\bdriftClean = expandedCount === 0;/.test(t.read(drift) ?? '')) fault(drift, 'a build with an expanded file reads as clean');
}

// Check 7: what the hooks hold is said where each seat reads it first, and the owner's global file stays free of it.
function hookTurnZeroParity(t, fault) {
	const agents = 'project/AGENTS.md';
	const text = t.read(agents) ?? '';
	const at = text.indexOf(`\n${MIRROR_HEAD}\n`);
	if (at < 0) fault(agents, `has no "${MIRROR_HEAD}" section`);
	else {
		const section = text.slice(at + MIRROR_HEAD.length + 2).split('\n## ')[0];
		for (const word of MIRROR_WORDS) if (!section.includes(word)) fault(agents, `the hook mirrors do not name ${word}`);
	}
	for (const role of ['builder', 'tester', 'reviewer']) {
		const file = `user/skills/${role}-rules/SKILL.md`;
		const line = (t.read(file) ?? '').split('\n').find((l) => l.includes('Hooks bind you from the first call'));
		if (!line) { fault(file, 'has no hook mirror line'); continue; }
		for (const word of ROLE_MIRROR_WORDS) if (!line.includes(word)) fault(file, `the hook mirror line does not name ${word}`);
	}
	if (/Hook Mirrors|Hooks bind you/.test(t.read('user/CLAUDE.md') ?? '')) fault('user/CLAUDE.md', 'carries the project hook mirrors, which reach projects with no kit');
}

// Where a script a guide names may sit: the guides write paths for the kit, a project and the Claude folder.
const HOMES = ['', 'project/', 'user/', 'project/.claude/', 'user/skills/'];
const PLACEHOLDER = /^(?:(?:~|\$HOME|\$env:USERPROFILE)\/\.claude\/|\{\{[A-Z_]+\}\}\/|<[^<>]*>\/|\$[A-Z_]+\/|\.\/)+/;

// What the README may not name: files the kit retired, and the kit's old brand and vendor variants. The AWS routing
// variables (CLAUDE_CODE_USE_BEDROCK and the other *_BEDROCK names) are upper case and are no brand.
// Two names are written in parts: Check 13 counts a file as named when any other file spells its name out, and this
// list must not be the reason a retired script that comes back looks used.
const RETIRED_NAMES = ['kit-start.sh', ['doc', 'words'].join('-') + '.cjs', 'mutate' + '.cjs'];
const BRAND_BANNED = [/\bWorking Methodology Kit\b/, /\bMethodology Kit\b/, /GoudyMT\/working-methodology/, /\b(?:AWS|Amazon) Bedrock\b/, /\bBedrock Kit\b/];
// A path in backticks that starts at the repo root: a top-level folder, or one of the root files the README lists.
const README_PATH = /`((?:(?:user|project|rules|memory|standards|scripts|docs|tests|results|\.kit|\.github)\/[\w./-]*)|NEW-PROJECT\.md|EXISTING-PROJECT\.md|THIRD-PARTY\.md|TRIALS\.md|CHANGELOG\.md|LICENSE|NOTICE|VERSION|kit\.config\.json|vendor-index\.json|owner-profile\.example\.md)`/g;
const OWNER_SLOT = /\{\{OWNER_(?:NAME|PROFILE)\}\}/;
const stem = (file) => path.posix.basename(file).replace(/\.md$/, '');
const namedIn = (text, name) => new RegExp(`(?<![\\w-])${esc(name)}(?![\\w-])`).test(text);

// EVT-0332: the README's visuals are what build-readme-visuals.mjs writes today. This kit's own generator renders them
// in memory (the audited tree's copy is never run), and each SVG on disk and each manifest hash must match that render.
const VISUALS_MANIFEST = 'docs/visuals/readme-visuals-manifest.json';
function readmeVisualsFresh(t, fault) {
	const svgs = renderVisuals();
	const want = JSON.parse(visualsManifest(svgs)).files;
	let have = null;
	try { have = t.json(VISUALS_MANIFEST).files; } catch { /* reported below */ }
	if (!have || typeof have !== 'object') return fault(VISUALS_MANIFEST, 'is missing or holds no files map: run node scripts/build-readme-visuals.mjs');
	for (const rel of Object.keys(have)) if (!Object.hasOwn(want, rel)) fault(VISUALS_MANIFEST, `lists ${rel}, which the generator does not write`);
	for (const [rel, sha] of Object.entries(want)) {
		if (have[rel] !== sha) fault(VISUALS_MANIFEST, `the hash for ${rel} is not what the generator writes`);
		const disk = t.read(rel);
		if (disk === null) fault(rel, 'is missing: run node scripts/build-readme-visuals.mjs');
		else if (crypto.createHash('sha256').update(disk, 'utf8').digest('hex') !== sha) fault(rel, 'drifted from what build-readme-visuals.mjs writes');
	}
}

// Check 8: every script, path and flag a guide names is there. The README is read whole: it opens with the Bedrock
// title, names every role and skill and every repo path it points at, and carries no retired file, no old brand and no
// owner-name slot. The three briefs and every SKILL.md carry no slot, and the old standards file is named only on a line
// that says it is the one standards file of an older project.
function docCodeDrift(t, fault) {
	const docs = t.under(/^(README\.md|NEW-PROJECT\.md|TRIALS\.md|user\/CLAUDE\.md|project\/[^/]+\.md|rules\/[^/]+\.md|memory\/[^/]+\.md|user\/agents\/[^/]+\.md|user\/skills\/[^/]+\/(SKILL\.md|references\/[^/]+\.md))$/);
	const roles = t.under(/^user\/agents\/[^/]+\.md$/).length;
	const retired = Object.keys(t.json('kit.config.json').retired?.project || {}).filter((k) => k.startsWith('_'));
	for (const doc of docs) {
		const text = t.read(doc);
		for (const m of text.matchAll(/\bnode[ \t]+["']?([^\s"'`|;)]+\.(?:mjs|cjs|js))["']?([^`\n|;&]*)/g)) {
			const named = m[1].replace(/\\/g, '/').replace(PLACEHOLDER, '');
			if (/[<>{}*$]/.test(named) || !named.includes('/')) continue;
			const found = HOMES.map((h) => h + named).find((p) => t.exists(p));
			if (!found) { fault(doc, `runs ${m[1]}, which is not there`); continue; }
			const source = t.read(found) ?? '';
			for (const flag of m[2].matchAll(/(?:^|[ \t[])(--[a-z][\w-]*)/g)) {
				if (!source.includes(flag[1]) && !source.includes(`'${flag[1].slice(2)}'`)) fault(doc, `passes ${flag[1]} to ${found}, which does not read it`);
			}
		}
		for (const m of text.matchAll(/`((?:scripts|rules|user\/(?:kit-tools|kit-hooks|skills|agents)|docs\/evals)\/[\w./-]+\.(?:mjs|cjs|js|json|md))`/g)) {
			if (!t.exists(m[1])) fault(doc, `names ${m[1]}, which is not there`);
		}
		for (const old of retired) if (new RegExp(`(?:Read|read|open|see)\\s+[\`"\\[]?${esc(old)}`).test(text)) fault(doc, `sends a reader to ${old}, which is retired`);
		for (const m of text.matchAll(/\b(\d+) (?:agent )?role files\b/g)) if (Number(m[1]) !== roles) fault(doc, `says ${m[1]} role files; there are ${roles}`);
	}
	const readme = t.read('README.md');
	if (readme === null) fault('README.md', 'is missing');
	else {
		if (!/^# Bedrock\n/.test(readme)) fault('README.md', 'does not open with the Bedrock title');
		const ver = (t.read('VERSION') ?? '').trim();
		if (ver && !readme.includes(`**v${ver}**`)) fault('README.md', `does not carry the **v${ver}** badge matching VERSION`);
		const openReadme = readme.replace(/<details\b[\s\S]*?<\/details>/gi, '');
		const openAnchors = new Set();
		for (const m of openReadme.matchAll(/<a\b[^>]*\bid=["']([^"']+)["']/gi)) openAnchors.add(m[1]);
		for (const m of openReadme.matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*$/gm)) {
			const slug = m[1].toLowerCase().replace(/[^\w -]/g, '').trim().replace(/\s+/g, '-');
			if (slug) openAnchors.add(slug);
		}
		for (const m of openReadme.matchAll(/\]\(#([^)\s]+)\)/g)) {
			if (!openAnchors.has(m[1])) fault('README.md', `links to #${m[1]} above a fold, which has no open heading or anchor`);
		}
		for (const name of RETIRED_NAMES) if (readme.includes(name)) fault('README.md', `names ${name}, which the kit retired`);
		for (const re of BRAND_BANNED) { const m = re.exec(readme); if (m) fault('README.md', `says "${m[0]}", a name the kit no longer uses`); }
		for (const m of readme.matchAll(README_PATH)) if (!t.exists(m[1])) fault('README.md', `names ${m[1]}, which is not there`);
		for (const file of t.under(/^user\/agents\/[^/]+\.md$/)) if (!namedIn(readme, stem(file))) fault('README.md', `does not name the role ${stem(file)}`);
		for (const skill of new Set(t.under(/^user\/skills\/[^/]+\/./).map((f) => f.split('/')[2]))) if (!namedIn(readme, skill)) fault('README.md', `does not name the skill ${skill}`);
		for (const pic of readme.matchAll(/<picture>[\s\S]*?<\/picture>/g)) {
			for (const m of pic[0].matchAll(/\b(?:srcset|src)="([^"]+)"/g)) {
				// A path that climbs out (..) or starts at a root is never checked against the tree: it is refused.
				if (/(^|[\\/])\.\.([\\/]|$)/.test(m[1]) || /^([\\/]|[A-Za-z]:)/.test(m[1])) fault('README.md', `shows ${m[1]} in a <picture>, a path that leaves the repo`);
				else if (!t.exists(m[1])) fault('README.md', `shows ${m[1]} in a <picture>, which is not there`);
			}
		}
		// The README's pictures are committed SVGs; a Mermaid block renders differently per viewer and is refused.
		if (/^ {0,3}(`{3,}|~{3,})[ \t]*mermaid\b/im.test(readme)) fault('README.md', 'holds a Mermaid block; the README shows committed pictures only');
	}
	readmeVisualsFresh(t, fault);
	const oldStandards = ['README.md', ...t.under(/^user\/skills\/agent-team-build\/templates\/(?:builder|checker|tester)-brief\.md$/)];
	for (const file of oldStandards) {
		for (const line of (t.read(file) ?? '').split('\n')) {
			if (line.includes('_Working Standards.md') && !line.includes('one standards file')) fault(file, 'names _Working Standards.md on a line that does not say it is the one standards file of an older project');
		}
	}
	for (const file of ['README.md', ...t.under(/^user\/skills\/[^/]+\/SKILL\.md$/)]) {
		if (OWNER_SLOT.test(t.read(file) ?? '')) fault(file, 'carries a literal owner-name slot, which install would fill in');
	}
}

// Check 9: a CLAUDE.md hides the AGENTS.md beside and below it unless it imports it, in plain text.
function agentsMdImportParity(t, fault) {
	const imports = (file) => /(^|[\s(])@(?:\.\/)?AGENTS\.md(?=$|[\s).,#])/m.test(prose(t.read(file) ?? '').replace(/(`+)[\s\S]*?\1/g, '').replace(/^(?: {4}|\t).*$/gm, ''));
	if (!imports('project/CLAUDE.md')) fault('project/CLAUDE.md', 'does not import @AGENTS.md outside a code block');
	const cap = t.json('kit.config.json').caps?.agentsMd;
	// #199: the shipped template answers to the tighter caps.agentsMdTemplate when the config names one, counted with LF line ends.
	const tplCap = t.json('kit.config.json').caps?.agentsMdTemplate;
	const tpl = t.read('project/AGENTS.md');
	if (tplCap > 0 && tpl != null && Buffer.byteLength(tpl.replace(/\r\n/g, '\n'), 'utf8') > tplCap) fault('project/AGENTS.md', `is over its template cap of ${tplCap} bytes (counted with LF line ends)`);
	// #199: AGENTS.md and the README say standards/INDEX.md lists every rule ID, so the kit repo's own index holds each one the project's does.
	const indexIds = (text) => new Set([...String(text ?? '').matchAll(/^\| ([a-z0-9-]+) \|/gm)].map((m) => m[1]).filter((id) => id !== 'id'));
	const rootIndex = t.read('standards/INDEX.md');
	const projectIndex = t.read('project/standards/INDEX.md');
	if (rootIndex != null && projectIndex != null) {
		const have = indexIds(rootIndex);
		for (const id of indexIds(projectIndex)) if (!have.has(id)) fault('standards/INDEX.md', `does not list rule ${id}, which project/standards/INDEX.md lists (run node scripts/kit.mjs build)`);
	}
	for (const file of t.under(/(^|\/)AGENTS\.md$/)) {
		const dir = path.posix.dirname(file) === '.' ? '' : `${path.posix.dirname(file)}/`;
		if (cap > 0 && t.bytes(file) > cap) fault(file, `is over its cap of ${cap} bytes`);
		const parts = dir.split('/').filter(Boolean);
		const above = Array.from({ length: parts.length + 1 }, (_, i) => parts.slice(0, i).map((p) => `${p}/`).join(''));
		const hides = above.some((d) => ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'].some((n) => t.exists(d + n)));
		if (hides && !['CLAUDE.md', '.claude/CLAUDE.md'].some((n) => t.exists(dir + n) && imports(dir + n))) fault(file, 'is hidden by a CLAUDE.md that does not import it');
	}
}

// Check 10: a hook's words go out on a channel somebody reads.
const HOOK_SPECIFIC_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'UserPromptExpansion', 'SessionStart', 'SubagentStart', 'PermissionRequest']);
function hookOutputChannels(t, fault) {
	const settings = 'project/.claude/settings.json';
	const entries = [];
	for (const [event, groups] of Object.entries(t.json(settings).hooks || {})) {
		for (const hook of groups.flatMap((e) => e.hooks || [])) {
			const words = [String(hook.command || ''), ...(Array.isArray(hook.args) ? hook.args.map(String) : [])]
				.flatMap((w, k) => (k ? [w] : [...w.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])));
			const arg = words.find((a) => JS_FILE.test(a));
			if (!arg) continue;
			const script = /^\{\{CLAUDE_HOME\}\}\//.test(arg) ? `user/${arg.replace(/^\{\{CLAUDE_HOME\}\}\//, '')}` : `project/${arg.replace(/^\{\{PROJECT_DIR\}\}\//, '')}`;
			entries.push({ event, script, words, source: settings });
		}
	}
	const kitText = t.read('scripts/kit.mjs') ?? '';
	const kitMap = { 'kit-gate.cjs': 'user/kit-hooks/kit-gate.cjs', 'kit-launch.cjs': 'user/kit-tools/kit-launch.cjs' };
	for (const m of kitText.matchAll(/\[\s*['"]([A-Za-z]+)['"]\s*,\s*['"](kit-gate\.cjs|kit-launch\.cjs)['"]/g)) {
		entries.push({ event: m[1], script: kitMap[m[2]], words: [m[2]], source: 'scripts/kit.mjs' });
	}
	for (const agentFile of t.under(/^user\/agents\/[^/]+\.md$/)) {
		const fm = frontmatter(t.read(agentFile));
		if (!fm) continue;
		const hooksBlock = /^hooks:\s*\n((?:[ \t]+.*\n?)*)/m.exec(fm)?.[1];
		if (!hooksBlock) continue;
		let curEvent = null;
		for (const line of hooksBlock.split('\n')) {
			const ev = /^[ \t]{2}([A-Za-z]+):\s*$/.exec(line);
			if (ev) { curEvent = ev[1]; continue; }
			if (!curEvent) continue;
			const hm = /\bkit-hooks\/([\w.-]+\.cjs)\b/.exec(line);
			if (hm) entries.push({ event: curEvent, script: `user/kit-hooks/${hm[1]}`, words: [hm[1]], source: agentFile });
		}
	}
	entries.sort((a, b) => a.script.localeCompare(b.script) || a.event.localeCompare(b.event));
	const seen = new Set();
	for (const { event, script, words, source } of entries) {
		const key = `${event}|${script}|${words.join(' ')}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const text = t.read(script);
		if (text === null) { fault(source, `wires ${script}, which is not there`); continue; }
		// kit-hook.cjs's compact notice is for the owner alone, and kit-launch.cjs ConfigChange is an internal config guard.
		if (script.endsWith('/kit-hook.cjs') && event === 'PreCompact' && words.includes('pre-compact')) continue;
		if (script === 'user/kit-tools/kit-launch.cjs' && event === 'ConfigChange') continue;
		if (MUTE_EVENTS.has(event)) {
			const code = t.code(script);
			for (const m of code.matchAll(/\b(?:console\s*\.\s*log|process\s*\.\s*stdout\s*\.\s*write)\s*\(/g)) {
				if (!/^\s*(?:`\$\{\s*)?JSON\s*\.\s*stringify\b/.test(text.slice(m.index + m[0].length))) fault(script, `writes plain text on ${event}, which only a debug log sees`);
			}
		}
		if (/JSON\.stringify\(\{\s*systemMessage\b[^,{}]*\}\)/.test(text)) fault(script, 'sends only a systemMessage, which the model never reads');
		for (const vm of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{\s*systemMessage\b[^,{}]*\}/g)) {
			const id = vm[1];
			const uses = new RegExp(`\\bJSON\\s*\\.\\s*stringify\\s*\\(\\s*${id}\\s*\\)`).test(text);
			const enriched = new RegExp(`\\b${id}\\s*\\.\\s*(?:hookSpecificOutput|decision)\\b`).test(text);
			if (uses && !enriched) fault(script, 'sends only a systemMessage, which the model never reads');
		}
		if (HOOK_SPECIFIC_EVENTS.has(event)) {
			const names = [...text.matchAll(/\bhookEventName\s*:\s*['"]([A-Za-z]+)['"]/g)].map((m) => m[1]);
			if (names.length && !names.includes(event)) fault(script, `names the event ${names[0]}, and is not wired to it`);
		}
	}
}

// Check 11: no skill is bigger than its cap.
function skillByteCaps(t, fault) {
	const skillCap = t.json('kit.config.json').caps?.skill;
	if (!(skillCap > 0)) return fault('kit.config.json', 'caps.skill is not a size');
	for (const file of t.under(/^user\/skills\/[^/]+\/SKILL\.md$/)) {
		const bytes = t.bytes(file);
		if (bytes > skillCap) fault(file, `${bytes} bytes, over caps.skill of ${skillCap}`);
	}
}

// Check 12: every skill says what it is, and every file it ships is reached from its SKILL.md.
function skillDisclosureGraph(t, fault) {
	const skills = new Map();
	for (const file of t.under(/^user\/skills\/[^/]+\/./)) {
		const [, , name, ...rest] = file.split('/');
		if (!skills.has(name)) skills.set(name, []);
		skills.get(name).push(rest.join('/'));
	}
	for (const [name, files] of skills) {
		const base = `user/skills/${name}`;
		const head = files.includes('SKILL.md') ? frontmatter(t.read(`${base}/SKILL.md`)) : null;
		if (head === null) { fault(`${base}/SKILL.md`, 'is missing, or has no frontmatter'); continue; }
		if (field(head, 'name') !== name) fault(`${base}/SKILL.md`, `its name is not ${name}`);
		if (!field(head, 'description')) fault(`${base}/SKILL.md`, 'has no description');
		if (name.endsWith('-rules') && field(head, 'user-invocable') !== 'false') fault(`${base}/SKILL.md`, 'a rules skill must say user-invocable: false');
		const wanted = files.filter((f) => f !== 'SKILL.md' && !/(^|\/)SOURCES\.md$/.test(f) && !/(^|\/)licenses\//.test(f));
		const reached = new Set(['SKILL.md']);
		for (const from of reached) {
			const text = t.read(`${base}/${from}`) ?? '';
			const dir = path.posix.dirname(from);
			for (const f of wanted) {
				if (reached.has(f)) continue;
				const near = path.posix.relative(dir, f);
				const folder = path.posix.dirname(f);
				// A folder named as a whole ("examples/") reaches what it holds.
				if (text.includes(f) || text.includes(near) || text.includes(path.posix.basename(f)) || (folder !== '.' && new RegExp(`${esc(folder)}/(?![\\w.-])`).test(text))) reached.add(f);
			}
		}
		for (const f of wanted) if (!reached.has(f)) fault(`${base}/${f}`, 'is not reached from its SKILL.md');
		for (const from of files.filter((f) => f.endsWith('.md') && !/(^|\/)(SOURCES\.md|licenses\/|templates\/|examples\/)/.test(f))) {
			for (const m of prose(t.read(`${base}/${from}`) ?? '').replace(/`[^`\n]*`/g, '').matchAll(/\]\(([^)\s#<>{}]+)(?:#[^)]*)?\)/g)) {
				if (/^[a-z]+:/i.test(m[1])) continue;
				const target = path.posix.join(base, path.posix.dirname(from), m[1]);
				if (!t.exists(target)) fault(`${base}/${from}`, `links to ${m[1]}, which is not there`);
			}
		}
	}
}

const DEAD_BRANCH = /\bif\s*\(\s*(?:false|true|0|1)\s*\)|^[ \t]*(?:export\s+)?const\s+[A-Z][A-Z0-9_]*\s*=\s*(?:true|false)\s*;/m;
const EXPORT_DECL = /^[ \t]*export\s+(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
const CJS_DECL = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gm;
const CJS_LIST = /^module\.exports\s*=\s*\{([^{}]*)\}/gm;
const LOCAL_FN = /^[ \t]*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm;

const IDENT_START = new Uint8Array(128);
const IDENT_CHAR = new Uint8Array(128);
for (let c = 65; c <= 90; c++) { IDENT_START[c] = 1; IDENT_CHAR[c] = 1; }
for (let c = 97; c <= 122; c++) { IDENT_START[c] = 1; IDENT_CHAR[c] = 1; }
for (let c = 48; c <= 57; c++) IDENT_CHAR[c] = 1;
IDENT_START[95] = 1; IDENT_CHAR[95] = 1;
IDENT_START[36] = 1; IDENT_CHAR[36] = 1;

const IDENT_MASK = new Uint8Array(65536);

function buildIdentFilter(target, mask = new Uint8Array(65536)) {
	let minLen = Infinity;
	let maxLen = 0;
	const slots = [];
	for (const name of target.keys ? target.keys() : target) {
		const len = name.length;
		if (len < minLen) minLen = len;
		if (len > maxLen) maxLen = len;
		const h = (name.charCodeAt(0) * 2053 + name.charCodeAt(len - 1) * 1031 + (len > 1 ? name.charCodeAt(1) * 257 : 0) + len * 131) & 0xFFFF;
		if (!mask[h]) { mask[h] = 1; slots.push(h); }
	}
	return { minLen, maxLen, mask, slots };
}

function clearIdentFilter(filter) {
	const { mask, slots } = filter;
	for (let i = 0; i < slots.length; i++) mask[slots[i]] = 0;
}

function addIdentCounts(text, target, filter, out, standalone) {
	const { minLen, maxLen, mask } = filter;
	if (maxLen === 0) return;
	const len = text.length;
	let i = 0;
	while (i < len) {
		const c = text.charCodeAt(i);
		if (c < 128 && IDENT_START[c]) {
			const start = i;
			i++;
			while (i < len) {
				const d = text.charCodeAt(i);
				if (d < 128 && IDENT_CHAR[d]) i++;
				else break;
			}
			const wLen = i - start;
			if (wLen < minLen || wLen > maxLen) continue;
			const h = (c * 2053 + text.charCodeAt(i - 1) * 1031 + (wLen > 1 ? text.charCodeAt(start + 1) * 257 : 0) + wLen * 131) & 0xFFFF;
			if (!mask[h]) continue;
			if (standalone && start > 0) {
				const prev = text.charCodeAt(start - 1);
				if (prev < 128 && IDENT_CHAR[prev]) continue;
			}
			const w = text.slice(start, i);
			if (target.has(w)) out.set(w, (out.get(w) || 0) + 1);
		} else {
			i++;
		}
	}
}

const isIdent = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
function countIdentUpTo(src, name, limit) {
	let n = 0;
	let pos = 0;
	const len = name.length;
	while ((pos = src.indexOf(name, pos)) !== -1) {
		const before = pos > 0 ? src.charCodeAt(pos - 1) : 0;
		const after = pos + len < src.length ? src.charCodeAt(pos + len) : 0;
		if (!isIdent(before) && !isIdent(after) && ++n > limit) return n;
		pos += len;
	}
	return n;
}

/** Fast charCode JS comment/string/regex blanker; returns null on ambiguous syntax so caller falls back to lexJs. */
function fastStripJs(src) {
	const n = src.length;
	const out = new Array(n);
	const tplDepth = [];
	let braceDepth = 0;
	let i = 0;
	let lastNonWs = 0;
	let prevWord = '';
	const regexOk = () => lastNonWs === 0 || lastNonWs === 40 || lastNonWs === 91 || lastNonWs === 123 || lastNonWs === 44
		|| lastNonWs === 59 || lastNonWs === 58 || lastNonWs === 61 || lastNonWs === 33 || lastNonWs === 63 || lastNonWs === 38
		|| lastNonWs === 124 || lastNonWs === 43 || lastNonWs === 45 || lastNonWs === 42 || lastNonWs === 37 || lastNonWs === 94
		|| lastNonWs === 126 || lastNonWs === 60 || lastNonWs === 62 || lastNonWs === 10
		|| prevWord === 'return' || prevWord === 'case' || prevWord === 'throw' || prevWord === 'typeof'
		|| prevWord === 'void' || prevWord === 'delete' || prevWord === 'in' || prevWord === 'of' || prevWord === 'await' || prevWord === 'yield';
	if (n >= 2 && src.charCodeAt(0) === 35 && src.charCodeAt(1) === 33) {
		while (i < n && src.charCodeAt(i) !== 10) { out[i++] = ' '; }
	}
	while (i < n) {
		const c = src.charCodeAt(i);
		if (c === 47 && i + 1 < n) {
			const next = src.charCodeAt(i + 1);
			if (next === 47) {
				while (i < n && src.charCodeAt(i) !== 10) { out[i++] = ' '; }
				continue;
			}
			if (next === 42) {
				out[i++] = ' '; out[i++] = ' ';
				let closed = false;
				while (i < n) {
					const d = src.charCodeAt(i);
					if (d === 42 && i + 1 < n && src.charCodeAt(i + 1) === 47) { out[i++] = ' '; out[i++] = ' '; closed = true; break; }
					out[i++] = d === 10 ? '\n' : ' ';
				}
				if (!closed) return null;
				continue;
			}
			if (regexOk()) {
				out[i++] = ' ';
				let inClass = false;
				let closed = false;
				while (i < n) {
					const d = src.charCodeAt(i);
					if (d === 10) return null;
					if (d === 92 && i + 1 < n) { out[i++] = ' '; out[i++] = src.charCodeAt(i) === 10 ? '\n' : ' '; continue; }
					if (d === 91) inClass = true;
					else if (d === 93) inClass = false;
					else if (d === 47 && !inClass) { out[i++] = ' '; closed = true; break; }
					out[i++] = ' ';
				}
				if (!closed) return null;
				while (i < n && isIdent(src.charCodeAt(i))) { out[i++] = ' '; }
				lastNonWs = 41; prevWord = '';
				continue;
			}
		}
		if (c === 39 || c === 34) {
			const q = c;
			out[i++] = ' ';
			let closed = false;
			while (i < n) {
				const d = src.charCodeAt(i);
				if (d === 92 && i + 1 < n) { out[i++] = ' '; out[i++] = src.charCodeAt(i) === 10 ? '\n' : ' '; continue; }
				out[i++] = d === 10 ? '\n' : ' ';
				if (d === q) { closed = true; break; }
			}
			if (!closed) return null;
			lastNonWs = 41; prevWord = '';
			continue;
		}
		if (c === 96) {
			out[i++] = ' ';
			let closed = false;
			while (i < n) {
				const d = src.charCodeAt(i);
				if (d === 92 && i + 1 < n) { out[i++] = ' '; out[i++] = src.charCodeAt(i) === 10 ? '\n' : ' '; continue; }
				if (d === 36 && i + 1 < n && src.charCodeAt(i + 1) === 123) {
					out[i++] = ' '; out[i++] = ' ';
					tplDepth.push(braceDepth);
					braceDepth++;
					lastNonWs = 123; prevWord = '';
					closed = true;
					break;
				}
				out[i++] = d === 10 ? '\n' : ' ';
				if (d === 96) { closed = true; lastNonWs = 41; prevWord = ''; break; }
			}
			if (!closed) return null;
			continue;
		}
		if (c === 123) { braceDepth++; out[i++] = '{'; lastNonWs = 123; prevWord = ''; continue; }
		if (c === 125) {
			braceDepth--;
			if (tplDepth.length > 0 && braceDepth === tplDepth[tplDepth.length - 1]) {
				tplDepth.pop();
				out[i++] = ' ';
				let closed = false;
				while (i < n) {
					const d = src.charCodeAt(i);
					if (d === 92 && i + 1 < n) { out[i++] = ' '; out[i++] = src.charCodeAt(i) === 10 ? '\n' : ' '; continue; }
					if (d === 36 && i + 1 < n && src.charCodeAt(i + 1) === 123) {
						out[i++] = ' '; out[i++] = ' ';
						tplDepth.push(braceDepth);
						braceDepth++;
						lastNonWs = 123; prevWord = '';
						closed = true;
						break;
					}
					out[i++] = d === 10 ? '\n' : ' ';
					if (d === 96) { closed = true; lastNonWs = 41; prevWord = ''; break; }
				}
				if (!closed) return null;
				continue;
			}
			out[i++] = '}'; lastNonWs = 125; prevWord = ''; continue;
		}
		if (c < 128 && IDENT_START[c]) {
			const start = i;
			out[i] = src[i]; i++;
			while (i < n) {
				const d = src.charCodeAt(i);
				if (d < 128 && IDENT_CHAR[d]) { out[i] = src[i]; i++; } else break;
			}
			prevWord = i - start <= 8 ? src.slice(start, i) : '';
			lastNonWs = 65;
			continue;
		}
		out[i] = src[i];
		if (c !== 32 && c !== 9 && c !== 13) {
			lastNonWs = c;
			prevWord = '';
		}
		i++;
	}
	return out.join('');
}

const PROD_META_CACHE = new Map();

/** Pure per-file prod metadata cached by exact file text (bounded by lexCacheMax). */
function getProdMeta(text) {
	let meta = PROD_META_CACHE.get(text);
	if (meta !== undefined) return meta;
	const exportNames = [...[...text.matchAll(EXPORT_DECL), ...text.matchAll(CJS_DECL)].map((m) => m[1]),
		...[...text.matchAll(CJS_LIST)].flatMap((m) => m[1].split(',').map((s) => /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(s)?.[1]).filter(Boolean))];
	const fnNames = [];
	for (const m of text.matchAll(LOCAL_FN)) fnNames.push(m[1]);
	let fast = undefined;
	const getFast = () => { if (fast === undefined) fast = fastStripJs(text); return fast; };
	const fnCandidates = [];
	if (fnNames.length) {
		const fnSet = new Set(fnNames);
		const counts = new Map();
		const fnFilter = buildIdentFilter(fnSet, IDENT_MASK);
		try {
			addIdentCounts(text, fnSet, fnFilter, counts, true);
		} finally {
			clearIdentFilter(fnFilter);
		}
		for (const name of fnNames) {
			if ((counts.get(name) || 0) > 2) continue;
			const fCode = getFast();
			if (fCode !== null && countIdentUpTo(fCode, name, 1) > 1) continue;
			fnCandidates.push(name);
		}
	}
	let deadBranchCandidate = false;
	if (DEAD_BRANCH.test(text)) {
		const fCode = getFast();
		deadBranchCandidate = fCode === null || DEAD_BRANCH.test(fCode);
	}
	meta = { exportNames, fnCandidates, deadBranchCandidate };
	return cacheSet(PROD_META_CACHE, text, meta);
}

// Check 13: no shipped script, export or function that nothing uses, and no branch a literal has switched off. A cheap
// read of the raw text picks the candidates; each is confirmed on the lexed code, so a name in a string or a comment
// raises no finding.
function deadSurfaceAudit(t, fault) {
	const prod = t.under(JS_FILE).filter((f) => !/^(tests|docs)\//.test(f) && !/(^|\/)\d+\.\d+\.\d+-[^/]*\.mjs$/.test(f));
	const declared = new Map();
	const exportsOf = [];
	const counted = new Set();
	const metas = new Array(prod.length);
	for (let i = 0; i < prod.length; i++) {
		const file = prod[i];
		const text = t.read(file);
		const meta = getProdMeta(text);
		metas[i] = meta;
		const names = meta.exportNames;
		for (const name of names) exportsOf.push([file, name]);
		if (!counted.has(text)) for (const name of names) declared.set(name, (declared.get(name) || 0) + 1);
		counted.add(text);
	}
	const words = new Map();
	const declaredFilter = buildIdentFilter(declared, IDENT_MASK);
	try {
		for (const text of t.uniqueTexts) addIdentCounts(text, declared, declaredFilter, words, false);
	} finally {
		clearIdentFilter(declaredFilter);
	}
	for (const file of prod) {
		if (!mentioned(t, file, path.posix.basename(file))) fault(file, 'nothing names this file');
	}
	const reported = new Set();
	const report = (file, name, detail) => {
		const key = `${file}#${name}`;
		if (reported.has(key)) return;
		reported.add(key);
		fault(file, detail);
	};
	for (const [file, name] of exportsOf) {
		if ((words.get(name) || 0) <= (declared.get(name) || 0) && new RegExp(`(?<![\\w$])${esc(name)}(?![\\w$])`).test(t.code(file))) report(file, name, `exports ${name}, which nothing calls`);
	}
	for (let i = 0; i < prod.length; i++) {
		const file = prod[i];
		const { fnCandidates, deadBranchCandidate } = metas[i];
		let code = null;
		if (fnCandidates.length) {
			code = t.code(file);
			for (const name of fnCandidates) {
				if (new RegExp(`^[ \\t]*(?:async\\s+)?function\\s*\\*?\\s*${esc(name)}\\s*\\(`, 'm').test(code) && countIdentUpTo(code, name, 1) <= 1) report(file, name, `${name} is never called`);
			}
		}
		if (deadBranchCandidate && DEAD_BRANCH.test(code ?? (code = t.code(file)))) {
			report(file, 'branch', 'a literal switches a branch off or on for good');
		}
	}
}

// Check 14: the scorer brief keeps its history and says how a score is given.
function scorerBriefCalibration(t, fault) {
	const file = 'docs/evals/recall-scorer-brief.md';
	const text = t.read(file) ?? '';
	const version = currentVersion(text);
	if (!(version >= RULER_FLOOR.brief)) fault(file, `is on v${version}, under v${RULER_FLOOR.brief}`);
	const old = text.indexOf(BRIEF_HISTORY_HEAD);
	if (old < 0 || crypto.createHash('sha256').update(text.slice(old)).digest('hex') !== BRIEF_HISTORY_SHA) fault(file, 'v2 or v1 is not as it was written');
	const now = old < 0 ? text : text.slice(0, old);
	if (!now.split('\n').some((l) => /0\|1|1\|0/.test(l) && /range/i.test(l) && /Likert/i.test(l) && l.includes('0.5'))) fault(file, 'no one line gives the 0|1 rule and bans a range, a Likert scale and 0.5');
	for (const word of ['PASS 1', 'FAIL 0', 'BORDERLINE']) if (!now.includes(word)) fault(file, `has no ${word} example`);
	if (!/AC1 ?< ?0\.70/.test(now) || !/>= ?2 splits/.test(now)) fault(file, 'has no rule for scorers who keep disagreeing');
}

// What only main runs, by job and step ('' is the job's own if), and the base-copy steps that have no run of the pull
// request's copy. Each is listed here on purpose.
const MAIN_ONLY_OK = Object.freeze({ 'unit-tests': ['Every test, with the coverage map', 'Keep the coverage map part'], 'map-merge': [''], 'windows-tests': ['Keep the Windows test times'] });
const BASE_ONLY_OK = Object.freeze({ 'kit-tests': ['Attempt check', "Time budget of the run's jobs"] });
const MAIN_ONLY_IF = /github\.event_name\s*(?:!=\s*'pull_request'|==\s*'push')/;
const BASE_SCRIPT = /\$RUNNER_TEMP\/base\/([\w./-]+\.(?:mjs|cjs|js))/g;
const REF_PARITY_JOBS = Object.freeze(['unit-tests', 'test-check', 'windows-tests', 'slow-tests']);
const REF_PARITY_CMD = /\bgit\s+branch\s+-f\s+main\b/;
const PR_ONLY_IF = /github\.event_name\s*==\s*'pull_request'/;

/** Each job (name '') and step of a workflow, with its if line and its lines less the comments. */
function workflowSteps(text) {
	const out = [];
	let job = null;
	let at = null;
	for (const line of text.slice(text.search(/^jobs:\s*$/m)).split('\n')) {
		if (/^\s*#/.test(line)) continue;
		const head = /^ {2}([\w-]+):\s*$/.exec(line);
		if (head) { job = head[1]; out.push(at = { job, name: '', cond: '', body: '' }); continue; }
		if (!at) continue;
		const step = /^ {6}- (.*)$/.exec(line);
		if (step) out.push(at = { job, name: step[1], cond: '', body: '' });
		const key = step ? step[1] : /^ {8}(\S.*)$/.exec(line)?.[1] ?? (at.name === '' ? /^ {4}(if: .*)$/.exec(line)?.[1] : undefined);
		if (key?.startsWith('name: ')) at.name = key.slice(6).trim();
		else if (key?.startsWith('if: ')) at.cond = key.slice(4);
		at.body += `${line}\n`;
	}
	return out;
}

// Check 15, report only: a step only main runs, or a script a pull request runs only from the base copy, fails for the
// first time after its merge. Each is listed above, or the pull request runs its own copy somewhere too.
function mainCiParity(t, fault, warn) {
	const ci = '.github/workflows/ci.yml';
	const text = t.read(ci);
	if (text === null) return;
	const steps = workflowSteps(text);
	for (const s of steps) {
		const where = s.name ? `job ${s.job}, step "${s.name}"` : `job ${s.job}`;
		if (MAIN_ONLY_IF.test(s.cond) && !MAIN_ONLY_OK[s.job]?.includes(s.name)) warn(ci, `${where} runs only on main and is not listed: ${/^\s*(?:- )?run: (.+)$/m.exec(s.body)?.[1] ?? 'no one-line run'}`);
		if (/PR's own copy|dry-run/i.test(s.name) || BASE_ONLY_OK[s.job]?.includes(s.name)) continue;
		for (const rel of new Set([...s.body.matchAll(BASE_SCRIPT)].map((m) => m[1]))) {
			const own = new RegExp(`(?:^|[\\s(])node\\s+${esc(rel)}(?![\\w./-])`, 'm');
			if (!steps.some((other) => other !== s && own.test(other.body))) warn(ci, `${where} runs ${rel} from the base copy, and no other step runs the pull request's copy`);
		}
	}
	for (const job of REF_PARITY_JOBS) {
		const hasParity = steps.some((s) => s.job === job && s.name !== '' && PR_ONLY_IF.test(s.cond) && REF_PARITY_CMD.test(s.body));
		if (!hasParity) warn(ci, `job ${job} has no pull_request step running git branch -f main`);
	}
}

const CHECKS = [modeToDoc, ledgerHonesty, cliMemoryPerms, guardPrecision, ciAndOrphans, evalAndFloor, hookTurnZeroParity, docCodeDrift,
	agentsMdImportParity, hookOutputChannels, skillByteCaps, skillDisclosureGraph, deadSurfaceAudit, scorerBriefCalibration, mainCiParity];

/**
 * Run every check on a kit tree.
 *
 * Args:
 *     root: the kit folder to judge
 *
 * Returns:
 *     a promise of { ok, elapsedMs, checks: [{ id, ok }], faults: [{ check, file, detail }], warnings (the same shape, from
 *     a report-only check), summary }; a check that cannot read what it judges is a fault, never a pass
 */
export async function runAudit(root = SELF_ROOT) {
	const started = performance.now();
	const t = await scan(path.resolve(root));
	const faults = [];
	const warnings = [];
	const checks = CHECK_IDS.map((id, i) => {
		const before = faults.length;
		const fault = (file, detail) => { faults.push({ check: id, file, detail }); };
		const warn = (file, detail) => { warnings.push({ check: id, file, detail }); };
		try {
			CHECKS[i](t, fault, warn);
		} catch (e) {
			fault('', `the check could not run: ${e.message}`);
		}
		return { id, ok: faults.length === before };
	});
	const failed = checks.filter((c) => !c.ok).length;
	return {
		ok: faults.length === 0,
		elapsedMs: Math.round(performance.now() - started),
		checks,
		faults,
		warnings,
		summary:`${checks.length - failed} of ${checks.length} checks pass, ${faults.length} findings, ${t.files.length} files`,
	};
}

async function main(argv) {
	let root = SELF_ROOT;
	let json = false;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--json') json = true;
		else if (argv[i] === '--root' && argv[i + 1] && !argv[i + 1].startsWith('--')) root = argv[++i];
		else {
			process.stderr.write('usage: node scripts/coherence-audit.mjs [--root <dir>] [--json]\n');
			return 2;
		}
	}
	if (!fs.existsSync(path.join(root, 'kit.config.json'))) {
		process.stderr.write(`coherence-audit: ${root} is not a kit tree\n`);
		return 2;
	}
	const res = await runAudit(root);
	try {
		const common = checkCommonDir(root);
		if (common && common.ok && common.commonDir) {
			appendEventBestEffort(common.commonDir, {
				kind: 'verify',
				tool: 'coherence-audit',
				ok: res.ok,
				faults: res.faults.length,
				msg: String(res.summary || '').slice(0, 140),
			});
		}
	} catch { /* best-effort only */ }
	if (json) console.log(JSON.stringify(res));
	else {
		for (const f of res.faults) console.log(`FAIL  ${f.check}  ${f.file}: ${f.detail}`);
		for (const w of res.warnings) console.log(`WARN  ${w.check}  ${w.file}: ${w.detail}`);
		console.log(`coherence-audit: ${res.summary} (${res.elapsedMs} ms)`);
	}
	return res.ok ? 0 : 1;
}

if (isMain(import.meta.url, process.argv[1])) process.exitCode = await main(process.argv.slice(2));
