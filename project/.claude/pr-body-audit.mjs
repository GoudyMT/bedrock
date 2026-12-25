import crypto from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import safeSpawn from './safe-spawn.cjs';
import { carriesPhrase } from './canary-phrase.mjs';
import { versionBumpCheck, resolveAuditBase, hotfixVisualsExemptCheck } from './version-bump-check.mjs';
import { attributionFaults, entities } from './no-attribution.mjs';
import { BESPOKE_FROM, checkSection, locateAll, claimedMoves, CHART_LINE, SHOT_LINE, SCREEN_LINE, PRIVATE, repoOf } from './visuals.mjs';

const SECRET_VALUE_RE = String.raw`[^\s"'$<{]`;
const SECRET_VALUE = [
	['anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
	['openai-style key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/],
	['stripe-style key', /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/],
	['stripe webhook secret', /\bwhsec_[A-Za-z0-9]{24,}/],
	['github token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
	['github fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{50,}/],
	['slack token', /\bxox[abposr]-[A-Za-z0-9-]{20,}/],
	['google api key', /\bAIza[A-Za-z0-9_-]{35}\b/],
	['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
	['aws access key', /\bAKIA[0-9A-Z]{16}\b/],
	['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/],
	['azure storage key', /\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/],
	['gitlab token', /\bglpat-[A-Za-z0-9_-]{20,}/],
	['hugging face token', /\bhf_[A-Za-z0-9]{30,}/],
	['sendgrid key', /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/],
	['google oauth secret', /\bGOCSPX-[A-Za-z0-9_-]{20,}/],
	['xai api key', /\bxai-[A-Za-z0-9_-]{20,}/],
	['google oauth access token', /\bya29\.[A-Za-z0-9_.-]{20,}/],
	['google oauth refresh token', /(?<![A-Za-z0-9_/-])1\/\/[A-Za-z0-9_-]{20,}/],
	['slack webhook', /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{20,}/],
	['putty private key', /PuTTY-User-Key-File-\d+:/],
	['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
	['url with a password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/$<{]{6,}@[^\s/]+/i],
	['bearer header', new RegExp(String.raw`\bauthorization\s*:\s*(bearer|basic|token)\s+${SECRET_VALUE_RE}{16,}`, 'i')],
	['assigned secret', /(api[_-]?key|secret|token|password|bearer)["']?\s*[:=]\s*["'][^"'\s]{16,}["']/i],
	['assigned secret', /(api[_-]?key|secret|token|passw(or)?d|access[_-]?key)\w*\s*[:=]\s*(?![A-Za-z_]\w*(\.\w+)+\b)(?=[A-Za-z0-9+/=_.~-]*\d)[A-Za-z0-9+/=_.~-]{16,}(?![^\s;,])/i],
];

function ensurePlainShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}
// A plain, single-link regular file, read through O_NOFOLLOW and compared with its lstat. Throws (code ENOENT when
// absent, EUNSAFE for a link, a multi-link file, a non-file or one over the cap) so the caller can fail closed.
function readPlainFile(file, maxBytes) {
	const unsafe = (msg) => Object.assign(new Error(msg), { code: 'EUNSAFE' });
	const pre = lstatSync(file, { bigint: true });
	if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n) throw unsafe('not a plain single-link file');
	if (pre.size > BigInt(maxBytes)) throw unsafe('file is over the size cap');
	let fd = null;
	try {
		fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n || fst.size > BigInt(maxBytes) || fst.dev !== pre.dev || fst.ino !== pre.ino) throw unsafe('file changed or is not plain');
		const size = Number(fst.size);
		const buf = Buffer.alloc(size);
		let off = 0;
		while (off < size) {
			const n = readSync(fd, buf, off, size - off, off);
			if (n <= 0) break;
			off += n;
		}
		return buf.subarray(0, off).toString('utf8');
	} finally {
		if (fd !== null) closeSync(fd);
	}
}
function writeShadowFile(file, fields) {
	let fd = null;
	try {
		if (!ensurePlainShadowDir(path.dirname(file))) { process.stderr.write('hookFault\n'); return; }
		const pre = lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) { process.stderr.write('hookFault\n'); return; }
		const clean = {};
		for (const k of Object.keys(fields).sort()) clean[k] = fields[k];
		const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex');
		const line = JSON.stringify({ ...fields, rowSha256 });
		if (Buffer.byteLength(line) > 400 || /[^\x20-\x7e]/.test(line)) { process.stderr.write('hookFault\n'); return; }
		const nof = fsConstants.O_NOFOLLOW || 0;
		const flags = pre
			? (fsConstants.O_APPEND | fsConstants.O_WRONLY | nof)
			: (fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_APPEND | fsConstants.O_WRONLY | nof);
		fd = openSync(file, flags, 0o600);
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) { process.stderr.write('hookFault\n'); return; }
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) { process.stderr.write('hookFault\n'); return; }
		if (!pre) {
			const post = lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) { process.stderr.write('hookFault\n'); return; }
		}
		writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { chmodSync(file, 0o600); } catch { /* Windows */ } }
	} catch { process.stderr.write('hookFault\n'); } finally {
		if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
	}
}
function emitEvt0452(env, fields) {
	try {
		const override = env.SHADOW_EVT_0452_PR_METRICS || '';
		if (env.NODE_TEST_CONTEXT && !override) return;
		if (!override && env.KIT_SHADOW_OPT_IN !== '1' && (env.CI || env.GITHUB_ACTIONS)) return;
		let file = override;
		if (!file) {
			const common = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
			if (!common || common.status !== 0 || common.error || !String(common.stdout || '').trim()) { process.stderr.write('hookFault\n'); return; }
			file = path.join(path.resolve(process.cwd(), common.stdout.trim()), 'shadow', 'shadow-evt-0452-pr-metrics-cleanup.jsonl');
		}
		writeShadowFile(file, fields);
	} catch { process.stderr.write('hookFault\n'); }
}

// PR Body v4 Option B L1.1..L1.4 gates (from 2.3.0): code-constant shadow/observe mode until soak graduation.
const PR_BODY_V4_GATE_MODE = 'shadow';
const V4_ROLLBACK_FILE = 'evt-0422-pr-body-v4-rollback.json';
const V4_ROLLBACK_MAX_BYTES = 4096;
// L1.6 Flowers First / Dirt & Grass Below (from 2.4.1; 2.4.0 and earlier grandfathered): warn-only shadow soak
// (n >= 10, no agent-writable rollback latch, no env bypass; owner rollback via git revert or cardFormat "value").
const FLOWERS_FIRST_GATE_MODE = 'shadow';
const FLOWERS_SOAK = { id: 'shadow-intake-168-pr-visuals-bespoke', minRuns: 10, rollbackLatchPath: null };
const PLUMBING_RE = /\b(?:tests?|test count|coverage|shadow allowlist|allowlist rows?|day caps?|files? changed|lines? changed|lint(?:ing)?|refactor(?:s|ed|ing)?|renamed?|dependenc(?:y|ies)|version bumps?|ci|internal)\b/i;
const INTERNAL_ID_PATTERNS = [
	/\bEVT-\d+\b/i,
	/\bRETRO-G\d+\b/i,
	/\bIntake\s+#\d+/i,
	/\bWeekly\s+#\d+/i,
	/\bSPOF-\d+\b/i,
	/\bNG\s+#\d+/i,
	/\bK\d{2,4}\b/,
	/\bU[1-9]\b/,
];
const HOLLOW_WHY_RE = /^(?:because\s+(?:it\s+is\s+)?(?:needed|required|better)|per\s+spec|see\s+above|fixes?\s+(?:the\s+)?issue|improves?\s+things?|tbd|todo)\.?$/i;
const SCRIPT_PATH_RE = /(?:scripts|project\/\.claude|user\/kit-tools|user\/kit-hooks|user\/skills)\/[\w./-]+\.(?:mjs|cjs|js)\b|\b[\w-]+\.(?:mjs|cjs)\b/i;

function semverParts(ver) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(ver ?? ''));
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function semverAtLeast(ver, floor) {
	const p = semverParts(ver);
	if (!p) return false;
	return p[0] > floor[0] || (p[0] === floor[0] && (p[1] > floor[1] || (p[1] === floor[1] && p[2] >= floor[2])));
}
function isPatchSemver(ver) {
	const p = semverParts(ver);
	return Boolean(p && p[2] > 0);
}
function isCiEnv(env = process.env) {
	return Boolean(env && (env.CI === '1' || env.CI === 'true' || env.GITHUB_ACTIONS === '1' || env.GITHUB_ACTIONS === 'true'));
}
function v4RollbackState(repoRoot) {
	if (isCiEnv(process.env)) return { rolled: false, fault: null };
	const common = safeSpawn.gitRead(repoRoot, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	if (common.status !== 0) return { rolled: false, fault: null };
	const at = path.join(path.resolve(repoRoot, common.stdout.trim()), V4_ROLLBACK_FILE);
	const bad = { rolled: false, fault: `${V4_ROLLBACK_FILE} is not a plain ASCII file <= ${V4_ROLLBACK_MAX_BYTES} bytes` };
	try {
		if (!lstatSync(at).isFile()) return bad;
	} catch (e) {
		return e.code === 'ENOENT' ? { rolled: false, fault: null } : bad;
	}
	let fd = null;
	try {
		fd = openSync(at, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > V4_ROLLBACK_MAX_BYTES) return bad;
		const buf = Buffer.alloc(st.size);
		readSync(fd, buf, 0, st.size, 0);
		const txt = buf.toString('utf8');
		if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(txt)) return bad;
		const parsed = JSON.parse(txt);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return bad;
		const flag = typeof parsed.rollback === 'boolean' ? parsed.rollback : typeof parsed.active === 'boolean' ? parsed.active : null;
		return flag === null ? bad : { rolled: flag, fault: null };
	} catch {
		return bad;
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

// The large-PR body audit: a feature or large PR body that is detailed but not a text wall. The
// changes read as a before / after table; decisions and the review stay on screen. T13 (the owner, 2026-11-10): what
// GitHub already shows (the file list on the Files tab, every gate on the Checks tab) is not repeated, and the review
// rows are the project's own (.kit/pr-body.json), so no row says "not touched".
// Small PRs (docs, chore, test, bump, a quality-of-life fix) keep their own short form: pr-body-audit-lean.mjs.
// // Usage: node .claude/pr-body-audit.mjs <body.md> "<title>"

const rawCliArgs = process.argv.slice(2);
const v4EnforceFlag = rawCliArgs.includes('--v4-enforce') || PR_BODY_V4_GATE_MODE === 'enforce';
const opticalLensEnforceFlag = rawCliArgs.includes('--optical-lens-enforce');
const flowersEnforceFlag = rawCliArgs.includes('--flowers-enforce') || FLOWERS_FIRST_GATE_MODE === 'enforce';
const [file, title, number] = rawCliArgs.filter((a) => a !== '--v4-enforce' && a !== '--optical-lens-enforce' && a !== '--flowers-enforce');
// The squash subject on main is the title plus " (#n)": with no number yet, room is kept for four digits (K16).
const squash = title.length + (/^\d+$/.test(number || '') ? number.length + 4 : 8);

// The checks that are project facts - the review dimensions that apply to it, the wording its dependency audit must
// keep, the extra lines the review must name - come from .kit/pr-body.json (rule:post-merge-check; adapter A16):
//   { "dimensions": ["Code security", ...], "auditLine": "0 high", "verifiedClean": ["..."] }
// Without it, code security is the one dimension required; the secrets line is required always.
// No program the repo's git config names runs here (the K61 sweep), and git starts from node's own folder (build 23).
const top = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
const root = top.status === 0 ? top.stdout.trim() : process.cwd();
// The build 17 sweep: judging a PR (PR_BASE set, in CI), the file is read from the base, so a PR cannot set the rows
// its own body is held to.
const base = process.env.PR_BASE;
let project = {};
try {
	const raw = base
		? safeSpawn.gitRead(root, ['show', `${base}:.kit/pr-body.json`], { encoding: 'utf8' })
		: { status: 0, stdout: readFileSync(path.join(root, '.kit', 'pr-body.json'), 'utf8') };
	if (raw.status === 0) project = JSON.parse(raw.stdout) || {};
} catch { /* the defaults */ }
const DIMENSIONS = Array.isArray(project.dimensions) && project.dimensions.length ? project.dimensions : ['Code security'];
const AUDIT_LINE = typeof project.auditLine === 'string' && project.auditLine ? project.auditLine : null;
const CLEAN = ['secrets or account information in the diff', ...(Array.isArray(project.verifiedClean) ? project.verifiedClean : [])];
// Read as the page shows it: an entity (&#65;I) is the character it stands for.
// A CRLF body reads as the LF body GitHub shows; trailing ASCII spaces and blank lines are trimmed in O(n) without touching tabs, NBSP or BOM.
const trimTail = (s) => { let e = s.length; while (e > 0 && (s[e - 1] === ' ' || s[e - 1] === '\n')) e--; return s.slice(0, e); };
const written = trimTail(readFileSync(file, 'utf8').replace(/\r\n?/g, '\n'));
const body = entities(written);
const lines = body.split('\n');
const BOUNDARY_START = '**Start Agent Review**';
const rows = [];
const row = (name, ok, detail) => rows.push({ name, ok, detail });
row('no lean v4 marker in a Standard body', !written.includes('<!-- pr-body:lean-v4 -->'), written.includes('<!-- pr-body:lean-v4 -->') ? 'the marker belongs on a Lean body' : 'none');
const v4Row = (name, ok, detail) => rows.push({ name, ok: ok || !v4EnforceFlag, shadow: !ok && !v4EnforceFlag, detail });
const flowersRow = (name, ok, detail) => rows.push({ name, ok: ok || !flowersEnforceFlag, shadow: !ok && !flowersEnforceFlag, detail });

// The body as the page shows it: a fenced block (0-3 spaces, backticks or tildes), an indented code block after a blank
// line and a [ref]: definition are blanked, line for line, so a line number still points at the body. This runs before
// any <!-- --> comment is stripped, so a comment marker inside a fence cannot hide the text after it. An indented line
// that follows text is a paragraph's own line and stays. A fence that never closes swallows the rest of the page, so it
// fails the audit (K470). Known CommonMark gap, accepted: a 4-space line inside a list item after a blank line is read as code, though GitHub shows it as prose.
// One raw line with its HTML comments cut out; a marker inside a code span is text, and a span runs over the soft
// breaks of its paragraph. Only a line-start `<!--` (an HTML
// block), or an inline one that closes later in the same paragraph, holds comment state over the lines after it; an
// inline one that never closes is text.
function cutComments(l, st, restOf) {
	let text = '';
	let i = 0;
	while (i < l.length) {
		if (st.comment) {
			const end = l.indexOf('-->', i);
			if (end < 0) return text;
			i = end + 3;
			st.comment = false;
			continue;
		}
		if (st.span) {
			const end = l.indexOf(st.span, i);
			if (end < 0) return text + l.slice(i);
			text += l.slice(i, end + st.span.length);
			i = end + st.span.length;
			st.span = '';
			continue;
		}
		const ticks = /^`+/.exec(l.slice(i));
		if (ticks) {
			const close = l.indexOf(ticks[0], i + ticks[0].length);
			if (close < 0 && restOf().some((r) => r.includes(ticks[0]))) {
				st.span = ticks[0];
				return text + l.slice(i);
			}
			const stop = close < 0 ? i + ticks[0].length : close + ticks[0].length;
			text += l.slice(i, stop);
			i = stop;
		} else if (l.startsWith('<!--', i)) {
			if (l.indexOf('-->', i + 4) >= 0 || /^ {0,3}$/.test(l.slice(0, i)) || restOf().some((r) => r.includes('-->'))) st.comment = true;
			else text += '<!--';
			i += 4;
		} else {
			text += l[i++];
		}
	}
	return text;
}
// The raw lines that follow in the same paragraph: up to a blank line or a fence opener.
function paragraphRest(all, i) {
	const rest = [];
	for (let j = i + 1; j < all.length && all[j].trim() !== '' && !/^ {0,3}(`{3,}|~{3,})/.test(all[j]); j++) rest.push(all[j]);
	return rest;
}
// A reference definition is a whole line: a destination (in <> or bare; a bare one does not start with < and its
// parentheses balance) and an optional title.
function isDefinition(l) {
	const m = /^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*(<[^<>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/.exec(l);
	if (!m) return false;
	if (m[1][0] === '<') return true;
	let depth = 0;
	for (const c of m[1]) {
		if (c === '(') depth++;
		else if (c === ')' && --depth < 0) return false;
	}
	return depth === 0;
}
function shownLines(all) {
	let fence = null;
	let code = false;
	let prevBlank = true;
	let prevDef = false;
	const st = { comment: false, span: '' };
	const page = [];
	const out = all.map((l, i) => {
		const blank = l.trim() === '';
		let keep = l;
		let isDef = false;
		// A line that starts inside an HTML comment is comment text: a fence marker there opens or closes nothing.
		if (st.comment) {
			code = false;
		} else if (fence) {
			if (new RegExp(`^ {0,3}${fence.ch}{${fence.len},}[ \\t]*$`).test(l)) fence = null;
			keep = '';
		} else {
			const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
			if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
				fence = { ch: open[1][0], len: open[1].length, line: i + 1 };
				code = false;
				keep = '';
			} else if (!blank && /^(    |\t)/.test(l) && (prevBlank || code)) {
				code = true;
				keep = '';
			} else if (!blank) {
				code = false;
				// A definition cannot interrupt a paragraph, and [^n]: is a footnote GitHub shows. Only a whole line (a
				// destination and an optional title) is a definition; words after the destination make a paragraph.
				if (isDefinition(l) && (prevBlank || prevDef)) { keep = ''; isDef = true; }
			}
		}
		prevBlank = blank;
		prevDef = isDef;
		if (keep === '') page.push('');
		else {
			page.push(cutComments(l, st, () => paragraphRest(all, i)));
		}
		return keep;
	});
	return { out, page, unclosed: fence ? fence.line : 0 };
}
// Fences, indents and definitions are read on the raw text, as GitHub reads them; an entity such as &#96; is no fence
// mark. Each line that stays is then decoded, as the page shows it.
const shownBody = shownLines(written.split('\n'));
const proseLines = shownBody.out.map((l) => entities(l));
// The text with comments cut on the raw line, then decoded: a decoded &lt;!-- is a word, never a comment opener.
const pageLines = shownBody.page.map((l) => entities(l));
// PR Body v4 (dual audience, from 2.1.0): detected on shown lines with comments, code fences, definitions and inline code
// spans stripped, so quoting a marker in code or a comment never flips a Standard or Lean body into dual mode.
const DUAL_MARK = /\*\*\s*(end human review|start agent review)\s*\*\*|<summary>\s*catch-up record\b/i;
const DUAL = pageLines.some((l) => DUAL_MARK.test(l.replace(/(`+)[^`]*?\1/g, ' ')));
let repoVersion = '';
let versionFault = null;
try {
	repoVersion = readPlainFile(path.join(root, 'VERSION'), 64).trim();
	if (!/^\d+\.\d+\.\d+$/.test(repoVersion)) {
		repoVersion = '';
		versionFault = 'hookFault: VERSION is not a plain x.y.z version';
	}
} catch (e) {
	if (e && e.code !== 'ENOENT') versionFault = `hookFault: cannot read VERSION (${e.code || e.message})`;
}
const auditBase = resolveAuditBase(process.cwd(), process.env);
const inCi = isCiEnv(process.env);
const explicitPrBase = typeof process.env.PR_BASE === 'string' && process.env.PR_BASE.trim() !== '';
let rootCfgFormat = undefined;
let rootCfgFault = null;
const readDiskKitConfig = () => {
	try {
		const rawCfg = readPlainFile(path.join(root, 'kit.config.json'), 65536);
		const parsedCfg = JSON.parse(rawCfg);
		if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) rootCfgFault = 'hookFault: kit.config.json is not an object';
		else rootCfgFormat = parsedCfg.cardFormat;
	} catch (e) {
		if (e && e.code !== 'ENOENT') rootCfgFault = `hookFault: unreadable or corrupt kit.config.json (${e.code || e.message})`;
	}
};
if (!auditBase.inGit) {
	// Outside git (non-git temp folders): read working tree so non-git suites stay green; hotfix exemption still fails closed.
	readDiskKitConfig();
} else if (auditBase.ok) {
	// Inside git with a resolved base: read kit.config.json from the base commit via --no-replace-objects (F1).
	const lsTree = safeSpawn.gitRead(root, ['--no-replace-objects', 'ls-tree', '-z', auditBase.base, '--', 'kit.config.json'], { encoding: 'utf8' });
	if (lsTree.status !== 0) {
		rootCfgFault = `hookFault: cannot inspect kit.config.json at ${auditBase.base}`;
	} else {
		const entry = lsTree.stdout.split('\0').find(Boolean);
		if (entry) {
			if (!/^100(?:644|755) blob [0-9a-f]{40,64}\tkit\.config\.json$/.test(entry)) {
				rootCfgFault = `hookFault: kit.config.json at ${auditBase.base} is not a plain file`;
			} else {
				const rawBaseCfg = safeSpawn.gitRead(root, ['--no-replace-objects', 'show', '--end-of-options', `${auditBase.base}:kit.config.json`], { encoding: 'utf8' });
				if (rawBaseCfg.status !== 0) {
					rootCfgFault = `hookFault: cannot read kit.config.json from ${auditBase.base}`;
				} else if (Buffer.byteLength(rawBaseCfg.stdout, 'utf8') > 65536) {
					rootCfgFault = `hookFault: kit.config.json at ${auditBase.base} is over the size cap`;
				} else {
					try {
						const parsedCfg = JSON.parse(rawBaseCfg.stdout);
						if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) rootCfgFault = `hookFault: kit.config.json at ${auditBase.base} is not an object`;
						else rootCfgFormat = parsedCfg.cardFormat;
					} catch (e) {
						rootCfgFault = `hookFault: unreadable or corrupt kit.config.json at ${auditBase.base} (${e.message})`;
					}
				}
			}
		}
	}
} else if (inCi || explicitPrBase) {
	// Inside git under CI or explicit invalid PR_BASE: fail closed via FAIL row without throwing or exiting early.
	rootCfgFault = `hookFault: cannot resolve base for kit.config.json (${auditBase.reason})`;
} else {
	readDiskKitConfig();
}
const v4Latch = v4RollbackState(root);
if (versionFault) row('VERSION file is readable', false, versionFault);
if (rootCfgFault) row('kit.config.json is valid JSON', false, rootCfgFault);
const moves = claimedMoves(body);
const hotfixDiff = DUAL ? hotfixVisualsExemptCheck(process.cwd(), process.env) : { ok: false, exempt: false, base: null, reason: 'not a dual body' };
const hotfixVisualsExempt = Boolean(DUAL && hotfixDiff.ok && hotfixDiff.exempt && moves.length === 0);
const hotfixDenyReason = hotfixVisualsExempt
	? ''
	: !hotfixDiff.ok
		? hotfixDiff.reason
		: moves.length > 0
			? `claimed measured move (${moves[0]}) requires Visuals`
			: 'not eligible for hotfix exemption';
const h1VerEarly = /^## [^\n]+ \(v(\d+\.\d+\.\d+)\)$/.exec(written.split('\n')[0] || '');
const gateVer234 = semverAtLeast(repoVersion, [2, 3, 4]) || semverAtLeast(h1VerEarly && h1VerEarly[1], [2, 3, 4]);
const effectiveVer = (semverAtLeast(repoVersion, [2, 3, 4]) ? repoVersion : (h1VerEarly && h1VerEarly[1])) || repoVersion;
const isLeanBody = written.includes('<!-- pr-body:lean-v4 -->');
if (!isLeanBody && gateVer234 && rootCfgFormat !== 'value' && !DUAL) {
	row('PR Body v4 dual card required for >= 2.3.4', false, `body uses legacy Value Card for v${effectiveVer} (set kit.config.json cardFormat "value" to opt out)`);
}
let record = null;
if (/^[\w.+-]+$/.test(repoVersion)) {
	try { record = JSON.parse(readFileSync(path.join(root, 'docs', 'builds', `${repoVersion}.json`), 'utf8')); } catch { /* no record */ }
}
row('no unclosed code fence', !shownBody.unclosed, shownBody.unclosed ? `the fence opened at line ${shownBody.unclosed} never closes` : 'none');
// 1.25.0 renamed the key; an old file would otherwise drop its rows to the default without a word.
if (project.gates !== undefined) row('.kit/pr-body.json: "gates" is now "dimensions"', false, 'rename the key');
const attribution = attributionFaults(written);
row('no attribution block', attribution.length === 0, attribution.join(', ') || 'none');
const norm = (s) => s.replace(/\s+/g, ' ');
const isTable = (l) => l.startsWith('|');
const isFoldTag = (l) => /^<\/?(details|summary)>/.test(l.trim());

// The text a reader sees before opening any fold: each <details> block shrinks to its <summary> line.
function visibleText(s) {
	let out = s;
	while (out.includes('<details>')) {
		const a = out.indexOf('<details>');
		const b = out.indexOf('</details>', a);
		if (b < 0) break;
		const summary = out.slice(a, b).match(/<summary>.*<\/summary>/)?.[0] ?? '';
		out = out.slice(0, a) + summary + out.slice(b + '</details>'.length);
	}
	return out;
}
const section = (name) => {
	const start = shape.indexOf(`### ${name}`);
	if (start < 0) return '';
	const next = shape.indexOf('\n### ', start + 4);
	return shape.slice(start, next < 0 ? shape.length : next);
};
const wordCount = (s) => s.split(/\s+/).filter(Boolean).length;

// The title is the squash commit's subject on main (T13, the owner: "type: subject"); the H1 leads with the area.
const subject = title.replace(/^[a-z]+(\([a-z0-9-]+\))?: /, '');
row('title is type: subject, at most 72 with the squash suffix', /^(feat|fix|refactor|test|docs|chore|security|perf)(\([a-z0-9-]+\))?: [a-z0-9`]/.test(title) && /^[\x20-\x7e]+$/.test(title) && squash <= 72, `${title} (${squash} with the suffix)`);
if (DUAL) {
	// EVT-0335: a dual body leads with the build's own title (2-4 ASCII words, <=32 chars, no build number) and version.
	const h1 = /^## ([^\n]+) \(v(\d+\.\d+\.\d+)\)$/.exec(lines[0]);
	const h1Title = h1 ? h1[1] : '';
	const h1Ver = h1 ? h1[2] : '';
	const h1Words = h1Title.split(' ').filter(Boolean);
	const h1Slug = h1Title.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
	const titleShapeOk = Boolean(h1) && h1Title === h1Title.trim() && !/\s{2,}/.test(h1Title) && /^[\x20-\x7e]{1,32}$/.test(h1Title)
		&& h1Words.length >= 2 && h1Words.length <= 4 && !/(^|[\s-])(?:B\d+|Build[\s-]*\d+)\b/i.test(h1Title)
		&& /^[a-z][a-z0-9-]{1,31}$/.test(h1Slug);
	const verMatch = !/^\d+\.\d+\.\d+$/.test(repoVersion) || h1Ver === repoVersion;
	const recTitle = record && typeof record.buildTitle === 'string' && record.buildTitle.trim() ? record.buildTitle.trim() : '';
	const titleMatch = hotfixVisualsExempt || !recTitle || h1Title === recTitle;
	row('H1 is <Title> (v<version>)', titleShapeOk && verMatch && titleMatch,
		!titleMatch && hotfixDenyReason ? `${lines[0]} (prior record title "${recTitle}"; hotfix exempt denied: ${hotfixDenyReason})` : lines[0]);
} else {
	row('H1 is <Area>: <line>, no type prefix', /^## [A-Z][A-Za-z ]+: [a-z]/.test(lines[0]) && !/^## (feat|fix|chore|security|docs)/.test(lines[0]), lines[0]);
	row('H1 line carries the title subject', lines[0].endsWith(subject), `subject: ${subject}`);
	// A heading whose area repeats the subject's first word reads twice ("Grants: grant ..."): the area names the part, the subject what changed.
	const stem = (w) => String(w || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/(es|s)$/, '');
	const area = (/^## ([^:]+):/.exec(lines[0]) || [])[1] || '';
	row('H1 area does not repeat the subject', !area || stem(area.split(/\s+/).pop()) !== stem(subject.split(/\s+/)[0]), `${area} / ${subject.split(/\s+/)[0] || ''}`);
}

// The Visuals chart image line is a link, not prose (K125); any other line, an image or not, keeps the limit.
const long = lines.map((l, i) => [i + 1, l]).filter(([, l]) => !isTable(l) && !CHART_LINE.test(l.trim()) && !SHOT_LINE.test(l.trim()) && !SCREEN_LINE.test(l.trim()) && l.length > 110).map(([n, l]) => [n, l.length]);
row('every prose line <= 110 (tables exempt)', long.length === 0, long.length ? `over: ${JSON.stringify(long)}` : 'none over');

const isNonAscii = (c) => { const n = c.charCodeAt(0); return n > 0x7e || (n < 0x20 && c !== '\n'); };
const nonAscii = [...written].filter(isNonAscii).length + [...body].filter(isNonAscii).length;
const badEntities = [...written.matchAll(/&([a-z]+);|&(nbsp)(?![a-z0-9])/gi)]
	.map((m) => m[0])
	.filter((e) => !/^&(lt|gt|amp|quot);$/i.test(e));
row('0 non-ASCII characters', nonAscii === 0 && badEntities.length === 0,
	badEntities.length ? `found ${nonAscii} non-ASCII, disallowed entities: ${badEntities.slice(0, 5).join(', ')}` : `found ${nonAscii}`);

const banned = [/\bAI\b/, /\bagents?\b/i, /\bsubagents?\b/i, /\bclaude\b/i, /\banthropic\b/i, /\bswarm\b/i, /\bopus\b/i, /\bsonnet\b/i, /\bbuilders?\b/i, /\bcheckers?\b/i, /\bLLM\b/];
// K115 (1.42.0): a code span that quotes a path or a command (it holds a slash, a dot or a flag) is code, so its words
// pass; a span of bare words (`Claude Opus`) is still those words on the page (the 1.42.0 Visuals sweep).
// K125 (1.42.0): a file named in prose (AGENTS.md, .claude/x.mjs) is a name, not a word. Only a name with a file
// extension, or a path under a dot folder, is: "Claude/Opus" is two words (the Visuals sweep).
const codeSpan = (s) => /[/.]|(^|\s)-/.test(s.slice(1, -1));
const prose = (l) => l.replace(/`[^`]*`/g, (s) => (codeSpan(s) ? '``' : s))
	.replace(/(?:[\w~.-]*\/)*[\w-]+\.(md|mjs|cjs|js|json|ya?ml|txt|sh|ps1|py|ts|png|svg)\b|(?<![\w.])\.[a-z][\w-]*\/[\w./-]*/gi, ' ');
// The one exempt line: the exact boundary **Start Agent Review**, alone on its line. Any other spelling keeps the rule.
const bannedHits = banned.flatMap((re) => proseLines.flatMap((l, i) => (!(DUAL && l === BOUNDARY_START) && re.test(prose(l)) ? [`${re} @${i + 1}`] : [])));
row('no mechanism or AI words', bannedHits.length === 0, bannedHits.join(', ') || 'none');

const vault = /docs\/sweeps|docs\/superpowers|docs\/decisions|_Master|_Working|_Active|_Session|_Loop|\.claude\//;
const vaultHits = lines.flatMap((l, i) => (vault.test(l) ? [i + 1] : []));
row('no vault paths', vaultHits.length === 0, vaultHits.length ? `lines ${vaultHits}` : 'none');

// 1.58.0 (BASE_COMPAT): a Value Card body tucks Design decisions, Verification and Review into folds whose summary
// is the section's name; the body is read as the same four sections, so the unfolded Standard body and the folded one
// both pass, and every check below (fix span, Secrets line, review receipt, tier, dimensions) reads the same text.
const FOLDED = /(^|\n)<details>\n<summary>(Design decisions|Verification|Review)<\/summary>\n\n([\s\S]*?)\n<\/details>(?=\n|$)/g;
// A dual body's four sections are the ones inside its Catch-up record fold, immediately after **Start Agent Review**,
// balanced to the closing </details> at the end of the body with nothing trailing.
function extractCatchUp(text) {
	const mark = `\n${BOUNDARY_START}\n`;
	const at = text.indexOf(mark);
	if (at < 0) return null;
	const rest = text.slice(at + mark.length);
	const open = /^\n?<details>\n<summary>Catch-up record<\/summary>\n\n([\s\S]*)$/.exec(rest);
	if (!open) return null;
	const tail = trimTail(open[1]);
	const tailLines = tail.split('\n');
	if (!tailLines.length || tailLines[tailLines.length - 1] !== '</details>') return null;
	let depth = 1;
	for (let i = 0; i < tailLines.length; i++) {
		const t = tailLines[i].trim();
		if (/^<details(?:\s|>|$)/i.test(t)) depth++;
		if (/^<\/details>$/i.test(t)) depth--;
		if (depth <= 0 && i < tailLines.length - 1) return null;
	}
	return depth === 0 ? tailLines.slice(0, -1).join('\n') : null;
}
const CATCH_UP = DUAL ? extractCatchUp(body) : null;
const humanEnd = body.indexOf('\n**End Human Review**');
const human = DUAL ? body.slice(0, humanEnd < 0 ? body.length : humanEnd) : '';
const shape = (DUAL ? (CATCH_UP ?? '') : body).replace(FOLDED, (m, lead, name, inner) => `${lead}### ${name}\n\n${inner}`);
const shapeLines = shape.split('\n');
const sections = shapeLines.filter((l) => l.startsWith('### ')).map((l) => l.slice(4));
const wanted = ['Summary', 'Design decisions', 'Verification', 'Review'];
// K125: Visuals is the one optional fifth section, after Review, and its numbers are checked by the script that writes
// it (rule:post-merge-check). 1.58.0: a Value Card body shows its lead Visuals right under Summary instead.
if (DUAL) row('the four ### sections, in order, in the Catch-up record', JSON.stringify(sections) === JSON.stringify(wanted), sections.join(' / ') || 'no Catch-up record fold closing the body');
else row('the four ### sections, in order', [wanted, [...wanted, 'Visuals'], ['Summary', 'Visuals', ...wanted.slice(1)]].some((w) => JSON.stringify(sections) === JSON.stringify(w)), sections.join(' / '));
// The chart image must come from this repo: origin's owner and name.
const origin = safeSpawn.gitRead(root, ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
// A repo is judged only when origin was read: null (origin is not on GitHub) refuses every image, while an unreadable
// origin (no remote at all) leaves the repo unset, as before.
const originRepo = origin.status === 0 ? repoOf(origin.stdout) : undefined;
const visualsSections = locateAll(body.replace(/\r\n/g, '\n'));
if (DUAL) {
	if (v4Latch.fault) row('v4 rollback latch is valid', false, v4Latch.fault);
	// A dual Visuals section is pictures with a What to look at line each, and the card's metric lines. It runs through the
	// same section check as any other (leaks, HTML images, links, repo, record), in its pictures shape: every image pinned
	// to a full commit under docs/visuals/, one "What to look at:" line per picture, and no table or chart block.
	const v4VisShadows = [];
	const h1VerMatch = /^## [^\n]+ \(v(\d+\.\d+\.\d+)\)$/.exec(lines[0]);
	const bodyVer = (h1VerMatch && h1VerMatch[1]) || repoVersion;
	const cfgFormat = rootCfgFormat;
	const v4Active = semverAtLeast(bodyVer, [2, 3, 0]) && cfgFormat !== 'value' && !v4Latch.rolled;
	// #168 L1.5/L1.6 (from 2.4.1) enforces rollbackLatchPath: null: evt-0422's local rollback latch only rolls back
	// #160 (v4Active L1.1..L1.4), never L1.5 bespoke visuals or L1.6 Flowers First.
	const bespokeActive = semverAtLeast(bodyVer, BESPOKE_FROM) && cfgFormat !== 'value';
	if (hotfixVisualsExempt && visualsSections.length === 0) {
		row('Visuals: pinned pictures, each with What to look at', true, `hotfix exempt (${hotfixDiff.reason})`);
	} else {
		const faults = checkSection(body.replace(/\r\n/g, '\n'), '###', {
			require: !hotfixVisualsExempt,
			repo: originRepo,
			record: hotfixVisualsExempt ? null : record,
			pictures: true,
			look: true,
			version: !hotfixVisualsExempt && (v4Active || bespokeActive) ? bodyVer : undefined,
			root: !hotfixVisualsExempt && (v4Active || bespokeActive) ? root : null,
			base: !hotfixVisualsExempt && v4Active ? (auditBase.ok ? auditBase.base : base) : null,
			v4Mode: v4Active ? (v4EnforceFlag ? 'enforce' : 'shadow') : 'shadow',
			onShadow: !hotfixVisualsExempt && v4Active ? (hits) => v4VisShadows.push(...hits) : undefined,
		});
		if (visualsSections.some((s) => s.fold) && !faults.some((f) => /never folded/.test(f))) {
			faults.push('Visuals: a dual body shows its Visuals open, never folded');
		}
		if (faults.length && !hotfixVisualsExempt && hotfixDenyReason) {
			faults.push(`hotfix exempt denied: ${hotfixDenyReason}`);
		}
		row('Visuals: pinned pictures, each with What to look at', faults.length === 0, faults.join('; ') || `${visualsSections.length} section`);
		if (!hotfixVisualsExempt && v4Active && v4VisShadows.length) v4Row('Visuals (v4 L1.1): fresh release visuals', false, v4VisShadows.join('; '));
		if (bespokeActive && visualsSections[0]) {
			const stems = (s) => new Set((String(s || '').toLowerCase().match(/[a-z]{4,}/g) || []).map((w) => w.slice(0, 5)));
			const h1Name = (/^## ([^\n]+) \(v\d+\.\d+\.\d+\)$/.exec(lines[0]) || [])[1] || '';
			const titleStems = stems(h1Name);
			const titleHit = h1Name.toLowerCase().match(PLUMBING_RE);
			const exemptHeadline = (label) => {
				if (record && (record.plumbingIsHeadline === true || (record.card && record.card.plumbingIsHeadline === true))) return true;
				if ([...stems(label)].some((w) => titleStems.has(w))) return true;
				const labelHit = String(label || '').toLowerCase().match(PLUMBING_RE);
				return Boolean(titleHit && labelHit && titleHit[0].slice(0, 3) === labelHit[0].slice(0, 3));
			};
			const isPlumbing = (label) => PLUMBING_RE.test(label) && !exemptHeadline(label);
			const visLines = visualsSections[0].body.split('\n');
			const supportIdx = visLines.findIndex((l) => /^\*\*Supporting metrics:\*\*\s*$/i.test(l.trim()));
			const headlineLines = supportIdx < 0 ? visLines : visLines.slice(0, supportIdx);
			const headlineMetrics = [];
			for (const ln of headlineLines) {
				const m = /^\s*-\s+\*\*([^*\n]+?)\*\*/.exec(ln);
				if (m) headlineMetrics.push(m[1].replace(/:$/, '').trim());
			}
			const l16Faults = [];
			if (headlineMetrics.length > 0) {
				if (headlineMetrics.every(isPlumbing)) {
					l16Faults.push('L1.6 Flowers First: headline metrics hold only plumbing counters; lead with a user-facing outcome and move supporting counters under **Supporting metrics:**');
				} else {
					if (isPlumbing(headlineMetrics[0])) {
						l16Faults.push(`L1.6 Flowers First: slot 0 metric ("${headlineMetrics[0]}") is plumbing; lead with a user-facing outcome and move plumbing under **Supporting metrics:**`);
					}
					for (const name of headlineMetrics.slice(1)) {
						if (isPlumbing(name)) {
							l16Faults.push(`L1.6 Dirt & Grass Below: metric "${name}" is plumbing; move it under **Supporting metrics:**`);
						}
					}
				}
			}
			flowersRow('Visuals (L1.6): Flowers First headline metrics', l16Faults.length === 0, l16Faults.join('; ') || 'ok');
			emitAuditShadow(FLOWERS_SOAK.id, 'SHADOW_INTAKE_168_BESPOKE', { ok: l16Faults.length === 0, faults: l16Faults.length });
		}
	}
} else {
	const visualsFaults = checkSection(body.replace(/\r\n/g, '\n'), '###', { repo: originRepo, record });
	row('Visuals: numbers, chart and why lines check out', visualsFaults.length === 0, visualsFaults.join('; ') || (visualsSections.length ? 'checked' : 'no section'));
}
// R1-F2: a Visuals section ends at a fold (Design decisions, Verification or Review) only in the Value Card order, and
// the text outside it is read whole for private data and images, so nothing hides in a fold the section check never reaches.
const flatBody = body.replace(/\r\n/g, '\n');
const endsAtFold = Boolean(visualsSections[0] && !visualsSections[0].fold
	&& /^\n<details>\n<summary>(?:Design decisions|Verification|Review)<\/summary>\n\n/.test(flatBody.slice(visualsSections[0].end)));
row('a Visuals section ends at a fold only in the Value Card order', !endsAtFold || JSON.stringify(sections) === JSON.stringify(['Summary', 'Visuals', ...wanted.slice(1)]), endsAtFold ? sections.join(' / ') : 'no fold ends it');
const outside = [...visualsSections].reverse().reduce((t, s) => t.slice(0, s.start) + t.slice(s.end), flatBody);
const hiding = [];
if (PRIVATE.test(outside)) hiding.push('a home folder, an email or a token');
if (shownLines(outside.split('\n')).page.map((l) => entities(l)).some((l) => /<img\b|!\[[^\]\n]*\](?:\(|\[)/i.test(l))) hiding.push('an image outside the Visuals section');
row('no private data or image outside the Visuals section', hiding.length === 0, hiding.join('; ') || 'none');
// K149: a measured move claimed in the body needs the section (PR 55 claimed 13 MB with none).
row('a claimed measured move carries Visuals', !moves.length || visualsSections.length > 0, moves.length ? `${moves.length} claimed: ${moves[0]}` : 'none claimed');

if (DUAL) {
	// The brief: two plain sentences under the H1, with no label ("Why it matters:" sells; the sentences say it).
	const brief = body.slice(body.indexOf('\n') + 1, body.indexOf('\n### ')).trim();
	const ends = (brief.match(/[.!?](\s|$)/g) || []).length;
	row('brief of two plain sentences before the first section', brief.length > 0 && !/^[#<!|-]/.test(brief) && brief.split('\n').length <= 3 && ends === 2, `${brief.split('\n').length} line(s), ${ends} sentence(s)`);
} else {
	const framing = body.slice(body.indexOf('\n') + 1, body.indexOf('### Summary')).trim();
	row('framing of 1-3 lines before Summary', framing.length > 0 && !framing.startsWith('#') && framing.split('\n').length <= 3, `${framing.split('\n').length} lines`);
}

// K139 (PR 53): a header with no rows passed; the table needs at least one row under its separator.
// CRLF line ends and a space after a row's last bar are a table still (the build 18 sweep).
const summaryRows = (/\n\| *Where *\| *Before *\| *After *\| *\n\|[-| :]+\|[ \t]*\n((?:\|.*\|[ \t]*\n?)+)/.exec(section('Summary').replace(/\r\n?/g, '\n') + '\n') || [])[1];
row('Summary is a before / after table', Boolean(summaryRows && summaryRows.trim()), summaryRows ? `${summaryRows.trim().split('\n').length} row(s)` : 'header | Where | Before | After | and at least one row');

const verification = section('Verification');
const verificationBullets = visibleText(verification).split('\n').filter((l) => l.startsWith('- ')).length;
row('Verification: at most 4 bullets on screen', verificationBullets > 0 && verificationBullets <= 4, `${verificationBullets} bullets`);
if (AUDIT_LINE) row('Verification: the audit line keeps its ignores', verification.includes(AUDIT_LINE), `dependency audit: ${AUDIT_LINE}`);

const review = section('Review');
const order = ['review of `', '| Dimension | Result |', '**High and critical findings:**', '**Deferred:**', '**Accepted risks:**', 'Version alignment: YES.'];
const at = order.map((s) => review.indexOf(s));
row('Review parts in order', at.every((n, i) => n > 0 && (i === 0 || n > at[i - 1])), JSON.stringify(at));
// The template's line is "<Tier> review of `<commit>`" (rule:pre-pr-deep-sweep): a named tier is one the owner can correct.
// Only a parenthesis of modifiers may sit between the tier and "review of" (the build 13 sweep: "Feature flags stay off;
// a light review of" passed with no tier named).
const tierLine = /^(Feature|Fix|Triage|First push|Launch gate)(?: \([^)\n]*\))? review of `/m.exec(review);
row('Review names the sweep tier', Boolean(tierLine), tierLine ? tierLine[1] : 'start the review line with the tier: Feature, Fix, Triage, First push or Launch gate');
const dimRows = review.split('\n').filter((l) => l.startsWith('| ') && !/^\| *(Dimension|-+) *\|/.test(l)).map((l) => l.toLowerCase());
const missingDims = DIMENSIONS.filter((d) => !dimRows.some((l) => l.startsWith(`| ${d.toLowerCase()}`)));
row('Review has a row for each project dimension', missingDims.length === 0, missingDims.length ? `missing ${missingDims.join(', ')}` : `all ${DIMENSIONS.length}`);
// Build 20 (PR 58 lost its Supply chain and Legal rows and passed): a Feature, First push or Launch gate review covers
// all six dimensions (rule:pre-pr-deep-sweep); alignment is the Version alignment line, checked above. A Fix or Triage
// names what it touched.
// The build 20 sweep: a project that names its own dimensions (.kit/pr-body.json) is held to those, checked above, and
// a row counts only with a result in its second cell.
const SIX = [['privacy'], ['supply chain'], ['legal'], ['code security'], ['gaps', 'test value']];
const filled = (l) => { const cell = (l.split('|')[2] || '').trim(); return cell !== '' && !/^[-\u2013]+$/.test(cell); };
if (tierLine && /^(Feature|First push|Launch gate)$/.test(tierLine[1]) && !(Array.isArray(project.dimensions) && project.dimensions.length)) {
	const lack = SIX.filter((alts) => !dimRows.some((l) => filled(l) && alts.some((a) => l.startsWith(`| ${a}`)))).map((alts) => alts.join(' or '));
	row(`Review covers the six dimensions a ${tierLine[1]} review must`, lack.length === 0, lack.length ? `missing ${lack.join(', ')}` : 'all six');
} else row('Review covers the dimensions its tier needs', true, tierLine && /^(Feature|First push|Launch gate)$/.test(tierLine[1]) ? 'the project\'s own dimensions, checked above' : 'a Fix or Triage names what it touched');
const missingClean = CLEAN.filter((p) => !norm(review).toLowerCase().includes(p.toLowerCase()));
row('Review names secrets and the project lines', missingClean.length === 0, missingClean.length ? `missing: ${missingClean.join(' | ')}` : `all ${CLEAN.length}`);

const opens = (body.match(/<details>/g) ?? []).length;
const closes = (body.match(/<\/details>/g) ?? []).length;
const summaries = (body.match(/<summary>.+<\/summary>/g) ?? []).length;
// GitHub renders markdown inside a fold only after a blank line below its summary.
const blankAfter = lines.every((l, i) => !/<\/summary>$/.test(l.trim()) || lines[i + 1] === '');
row('every fold closes, has a summary and a blank line', opens === closes && opens === summaries && blankAfter, `${opens} open, ${closes} close, ${summaries} summaries`);

// Inline code (`node --flag`) and fenced code blocks are code, not a prose dash.
const inFence = lines.map(((open) => (l) => { if (/^\s*```/.test(l)) { open = !open; return true; } return open; })(false));
const dashed = lines.flatMap((l, i) => {
	// The dual boundary's rule line (exactly ---) is a page break, not a dash in prose.
	if (isFoldTag(l) || inFence[i] || (DUAL && l === '---')) return [];
	const prose = l.replace(/`[^`]*`/g, '');
	if (isTable(l)) return /^\|[\s|:-]+\|$/.test(l.trim()) ? [] : / - /.test(prose) ? [i + 1] : [];
	return / - |--/.test(prose.replace(/^\s*- /, '')) ? [i + 1] : [];
});
row('no spaced dashes in prose', dashed.length === 0, dashed.length ? `lines ${dashed}` : 'none');

// A bullet with its wrapped continuation lines is one block; a long block is the start of a wall.
const blocks = [];
for (const l of lines) {
	if (/^ *- /.test(l)) blocks.push(l.trim());
	else if (/^  +[^ -]/.test(l) && blocks.length) blocks[blocks.length - 1] += ' ' + l.trim();
}
const BULLET_MAX = 240;
const longBullets = blocks.filter((b) => b.length > BULLET_MAX).map((b) => b.length);
row(`every bullet <= ${BULLET_MAX} chars`, longBullets.length === 0, longBullets.length ? `over: ${longBullets}` : `max ${Math.max(...blocks.map((b) => b.length))}`);

// Ceilings from measurement: the total came from three large bodies the owner accepted (about 1,450-1,500 words);
// the on-screen ceiling from the first body in this shape (about 800 words on screen). Re-set them after two
// large PRs in a new project have measured.
const TOTAL_MAX = 1550;
const VISIBLE_MAX = 850;
// The Visuals section has its own caps (6 rows, 3 bars, a why line per row), so it is left out of both ceilings.
// Only the one section the check reads comes off; its own prose cap holds it (the 1.42.0 Visuals sweep).
const one = visualsSections[0];
const flat = body.replace(/\r\n/g, '\n');
const counted = one ? flat.slice(0, one.start) + flat.slice(one.end) : flat;
const total = wordCount(counted);
const visible = wordCount(visibleText(counted));
row(`size: at most ${TOTAL_MAX} words in all`, total <= TOTAL_MAX, `${total} words`);
row(`size: at most ${VISIBLE_MAX} words on screen`, visible <= VISIBLE_MAX, `${visible} words`);
// Intake #50 stage 2: the prose a reader meets before opening a fold. Tables, headings, code and retest: receipts are
// not prose.
const h1VerForCap = (DUAL && (/^## [^\n]+ \(v(\d+\.\d+\.\d+)\)$/.exec(lines[0]) || [])[1]) || repoVersion;
const PROSE_MAX = DUAL
	? (!hotfixVisualsExempt && semverAtLeast(h1VerForCap, [2, 3, 0]) && !isPatchSemver(h1VerForCap) && record && Array.isArray(record.lockedItems)
		? Math.min(850, 600 + Math.max(0, record.lockedItems.length - 6) * 20)
		: 600)
	: 300;
const onScreen = wordCount(visibleText(counted.replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, ''))
	.split('\n').filter((l) => !/^\s*(?:\||#{1,6} |<\/?(?:details|summary)\b|retest: |\*\*(?:End Human|Start Agent) Review\*\*\s*$|---\s*$)/.test(l)).map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')).join('\n'));
row(`size: at most ${PROSE_MAX} words of prose above the folds`, onScreen <= PROSE_MAX, `${onScreen} words`);
// Intake #50 stage 2: filler that sells and says nothing. A code span is code, and passes.
const FILLER = /\b(delv(?:e|es|ed|ing)|seamless(?:ly)?|robust(?:ly|ness)?|leverag(?:e|es|ed|ing)|comprehensive(?:ly)?|cutting[- ]edge|game[- ]chang\w+|supercharg\w+|unleash\w*|effortless(?:ly)?|revolutionary|it(?:'s| is) worth noting)\b/i;
const filler = proseLines.flatMap((l, i) => { const m = FILLER.exec(l.replace(/`[^`]*`/g, ' ')); return m ? [`${m[1]} @${i + 1}`] : []; });
row('no filler words', filler.length === 0, filler.join(', ') || 'none');

// K367: a retest: commit changes a test with no hold at push, so the owner sees each one here before the merge yes. In CI
// (PR_BASE set) the retest: commits of base..HEAD are read from the checkout, replace objects off, and the body names each
// by its short sha, as scripts/test-integrity.mjs lists it ("retest: <short sha> <subject>").
// Only text the page shows counts: an HTML comment (closed or left open) names nothing. The same block is in
// pr-body-audit-lean.mjs; keep the two alike.
if (process.env.PR_BASE) {
	const top = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	const log = safeSpawn.gitRead(top.status === 0 ? top.stdout.trim() : process.cwd(), ['--no-replace-objects', 'log', '--format=%H %s', 'HEAD', '--not', process.env.PR_BASE], { encoding: 'utf8' });
	const retests = log.status === 0 ? log.stdout.split('\n').filter((l) => /^[0-9a-f]{40} retest(\([^)]*\))?!?:/.test(l)) : [];
	const shown = pageLines.join('\n');
	const unnamed = retests.map((l) => l.slice(0, 7)).filter((s) => !shown.includes(`retest: ${s}`));
	row('every retest: commit of the PR is named in the body', log.status === 0 && unnamed.length === 0,
		log.status !== 0 ? 'the PR commits cannot be read' : unnamed.length ? `not named: ${unnamed.map((s) => `retest: ${s} <subject>`).join(', ')}` : `${retests.length} retest commit(s)`);
}

// O1: a body that says no risk is accepted, or every finding above low is fixed, is held to the build's own deferred list
// (closeout.mjs defer writes {text, at} lines to docs/builds/<ver>.next.jsonl). A row is an open above-low finding when
// its text names high, medium or critical and no later row of the form "closed|fixed|resolved: <that text>" closes it.
// A file that exists but cannot be read fails closed; a missing one or one with nothing open adds no row. The same block
// is in pr-body-audit-lean.mjs; keep the two alike.
const pageText = pageLines.join('\n');
// Inline tags and emphasis marks are dropped and whitespace runs (soft breaks too) collapse first, so **none**, _none_,
// <b>none</b> and a claim wrapped over two lines read as the claim they are. Tags are stripped until none is left, so a
// tag split by another (<<b>b>) does not rebuild itself from the pieces.
let untagged = pageText;
for (let before = ''; before !== untagged;) { before = untagged; untagged = untagged.replace(/<\/?[a-z][^>]*>/gi, ''); }
if (/accepted risks:?\s*:?\s*(?:none|nothing)\b|every finding above low (?:is |are )?(?:fixed|resolved)/i.test(untagged.replace(/[*_~`]/g, '').replace(/\s+/g, ' '))) {
	let version = '';
	try { version = readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { /* no build record */ }
	const next = path.join(root, 'docs', 'builds', `${version}.next.jsonl`);
	if (/^[\w.+-]+$/.test(version) && existsSync(next)) {
		const name = `docs/builds/${version}.next.jsonl`;
		try {
			const texts = readFileSync(next, 'utf8').split('\n').filter((l) => l.trim()).map((l) => String(JSON.parse(l).text ?? ''));
			// A closing row is never an open finding itself, and it settles one only by its text: equal after the prefix, or one
			// holds the other and the shorter is at least 12 characters, so "fixed a" or "closed:" settle nothing.
			const CLOSER = /^(?:closed|fixed|resolved)\b[: -]*(.*)$/i;
			const closes = (c, t) => {
				const rest = (CLOSER.exec(c.trim()) || [, ''])[1].trim();
				const mine = t.trim();
				const [short, long] = rest.length <= mine.length ? [rest, mine] : [mine, rest];
				return rest === mine || (short.length >= 12 && long.includes(short));
			};
			const open = texts.filter((t, i) => !CLOSER.test(t.trim()) && /\b(high|medium|critical)\b/i.test(t)
				&& !texts.slice(i + 1).some((c) => CLOSER.test(c.trim()) && closes(c, t)));
			if (open.length) row('no open above-low finding behind "no risk" claims', false, `${open.length} open in ${name}: ${open[0].slice(0, 60)}`);
		} catch {
			row(`${path.basename(name)} is readable`, false, `${name} exists but cannot be read`);
		}
	}
}

// PR Body v4 (H5-H10): the human half's shape, the exact boundary, and numbers drawn as bars only where they were measured.
if (DUAL) {
	const kept = lines.map((l) => l.trim()).filter(Boolean);
	const end = kept.indexOf('**End Human Review**');
	const marks = kept.filter((l) => /^\*\*\s*(end human review|start agent review)\s*\*\*$/i.test(l)).length;
	row('boundary is exactly End Human Review / --- / Start Agent Review', end > 0 && marks === 2 && kept[end + 1] === '---' && kept[end + 2] === BOUNDARY_START,
		end < 0 ? 'no **End Human Review** line' : kept.slice(end, end + 3).join(' / '));
	row('Catch-up record fold follows the boundary and closes the body', CATCH_UP !== null, CATCH_UP !== null ? 'found' : 'no immediate balanced fold closing the body');
	row('no "Why it matters:" label', !/why it matters:/i.test(body), 'the brief says it in two sentences');
	row('no Mermaid block', !/^ {0,3}(```|~~~)\s*mermaid/im.test(body), 'pictures are pinned images');
	// The human half: Visuals, then ### 1. to ### N. (What, Why, Before, After), optional ### Supporting changes, then non-empty Safety checks and rollback.
	const heads = human.split('\n').filter((l) => l.startsWith('### ')).map((l) => l.slice(4));
	const hasVisualsHead = heads[0] === 'Visuals';
	const midHeads = hasVisualsHead ? heads.slice(1, -1) : heads.slice(0, -1);
	const numbered = midHeads.length > 1 && midHeads[midHeads.length - 1] === 'Supporting changes' ? midHeads.slice(0, -1) : midHeads;
	const shapeOk = (hasVisualsHead || hotfixVisualsExempt) && heads[heads.length - 1] === 'Safety checks and rollback' && numbered.length >= 1
		&& numbered.every((h, i) => h.startsWith(`${i + 1}. `) && h.length > `${i + 1}. `.length);
	const parts = human.split(/\n(?=### )/).filter((p) => /^### \d+\. /.test(p));
	const unlabelled = parts.filter((p) => !['What:', 'Why:', 'Before:', 'After:'].every((k) => new RegExp(`^- ${k} \\S`, 'm').test(p))).map((p) => p.split('\n')[0]);
	const endLineIdx = pageLines.findIndex((l) => l.trim() === '**End Human Review**');
	const humanShown = pageLines.slice(0, endLineIdx < 0 ? pageLines.length : endLineIdx).join('\n');
	const safetySection = humanShown.split(/\n(?=### )/).find((p) => /^### Safety checks and rollback[ \t]*$/.test(p.split('\n')[0])) || '';
	const safetyOk = /^- \S/m.test(safetySection.slice(safetySection.indexOf('\n') + 1));
	row('human half: Visuals, numbered sections, Safety checks and rollback', shapeOk && unlabelled.length === 0 && safetyOk,
		unlabelled.length ? `no What/Why/Before/After in ${unlabelled.join(', ')}` : !safetyOk ? 'empty Safety checks and rollback' : (!shapeOk && !hasVisualsHead && !hotfixVisualsExempt && hotfixDenyReason ? `${heads.join(' / ')} (hotfix exempt denied: ${hotfixDenyReason})` : heads.join(' / ')));
	// No ASCII bars anywhere in PR-body prose. Non-path/non-flag code spans stay visible so a bar cannot hide in backticks,
	// widened bar glyphs fail, and path/flag spans such as `[--dry-run]` stay exempt.
	const pathOrFlagSpan = (s) => {
		const inner = s.slice(1, -1);
		return /\/|(?:^|[^\w.])\.[A-Za-z]|[\w-]+\.[A-Za-z]|(?:^|[\s[])-[A-Za-z0-9-]/.test(inner);
	};
	const keepBarSpans = (s) => s.replace(/`[^`]*`/g, (m) => (pathOrFlagSpan(m) ? ' ' : m));
	const BAR_LIKE = /\[(?=[#.=\-|*+:~/_\\ ]*[#.=\-|*+:~/_\\])[#.=\-|*+:~/_\\ ]{3,}\]|\[[#.=\-|*+:~/_\\ ]*[#=|][#.=\-|*+:~/_\\ ]*\]/g;
	const barBlocks = [];
	for (let i = 0; i < proseLines.length; i++) {
		if (/^ *- /.test(proseLines[i])) {
			let text = proseLines[i];
			let j = i + 1;
			while (j < proseLines.length && /^ {2,}\S/.test(proseLines[j]) && !/^ *- /.test(proseLines[j])) {
				text += ` ${proseLines[j].trim()}`;
				j++;
			}
			barBlocks.push({ line: i + 1, text, bullet: true });
			i = j - 1;
		} else {
			barBlocks.push({ line: i + 1, text: proseLines[i], bullet: false });
		}
	}
	const badBars = barBlocks.flatMap((blk) => {
		const cleaned = keepBarSpans(blk.text);
		const drawn = cleaned.match(BAR_LIKE) || [];
		return drawn.length ? [blk.line] : [];
	});
	row('no ASCII bars in PR body prose', badBars.length === 0, badBars.length ? `lines ${badBars}` : 'none');

	// PR Body v4 Option B L1.2..L1.4 checks (>= 2.3.0; code-constant shadow mode unless --v4-enforce / graduated).
	const dualVer = ((/^## [^\n]+ \(v(\d+\.\d+\.\d+)\)$/.exec(lines[0]) || [])[1]) || repoVersion;
	const dualCfgFmt = rootCfgFormat;
	if (semverAtLeast(dualVer, [2, 3, 0]) && dualCfgFmt !== 'value' && !v4Latch.rolled) {
		const patchVer = isPatchSemver(dualVer);
		const humanLines = pageLines.slice(0, endLineIdx < 0 ? pageLines.length : endLineIdx);
		// L1.4: ban internal IDs and - Covers: above **End Human Review**.
		const idLeaks = [];
		const coversAbove = [];
		for (let i = 0; i < humanLines.length; i++) {
			const ln = humanLines[i];
			const hit = INTERNAL_ID_PATTERNS.find((re) => re.test(ln));
			if (hit) idLeaks.push(`${hit} @${i + 1}`);
			if (/^\s*-\s*Covers:/i.test(ln)) coversAbove.push(i + 1);
		}
		v4Row('no internal IDs above End Human Review', idLeaks.length === 0, idLeaks.join(', ') || 'none');
		v4Row('no - Covers: above End Human Review', coversAbove.length === 0, coversAbove.length ? `lines ${coversAbove}` : 'none');

		if (!patchVer) {
			// L1.4: area title, - Why: (>=20ch,>=4w,non-hollow), - Impact: (>=12ch,>=3w).
			const areaIssues = [];
			for (const p of parts) {
				const hdr = p.split('\n')[0] || '';
				if (SCRIPT_PATH_RE.test(hdr)) areaIssues.push(`${hdr}: script path in title`);
				const whyM = /^- Why:\s+(.+)$/m.exec(p);
				const whyTxt = whyM ? whyM[1].trim() : '';
				if (whyTxt.length < 20 || whyTxt.split(/\s+/).filter(Boolean).length < 4 || HOLLOW_WHY_RE.test(whyTxt)) {
					areaIssues.push(`${hdr}: - Why: needs >=20 chars, >=4 words, non-hollow`);
				}
				const impM = /^- Impact:\s+(.+)$/m.exec(p);
				const impTxt = impM ? impM[1].trim() : '';
				if (impTxt.length < 12 || impTxt.split(/\s+/).filter(Boolean).length < 3) {
					areaIssues.push(`${hdr}: - Impact: needs >=12 chars and >=3 words`);
				}
			}
			v4Row('human areas have plain Why and Impact lines', areaIssues.length === 0, areaIssues.join('; ') || 'ok');

			// L1.2: folded Catch-up record holds #### Machine receipts with 0 nested <details> and covers lockedItems[].
			const hasNestedFold = CATCH_UP !== null && /<details\b/i.test(CATCH_UP);
			const receiptsIdx = CATCH_UP !== null ? CATCH_UP.indexOf('#### Machine receipts') : -1;
			const receiptsBlock = receiptsIdx >= 0 ? CATCH_UP.slice(receiptsIdx) : '';
			const parsedCovers = new Set();
			if (receiptsBlock) {
				const cleanReceipts = shownLines(receiptsBlock.split('\n')).page.map((l) => entities(l));
				for (const rl of cleanReceipts) {
					const cm = /^\s*-\s*Covers:\s*(.+)$/i.exec(rl);
					if (!cm) continue;
					for (const part of cm[1].split(',')) {
						const id = part.trim().replace(/^`+|`+$/g, '').trim();
						if (id) parsedCovers.add(id);
					}
				}
			}
			let receiptDetail = 'found';
			let receiptsOk = CATCH_UP !== null && !hasNestedFold && receiptsIdx >= 0;
			if (hasNestedFold) receiptDetail = 'nested <details> inside Catch-up record';
			else if (receiptsIdx < 0) receiptDetail = 'missing #### Machine receipts in Catch-up record';
			else if (!hotfixVisualsExempt && record && Array.isArray(record.lockedItems) && record.lockedItems.length) {
				const missingIds = record.lockedItems.filter((id) => !parsedCovers.has(id));
				if (missingIds.length) { receiptsOk = false; receiptDetail = `missing lockedItems: ${missingIds.join(', ')}`; }
			}
			v4Row('folded Machine receipts cover lockedItems with no nested folds', receiptsOk, receiptDetail);

			// L1.3: >50% non-metric scope requires **Non-metric scope:** above and - No-metric: below.
			if (!hotfixVisualsExempt && record && record.card && Array.isArray(record.lockedItems) && record.lockedItems.length) {
				const allMetrics = [...(record.card.metrics || []), ...(record.card.supportingMetrics || [])];
				const metricIds = new Set(allMetrics.filter((m) => m && ['measured', 'modeled'].includes(m.basis)).flatMap((m) => Array.isArray(m.itemIds) ? m.itemIds : []));
				const noMetricIds = new Set((record.card.noMetricItems || []).map((x) => x && x.id).filter(Boolean));
				const nonMetricOnly = record.lockedItems.filter((id) => noMetricIds.has(id) && !metricIds.has(id)).length;
				if (nonMetricOnly > record.lockedItems.length / 2) {
					const hasAbove = /\*\*Non-metric scope:\*\*\s+\S/.test(humanShown);
					const hasBelow = CATCH_UP !== null && /^- No-metric:\s+\S/m.test(CATCH_UP);
					v4Row('non-metric scope justification above and - No-metric: below', hasAbove && hasBelow, hasAbove && hasBelow ? 'present' : `above=${hasAbove}, below=${hasBelow}`);
				}
			}
		}
	}
}

// Optical lens precision compound trigger + catch-all comment + owner rollback (.kit/optical-lens-rollback.json).
const OPTICAL_LENS_TRIGGER_RE = /\b(?:recall\s+gate|recall\s+wall-?clock|model\s+downshift|shadow\s+concurrency|optical\s+lens|pr-optical-lens)\b/i;
const OPTICAL_LENS_CATCHALL_RE = /<!--\s*optical-lens:\s*required\s*-->/i;
const OPTICAL_LENS_ROLLBACK_FILE = 'optical-lens-rollback.json';
const OPTICAL_LENS_MERMAID_RE = /^ {0,3}(`{3,}|~{3,})\s*mermaid\b/im;
const OPTICAL_LENS_TIER_RE = /\bC\s*(?:>=?|\u2265|=)\s*(\d+)\b/gi;
// The owner's local rollback switch lives in the git common folder only, never in the working tree a pull request
// controls, and CI never reads it. A link, an oversize file or corrupt JSON keeps the lens on and is named as a fault.
function opticalLensRollbackState(repoRoot) {
	if (process.env.CI || process.env.GITHUB_ACTIONS) return { rolled: false, fault: null };
	const common = safeSpawn.gitRead(repoRoot, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	if (!common || common.status !== 0 || common.error || !String(common.stdout || '').trim()) return { rolled: false, fault: null };
	const at = path.join(path.resolve(repoRoot, common.stdout.trim()), OPTICAL_LENS_ROLLBACK_FILE);
	const bad = { rolled: false, fault: `${OPTICAL_LENS_ROLLBACK_FILE} in the git common folder is not a plain ASCII file of 4096 bytes or less holding {"rollback": true or false}` };
	let text;
	try {
		text = readPlainFile(at, 4096);
	} catch (e) {
		return e && e.code === 'ENOENT' ? { rolled: false, fault: null } : bad;
	}
	try {
		if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) return bad;
		const parsed = JSON.parse(text);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.rollback !== 'boolean') return bad;
		return { rolled: parsed.rollback, fault: null };
	} catch {
		return bad;
	}
}
function emitAuditShadow(shadowName, envKey, payload) {
	try {
		const override = process.env[envKey] || '';
		if (process.env.NODE_TEST_CONTEXT && !override) return;
		let file = override;
		if (!file) {
			const common = safeSpawn.gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
			if (!common || common.status !== 0 || !String(common.stdout || '').trim()) return;
			const dir = path.join(path.resolve(root, common.stdout.trim()), 'shadow');
			if (!ensurePlainShadowDir(dir)) return;
			file = path.join(dir, `${shadowName}.jsonl`);
		}
		writeShadowFile(file, { shadow: shadowName, at: new Date().toISOString(), rollbackLatchPath: null, ...payload });
	} catch { /* fail-open shadow telemetry */ }
}

const opticalLatch = opticalLensRollbackState(root);
if (opticalLatch.fault) row('optical lens rollback latch is valid', false, opticalLatch.fault);
// The body as the page and the reader see it: entities decoded, so &#96;&#96;&#96;mermaid or &lt;script is read as written.
const lensText = `${body}\n${pageLines.join('\n')}`;
if (!opticalLatch.rolled && (OPTICAL_LENS_TRIGGER_RE.test(`${title}\n${written}\n${body}`) || OPTICAL_LENS_CATCHALL_RE.test(written) || OPTICAL_LENS_CATCHALL_RE.test(body))) {
	const lensFaults = [];
	if (OPTICAL_LENS_MERMAID_RE.test(body)) lensFaults.push('Mermaid diagram banned in GitHub PR optical lens (use commit-pinned .svg)');
	if (/<script\b/i.test(lensText) || /<script\b/i.test(written)) lensFaults.push('HTML/JS script tag banned in GitHub PR optical lens');
	for (const ln of body.split('\n')) {
		if (!/^\|/.test(ln.trim()) || !/\[CP\]/.test(ln)) continue;
		const tiers = [...ln.matchAll(OPTICAL_LENS_TIER_RE)].map((m) => Number(m[1]));
		if (tiers.some((c) => c >= 8)) lensFaults.push('unverified tier (C>=8) must carry [A], never [CP]');
	}
	const lensOk = lensFaults.length === 0;
	if (opticalLensEnforceFlag) row('PR optical lens checks', lensOk, lensFaults.join('; ') || 'ok');
	else rows.push({ name: 'PR optical lens checks', ok: true, shadow: !lensOk, detail: lensFaults.join('; ') || 'ok' });
	emitAuditShadow('shadow-intake-153-pr-optical-lens', 'KIT_OPTICAL_LENS_SHADOW', { ok: lensOk, faults: lensFaults.length });
}
const gateErr = Boolean(rootCfgFault || v4Latch.fault);
if (!isLeanBody && gateVer234) {
	emitAuditShadow('shadow-intake-149-dual-card-gate', 'KIT_DUAL_CARD_SHADOW', {
		ok: !gateErr,
		dual: DUAL,
		caught: !DUAL && rootCfgFormat !== 'value',
	});
}

// The agents' confirmation phrase never goes out (rule:agent-canary).
row('no confirmation phrase', !carriesPhrase(body), 'rule:agent-canary');

// Shipped code needs a version bump, or the body says none is due (rule:post-merge-check).
const bump = versionBumpCheck(body);
row('version bumped, or no user-facing change', bump.ok, bump.detail);

for (const r of rows) console.log(`${r.shadow ? 'SHADOW' : r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(46)} ${r.detail}`);
const passed = rows.every((r) => r.ok);
console.log(passed ? 'AUDIT PASSED' : 'AUDIT FAILED');
process.exitCode = passed ? 0 : 1;
emitAuditShadow('shadow-intake-218-hotfix-pr-body', 'SHADOW_INTAKE_218_HOTFIX_PR_BODY', {
	ok: !gateErr,
	canary: process.env.KIT_SHADOW_CANARY === '1',
	dual: DUAL,
	exempt: hotfixVisualsExempt,
	moves: moves.length,
	reason: String(hotfixDiff.reason || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 80),
});
const verdict = SECRET_VALUE.some(([, re]) => re.test(body)) ? 'fail:[redacted]' : (passed ? 'pass' : 'fail');
emitEvt0452(process.env, { at: new Date().toISOString(), canary: process.env.KIT_SHADOW_CANARY === '1', verdict, hookFault: false });
