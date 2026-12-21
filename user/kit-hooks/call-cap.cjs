// The call cap (rule:swarm-contract). Spend grows with the square of a reviewer's calls, so a sweep's budget is
// set from a call cap per role. A cap only in the brief is not enough: a probe (2026-11-03) showed the top model
// keeping its own count and the mid model's count running up to 8 behind, on to no report at all. This hook counts
// the real calls and refuses tools near the cap, so the reviewer stops and still hands in its report.
//
// PreToolUse on every tool; only the reviewer type is held to a cap and a ceiling (checkers and builders only to the
// no-waiting rule below). The count is the message ids in the reviewer's own
// transcript, the unit the budget uses; the cap is the "Call cap: N" line of its brief. The hand-back is never held.
// It sits in the project's settings, so it holds every reviewer, whatever its role file carries (role-file hooks
// do fire: the v1.17.0 live run).
// Anything unexpected lets the call through, with one line in <git common dir>/kit-guard-open.log that the sweep's
// outcome reads (K151): the whole-sweep trip and that line stand behind it.
//
// It also holds the two costs the token audit measured (workbench results/token-audit, W5 and W6). A whole file over
// 40 KB is refused: results that size were 57% of reviewer tool bytes, re-read from cache on every later call, so a
// reviewer reads the lines it needs. And nothing that waits past 5 minutes (a background run, a monitor, a longer
// timeout): a reviewer idle that long had its whole cache written again, 50 times, 7% of dollars.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { price, dollars, reportDollars } = require('./prices.cjs');

// Effort, agy and build suffixes name the model under them. gemini-flash-worker is the 3.8 flash price. An unknown
// family stays unknown, so prices.cjs still prices it at the dearest row. The strip is end-anchored.
function priceModel(model) {
	let m = String(model || '').trim().replace(/-(?:xhigh|high|agy|build)$/i, '');
	if (/(^|\/)gemini-flash-worker$/i.test(m)) m = 'gemini-3.8-flash';
	return m;
}

const LARGE_READ = 40 * 1024;
const IDLE_MS = 5 * 60 * 1000;
const WARM_PATH = path.join(__dirname, '..', 'kit-tools', 'warm.mjs');
const LOCK_CORE_PATH = path.join(__dirname, '..', 'kit-tools', 'lock-core.cjs');
const DRIFT_PATH = path.join(__dirname, '..', 'kit-tools', 'drift-tripwire.mjs');
const LEAD_HANDOFF_PATH = path.join(__dirname, '..', 'kit-tools', 'lead-handoff.mjs');
const HARNESS_LATCH_FILE = 'harness-signals-rollback.json';
const HARNESS_LATCH_MAX_BYTES = 4096;
const HARNESS_SIGNALS_SHADOW_BASENAME = 'harness-signals-shadow.jsonl';
const C5_SUBAGENT_CAPS_SHADOW_BASENAME = 'c5-subagent-caps-shadow.jsonl';
const SHADOW_ROW_MAX = 400;
const CHECKER_CONTEXT_CAP = 60000;

function shadowRedact(s, max = 64, fallback = '') {
	const cleaned = String(s == null ? '' : s).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
	return (cleaned || fallback).slice(0, max);
}
function shadowCanon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
	if (Array.isArray(v)) return `[${v.map(shadowCanon).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${shadowCanon(v[k])}`).join(',')}}`;
	}
	return 'null';
}
function ensurePlainShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = fs.lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}
function isShadowTestIsolated() {
	if (process.env.NODE_TEST_CONTEXT || process.env.KIT_TEST_ARGS || process.env.KIT_TEST_RUN === '1' || process.env.NODE_ENV === 'test' || process.env.CI) return true;
	const tmp = path.resolve(os.tmpdir()).toLowerCase();
	const cfg = String(process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || '');
	if (cfg && path.resolve(cfg).toLowerCase().startsWith(tmp)) return true;
	if (path.resolve(__dirname).toLowerCase().startsWith(tmp)) return true;
	return false;
}
function appendShadowJsonl(file, payload, shrinkKeys = []) {
	let fd = null;
	try {
		if (!ensurePlainShadowDir(path.dirname(file))) return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const clean = { ...payload };
		delete clean.evRef;
		delete clean.rowSha256;
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16]) {
			const trial = { ...clean };
			for (const k of shrinkKeys) {
				if (typeof trial[k] === 'string' && trial[k].length > cap) trial[k] = trial[k].slice(0, cap);
			}
			const digest = crypto.createHash('sha256').update(shadowCanon(trial)).digest('hex');
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
			row = null;
		}
		if (!row) return { ok: false, hookFault: true, reason: 'row_exceeds_400b_or_non_ascii' };
		const nof = fs.constants.O_NOFOLLOW || 0;
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) return { ok: false, hookFault: true, reason: 'fstat_nlink_or_non_file' };
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) return { ok: false, hookFault: true, reason: 'fstat_dev_ino_mismatch' };
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) return { ok: false, hookFault: true, reason: 'post_create_mismatch' };
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ } }
		return { ok: true, hookFault: false, file, row };
	} catch (err) {
		return { ok: false, hookFault: true, reason: shadowRedact((err && err.code) || (err && err.message) || 'write_error', 64) };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}
function emitHarnessSignalsShadow(record = {}, opts = {}) {
	try {
		const override = opts.filePath || process.env.KIT_HARNESS_SIGNALS_SHADOW_PATH || '';
		if (!override && isShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', HARNESS_SIGNALS_SHADOW_BASENAME);
		const payload = {
			at: shadowRedact(record.at || new Date().toISOString(), 40),
			source: shadowRedact(record.source || 'call-cap', 24, 'call-cap'),
			role: shadowRedact(record.role, 32, 'unknown'),
			ok: record.ok !== false,
			wouldWarn: Boolean(record.wouldWarn),
			canary: Boolean(record.canary),
		};
		if (Number.isFinite(Number(record.pct))) payload.pct = Math.trunc(Number(record.pct));
		if (Number.isFinite(Number(record.phase))) payload.phase = Math.trunc(Number(record.phase));
		if (record.probe) payload.probe = shadowRedact(record.probe, 48);
		return appendShadowJsonl(file, payload, ['role', 'probe', 'source']);
	} catch {
		return { ok: false, hookFault: true, reason: 'emit_error' };
	}
}
function emitC5SubagentCapsShadow(record = {}, opts = {}) {
	try {
		const override = opts.filePath || process.env.KIT_C5_SHADOW_PATH || '';
		if (!override && isShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', C5_SUBAGENT_CAPS_SHADOW_BASENAME);
		const payload = {
			at: shadowRedact(record.at || new Date().toISOString(), 40),
			source: shadowRedact(record.source || 'role-cap', 24, 'role-cap'),
			role: shadowRedact(record.role, 32, 'unknown'),
			ok: record.ok !== false,
			wouldDeny: Boolean(record.wouldDeny),
			canary: Boolean(record.canary),
		};
		if (Number.isFinite(Number(record.calls))) payload.calls = Math.trunc(Number(record.calls));
		if (Number.isFinite(Number(record.limCalls))) payload.limCalls = Math.trunc(Number(record.limCalls));
		if (Number.isFinite(Number(record.spent))) payload.spent = Number(Number(record.spent).toFixed(4));
		if (Number.isFinite(Number(record.limDollars))) payload.limDollars = Number(Number(record.limDollars).toFixed(2));
		if (record.probe) payload.probe = shadowRedact(record.probe, 48);
		return appendShadowJsonl(file, payload, ['role', 'probe', 'source']);
	} catch {
		return { ok: false, hookFault: true, reason: 'emit_error' };
	}
}

// Nested Try-1 (5500/3000) + Try-2 (3000/2400) = 8500 ms inside a 10 s host (1500 ms margin).
// Smaller hosts shrink proportionally while preserving positive hostMarginMs and inner < outer invariants.
function budgetsFor(hostMs = 10000) {
	const raw = hostMs === undefined || hostMs === null ? 10000 : Number(hostMs);
	const h = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10000;
	if (h >= 10000) {
		return {
			hostMs: h,
			totalMs: 8500,
			hostMarginMs: h - 8500,
			try1: { outerMs: 5500, innerMs: 3000 },
			try2: { outerMs: 3000, innerMs: 2400 },
		};
	}
	const scale = h / 10000;
	const hostMarginMs = Math.max(1, Math.min(Math.max(1, Math.floor(h * 0.15)), Math.max(100, Math.round(1500 * scale))));
	const totalMs = Math.max(4, h - hostMarginMs);
	const try1Outer = Math.max(2, Math.floor(totalMs * (5500 / 8500)));
	const try2Outer = Math.max(2, Math.min(try1Outer, totalMs - try1Outer));
	const try1Inner = Math.max(1, Math.min(try1Outer - 1, Math.floor(try1Outer * (3000 / 5500))));
	const try2Inner = Math.max(1, Math.min(try2Outer - 1, try1Inner, Math.floor(try2Outer * (2400 / 3000))));
	return {
		hostMs: h,
		totalMs,
		hostMarginMs,
		try1: { outerMs: try1Outer, innerMs: try1Inner },
		try2: { outerMs: try2Outer, innerMs: try2Inner },
	};
}

function hasInversion(b) {
	if (!b || typeof b !== 'object' || !b.try1 || !b.try2) return true;
	const nums = [b.hostMs, b.totalMs, b.hostMarginMs, b.try1.outerMs, b.try1.innerMs, b.try2.outerMs, b.try2.innerMs];
	if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return true;
	if (b.hostMs <= 0 || b.totalMs <= 0 || b.hostMarginMs <= 0) return true;
	if (b.totalMs + b.hostMarginMs > b.hostMs) return true;
	if (b.try1.innerMs <= 0 || b.try2.innerMs <= 0) return true;
	if (b.try1.innerMs >= b.try1.outerMs || b.try2.innerMs >= b.try2.outerMs) return true;
	if (b.try2.innerMs > b.try1.innerMs || b.try2.outerMs > b.try1.outerMs) return true;
	if (b.try1.outerMs + b.try2.outerMs > b.totalMs) return true;
	return false;
}

function isAsciiBuf(buf) {
	for (let i = 0; i < buf.length; i += 1) {
		const b = buf[i];
		if (b >= 0x20 && b <= 0x7e) continue;
		if (b === 0x0a || b === 0x0d || b === 0x09) continue;
		return false;
	}
	return true;
}

// Fail-closed reader for <git-common>/harness-signals-rollback.json.
function readHarnessSignalsRollback(commonDir) {
	if (!commonDir || typeof commonDir !== 'string') return { active: false, present: false };
	const file = path.join(commonDir, HARNESS_LATCH_FILE);
	let st;
	try { st = fs.lstatSync(file); } catch (e) {
		if (e && e.code === 'ENOENT') return { active: false, present: false };
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'stat_error' };
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	}
	if (st.size > HARNESS_LATCH_MAX_BYTES) return { active: true, present: true, reason: 'size_exceeded' };
	let fd;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const buf = fs.readFileSync(fd);
		if (buf.length > HARNESS_LATCH_MAX_BYTES) return { active: true, present: true, reason: 'size_exceeded' };
		if (!isAsciiBuf(buf)) return { active: true, present: true, reason: 'non_ascii' };
		const doc = JSON.parse(buf.toString('utf8'));
		if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.active !== 'boolean') {
			return { active: true, present: true, reason: 'corrupt_json' };
		}
		return doc.active
			? { active: true, present: true, reason: String(doc.reason || 'rollback_active').slice(0, 256) }
			: { active: false, present: true, reason: String(doc.reason || '') };
	} catch (e) {
		if (e && e.code === 'ELOOP') return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
		return { active: true, present: true, reason: 'corrupt_json' };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

let cachedLockCore = null;
function loadLockCore() {
	if (cachedLockCore) return cachedLockCore;
	try { cachedLockCore = require(LOCK_CORE_PATH); return cachedLockCore; } catch { return null; }
}

let cachedDrift = null;
function loadDrift() {
	if (cachedDrift) return cachedDrift;
	try { cachedDrift = require(DRIFT_PATH); return cachedDrift; } catch { return null; }
}

let cachedLeadHandoff = null;
function loadLeadHandoff() {
	if (cachedLeadHandoff) return cachedLeadHandoff;
	try { cachedLeadHandoff = require(LEAD_HANDOFF_PATH); return cachedLeadHandoff; } catch { return null; }
}
const ROLE_LIMITS = {
	builder: { calls: 120, dollars: 2.5 },
	tester: { calls: 120, dollars: 2.5 },
	implementer: { calls: 120, dollars: 2.5 },
	'test-writer': { calls: 120, dollars: 2.5 },
	checker: { calls: 60, dollars: 1.0 },
	scanner: { calls: 60, dollars: 1.0 },
	explore: { calls: 40, dollars: 0.25 },
	researcher: { calls: 40, dollars: 0.25 },
	writer: { calls: 120, dollars: 2.5 },
	orchestrator: { calls: 150, dollars: 8 },
	'test-reviewer': { calls: 60, dollars: 3 },
	drafter: { calls: 60, dollars: 1 },
};
// A subagent role no table lists (general-purpose, a plugin role, a name nobody wrote down) is still metered. A Gemini
// transcript is held at 60 calls and $1 whatever the role (geminiHold takes the lower of the two).
const DEFAULT_ROLE_LIMIT = { calls: 120, dollars: 6 };
// The role's limit: an own property only, so a role named constructor or __proto__ reads as unlisted, never as a function.
const limitOf = (roleName) => (Object.hasOwn(ROLE_LIMITS, roleName) ? ROLE_LIMITS[roleName] : DEFAULT_ROLE_LIMIT);
// A refusal's role name, as plain ASCII and short, so the whole answer stays within 128 bytes.
const roleLabel = (name) => String(name).replace(/[^\x20-\x7e]/g, '?').slice(0, 24);
const clip = (text) => text.slice(0, 128);
let cachedWarm = null;
function loadWarm() {
	if (cachedWarm) return cachedWarm;
	try {
		cachedWarm = require(WARM_PATH);
		return cachedWarm;
	} catch (e) {
		if (e && (e.code === 'MODULE_NOT_FOUND' || e.code === 'ERR_MODULE_NOT_FOUND')) return null;
		throw e;
	}
}
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

// The hook's answer for one tool call: a refusal, or nothing. The dispatcher (guard.cjs) calls this.
// I10 (build 18, the owner's pop-up 2026-11-19: "Read-only allowlist"): a reviewer is read-only but for its scratch
// folder (the brief's kit-sweep-<8 hex>/role-<n>). A list of write commands kept leaking new spellings (rm.exe, a path
// to rm, --target-directory=, git -c -c, >&file), so the fence reads the other way: each command of a reviewer's shell
// line must be a known read, or a known write whose every path is in a scratch folder; anything else is refused.
// A scratch path is the brief's own form, absolute under this machine's temp folder, plain characters only (a `$`,
// `~`, brace or glob could expand past what the hook read) and no `..` step. Limits it names: a script the reviewer
// runs (node x.mjs) writes past what a command line shows, and which role's scratch folder it is goes unchecked.
const TMP = os.tmpdir().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const SCRATCH_TAIL = /^\/kit-sweep-[0-9a-f]{8}\/role-\d+(\/|$)/;
const SCRATCH = { test: (w) => {
	const p = String(w).replace(/\\/g, '/');
	// A colon only as the drive letter (p.txt:ads is a stream name), and no comma (PowerShell reads a,b as two paths).
	if (!/^(?:[A-Za-z]:)?[\w/.+@=-]+$/.test(p) || p.split('/').includes('..')) return false;
	const low = path.posix.normalize(p).toLowerCase();
	return low.startsWith(TMP) && SCRATCH_TAIL.test(low.slice(TMP.length));
} };
const SINK = /^(\/dev\/null|nul|\$null)$/i;
// A line the hook cannot read the way the shell will is refused whole: a substitution, an expansion, an eval, a
// here-doc, a process substitution, a call operator on a built name.
const UNREADABLE = /\$\(|\$\{|`|<<|<\(|>\(|(^|[;|{(\s])[&.]\s*[('"$]|\beval\b|\biex\b|invoke-expression|invoke-command|start-process|\[[\w.]*(io\.)?(file|directory|path)\]::/i;
// Reads: the command word (its folder and .exe dropped) and, for git, the subcommand.
// Kept short on purpose: a reader with a flag that writes or runs a program (sed's w and e, sort's -o and
// --compress-program, rg's --pre, ForEach-Object's member call) is left off; the Read and Grep tools cover the rest.
const READERS = new Set(['cat', 'head', 'tail', 'wc', 'ls', 'dir', 'grep', 'egrep', 'fgrep', 'find', 'echo', 'printf', 'pwd', 'cd',
	'diff', 'cmp', 'du', 'stat', 'file', 'which', 'type', 'test', 'true', 'false', 'basename', 'dirname', 'realpath', 'readlink',
	'sha256sum', 'md5sum', 'date', 'get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci', 'get-item', 'gi', 'test-path',
	'measure-object', 'measure', 'select-object', 'select', 'where-object', 'where', '?', 'sort-object', 'format-table', 'ft',
	'format-list', 'fl', 'out-string', 'write-output', 'write-host', 'get-filehash', 'compare-object', 'resolve-path', 'split-path',
	'join-path', 'get-location', 'set-location', 'sl', 'group-object', 'convertfrom-json', 'convertto-json', 'get-command', 'gcm']);
const GIT_READS = new Set(['log', 'diff', 'show', 'status', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'cat-file', 'merge-base',
	'rev-list', 'shortlog', 'describe', 'name-rev', 'for-each-ref', 'show-ref', 'diff-tree', 'diff-index', 'whatchanged', 'version']);
// Writes allowed only into scratch: every word after the command is a bare flag or a scratch path.
const SCRATCH_WRITERS = new Set(['cp', 'mv', 'rm', 'mkdir', 'touch', 'tee', 'out-file', 'set-content', 'add-content', 'copy-item', 'remove-item']);
// An interpreter runs a script file it is named, after bare long flags only. A probe script the reviewer wrote in its
// scratch folder is how a sweep proves a finding, so it runs; what that script writes is the limit named above.
const INTERPRETERS = new Set(['node', 'bash', 'sh', 'python', 'python3', 'py']);
const CODE_FLAG = /^--(eval|print|import|require|loader|experimental-loader|input-type)\b/i;
const base = (w) => w.replace(/^['"]|['"]$/g, '').split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();

// A typographic quote is a quote to PowerShell and none to the split below; U+2028, U+2029 and U+0085 end a PowerShell line
// where the split sees none. Either hides a second command from the fence, so a line holding one is refused whole.
const HIDING = new RegExp(`[${['2018-201F', '0085', '2028', '2029', '000B', '000C'].map((h) => h.split('-').map((x) => String.fromCharCode(parseInt(x, 16))).join('-')).join('')}]`);

// A single-quoted here-document (Bash) or here-string (PowerShell) is literal text that runs nothing, so only the command
// around it is fenced. Returns { rest } (the command to fence, its body left out), { fault }, or null when the line is not
// that form (the fence then reads it as it always did: a here-document is refused as unreadable). Only the first closing
// line counts, and nothing but blank lines may follow it.
function hereSplit(c, tool) {
	if (tool === 'Bash') {
		const nl = c.indexOf('\n');
		const m = nl < 0 ? null : /^([^\n]*?)<<'([A-Za-z_]\w*)'(?:[ \t]*(>>?)[ \t]*(\S+))?[ \t]*$/.exec(c.slice(0, nl));
		if (!m) return null;
		// The line before the marker is plain cat, alone or with one redirect to scratch, before or after the marker: anything
		// else (a comment, a quote, a backslash, a second command, <<<) could make the shell read the marker differently from this hook.
		const head = /^[ \t]*cat(?:[ \t]+>[ \t]*(\S+))?[ \t]*$/.exec(m[1]);
		if (!head || (head[1] !== undefined && !SCRATCH.test(head[1]))) return { fault: 'a here-document line the hook cannot read as plain cat' };
		if (m[4] !== undefined && (head[1] !== undefined || !SCRATCH.test(m[4]))) return { fault: 'a here-document redirect the hook cannot place in your scratch folder' };
		if (c.includes('\r')) return { fault: 'a carriage return in a here-document' };
		const lines = c.slice(nl + 1).split('\n');
		const end = lines.indexOf(m[2]);
		if (end < 0) return { fault: 'a here-document with no closing marker line' };
		if (lines.slice(end + 1).some((l) => l.trim() !== '')) return { fault: 'a command after the closing marker line of a here-document' };
		return { rest: m[1] };
	}
	const start = /^[ \t]*@'\n/.exec(c);
	if (!start) return null;
	if (c.includes('\r')) return { fault: 'a carriage return in a here-string' };
	const close = c.indexOf("\n'@", start[0].length - 1);
	if (close < 0) return { fault: 'a here-string with no closing line' };
	const after = c.slice(close + 3).split('\n');
	if (after.slice(1).some((l) => l.trim() !== '')) return { fault: 'a command after the closing line of a here-string' };
	if (!/^[ \t]*(\|.*)?$/.test(after[0])) return { fault: 'something other than a pipe after the closing of a here-string' };
	return { rest: `'x'${after[0]}` };
}

// The reason a reviewer's command is refused, or '' when every command in it is a read or a scratch write.
function fenceFault(command, tool) {
	const c = String(command || '');
	if (HIDING.test(c)) return 'a typographic quote or a Unicode line break, which the shell reads differently from the hook';
	const here = hereSplit(c, tool);
	if (here) return here.fault || fenceFault(here.rest, tool);
	if (UNREADABLE.test(c)) return 'a part the hook cannot read the way the shell will (a substitution, an expansion, an eval, a here-doc)';
	// Bash expands braces inside a word (a{,b}) and groups commands with them; the split below reads neither.
	if (tool === 'Bash' && /[{}]/.test(c)) return 'a brace, which Bash expands or groups past what the hook reads';
	for (const seg of c.split(/;|&&|\|\||\||&(?![>\d-])|\n|\r|\(|\)|\{|\}/)) {
		const raw = seg.trim().split(/\s+/).filter(Boolean);
		if (!raw.length) continue;
		// Redirections: a write goes only to scratch or a sink; 2>&1 and the like are fine; any other shape is refused.
		const words = [];
		for (let i = 0; i < raw.length; i++) {
			const w = raw[i].replace(/^['"]|['"]$/g, '');
			if (/^\d?>&\d$|^>&2$/.test(w)) continue;
			const m = /^(\d?>>?|&>>?)(.*)$/.exec(w);
			if (m) {
				const target = (m[2] || (raw[++i] || '')).replace(/^['"]|['"]$/g, '');
				if (!SCRATCH.test(target) && !SINK.test(target)) return `a write to ${target || 'nowhere named'} outside your scratch folder`;
				continue;
			}
			if (/[<>]/.test(w) && !/^<$/.test(w)) return `a redirection the hook cannot place (${w})`;
			if (w === '<') { i++; continue; }
			words.push(w);
		}
		// A quoted literal alone (PowerShell's 'text' | Out-File ...) runs nothing.
		if (!words.length || (words.length === 1 && /^['"]/.test(raw[0]))) continue;
		const [first, ...rest] = words;
		// In Bash a backslash is an escape and a quote inside a word joins its parts, so r\m runs rm and --out'put' is
		// --output: no Bash word holds either (the brief's paths use forward slashes).
		if (tool === 'Bash') { const odd = words.find((w) => /[\\'"]/.test(w)); if (odd) return `a word the hook cannot read the way Bash will (${odd})`; }
		if (/^[$&.]$|^[$&]|[('"]/.test(first) || /^\w+=/.test(first)) return `a command word the hook cannot name (${first})`;
		const cmd = base(first);
		const valued = rest.find((w) => /^-[^=:]*[=:]/.test(w) && !/^-\w$/.test(w));
		if (cmd === 'git') {
			// A glob could expand to a file named like an option (--output=x), and a quote or escape joins one: git's
			// words are plain in every shell.
			// A comma makes a PowerShell list and @ splats one, so neither is plain either.
			const unplain = rest.find((w) => /[*?[\]'"\\{}~$`,@()]/.test(w));
			if (unplain) return `a git word the hook cannot read as written (${unplain})`;
			let k = 0;
			while (k < rest.length && /^-/.test(rest[k])) { if (/^-C$/.test(rest[k])) k++; else if (!/^--no-pager$/.test(rest[k])) return `git option ${rest[k]} before the subcommand`; k++; }
			if (!GIT_READS.has(rest[k])) return `git ${rest[k] || ''} is not a read`;
			// git takes any unique start of a long option (--out is --output) and bundles short ones (-po), so both are read.
			const runs = (w) => (/^--./.test(w) && ['output', 'output-directory', 'ext-diff', 'textconv', 'open-files-in-pager'].some((o) => o.startsWith(w.slice(2).split('=')[0].toLowerCase()))) || /^-[^-]*[oO]/.test(w);
			if (rest.slice(k + 1).some(runs)) return 'a git read told to write a file or run a program';
			continue;
		}
		if (SCRATCH_WRITERS.has(cmd)) {
			if (valued) return `a flag with its value attached (${valued}); name scratch paths as plain words`;
			const paths = rest.filter((w) => !/^-/.test(w));
			if (!paths.length || paths.some((w) => !SCRATCH.test(w))) return `${cmd} names a path outside your scratch folder`;
			continue;
		}
		if (INTERPRETERS.has(cmd)) {
			const file = rest.findIndex((w) => !w.startsWith('-'));
			if (file < 0 || /^data:/i.test(rest[file]) || rest.slice(0, file).some((f) => !/^--[\w-]+$/.test(f) || CODE_FLAG.test(f))) return `${cmd} given code rather than a script file`;
			continue;
		}
		// The project's own test or script run is a script the reviewer runs, the limit named above; nothing else of npm.
		if (cmd === 'npm' && ['test', 't', 'run', 'ls'].includes(rest.find((w) => !w.startsWith('-')))) continue;
		if (!READERS.has(cmd)) return `${cmd} is not on the reviewer's read list`;
		if (cmd === 'find' && rest.some((w) => /^-(delete|exec|execdir|ok|okdir|fprint\w*|fls)$/.test(w))) return 'find told to write or run';
	}
	return '';
}

// The lead's context watch (K374 S5). The lead's own calls have no agent_id; they read the context their transcript holds
// and, once it passes the line, write the lead state record once and say so in one line. The line is the lower of 350,000
// and 75 percent of the compact window in force; the local settings file beats the project's, as use-check reads them.
const WATCH_CAP = 350000;
const GEMINI_WATCH_CAP = 360000;
const WATCH_SHARE = 0.75;
const LEAD_STATE = path.join(__dirname, '..', 'kit-tools', 'lead-state.mjs');

// The context a lead's transcript holds: the last call's input, cache read and cache creation tokens.
// The last call is at the end of the file, so only its last 512 KB is read (a long session's transcript runs to hundreds of
// MB and this runs on every lead call); a file unchanged in size since the last read here answers from memory.
const TAIL_BYTES = 512 * 1024;
const TOKENS_MEMO = new Map();
function leadTokens(file) {
	const size = fs.statSync(file).size;
	const seen = TOKENS_MEMO.get(file);
	if (seen && seen.size === size) return seen;
	const scan = leadScan(readTail(file, size));
	const rec = { size, tokens: scan.tokens, gemini: scan.gemini };
	TOKENS_MEMO.set(file, rec);
	return rec;
}

function readTail(file, size) {
	const from = Math.max(0, size - TAIL_BYTES);
	const buf = Buffer.alloc(size - from);
	const fd = fs.openSync(file, 'r');
	try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
	const lines = buf.toString('utf8').split('\n');
	// A cut start leaves half a line, which is dropped.
	return from > 0 ? lines.slice(1) : lines;
}

// Claude: the last assistant call's input, cache read and cache creation (output stays out). Gemini: prompt + candidates
// + thoughts, with the cached count not added again. A Gemini transcript uses the 360000 line.
function leadScan(lines) {
	let claude = null;
	let gemini = null;
	let sawGemini = false;
	const n = (x) => Math.max(0, Number(x) || 0);
	for (const line of lines) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object') continue;
		if (row.type === 'PLANNER_RESPONSE') {
			sawGemini = true;
			const u = row.usageMetadata && typeof row.usageMetadata === 'object' ? row.usageMetadata : null;
			if (u && (u.promptTokenCount != null || u.candidatesTokenCount != null || u.thoughtsTokenCount != null)) {
				gemini = n(u.promptTokenCount) + n(u.candidatesTokenCount) + n(u.thoughtsTokenCount);
			} else {
				const flat = n(row.input_tokens) + n(row.cache_read_tokens) + n(row.output_tokens);
				if (flat > 0) gemini = flat;
			}
		}
		const m = row.message;
		if (m && m.role === 'assistant' && m.usage) claude = m.usage;
	}
	if (sawGemini) return { tokens: gemini || 0, gemini: true };
	const tokens = claude ? ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((t, k) => t + n(claude[k]), 0) : 0;
	return { tokens, gemini: false };
}

// The top-level autoCompactWindow of the nearest .claude settings above the folder, local file first; null when none sets it.
function windowOf(cwd) {
	for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
		for (const name of ['settings.local.json', 'settings.json']) {
			let s;
			try { s = JSON.parse(fs.readFileSync(path.join(dir, '.claude', name), 'utf8')); } catch { continue; }
			if (s && Number.isInteger(s.autoCompactWindow)) return s.autoCompactWindow;
		}
		if (path.dirname(dir) === dir) return null;
	}
}

// The plan of the repo's newest plans/<folder>/lead-state.json, as the record names it; null when there is none.
function recordPlan(cwd) {
	const g = require('child_process').spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 3000, cwd: path.dirname(process.execPath) });
	if (g.status !== 0) return null;
	const top = g.stdout.trim();
	let best = null;
	let names = [];
	try { names = fs.readdirSync(path.join(top, 'plans')); } catch { return null; }
	for (const n of names) {
		const file = path.join(top, 'plans', n, 'lead-state.json');
		let mtime;
		try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
		if (!best || mtime > best.mtime) best = { file, mtime };
	}
	if (!best) return null;
	const rec = JSON.parse(fs.readFileSync(best.file, 'utf8'));
	return typeof rec.plan === 'string' ? path.join(top, rec.plan) : null;
}

// One watch answer per lead call: nothing under the line (which re-arms the crossing), nothing once this crossing is written,
// else the record is written and one note line names the context. The marker is per session id, in the temp folder.
function watch(input) {
	if (!input.transcript_path) return;
	const cwd = String(input.cwd || process.cwd());
	const rec = leadTokens(String(input.transcript_path));
	const tokens = rec.tokens;
	const window = windowOf(cwd);
	const cap = rec.gemini ? GEMINI_WATCH_CAP : WATCH_CAP;
	const line = window === null ? cap : Math.min(cap, Math.floor(WATCH_SHARE * window));
	const sid = String(input.session_id || '').replace(/[^\w.-]/g, '_');
	if (!sid) return;
	const dir = path.join(os.tmpdir(), 'kit-context-watch');
	const marker = path.join(dir, sid);
	if (tokens < line) {
		fs.rmSync(marker, { force: true });
		return;
	}
	if (fs.existsSync(marker)) return;
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(marker, '');
	const plan = recordPlan(cwd);
	if (!plan) return;
	const r = require('child_process').spawnSync(process.execPath, [LEAD_STATE, 'write', plan, '--transcript', String(input.transcript_path)], { encoding: 'utf8', timeout: 60000, windowsHide: true });
	if (r.status !== 0) {
		logOpen(input, `lead state write failed at ${tokens} tokens (exit ${r.status})`);
		return;
	}
	return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `context at ${tokens.toLocaleString('en-US')}: state record written` } };
}

// The context-rot warn (#52): one line once per state and session, telling the lead to mask old tool output. It speaks
// only from 100,000 to under 200,000 tokens: past that the rotation lines and the watch above are the ones that act.
const ROT_WARN = 100000;
const ROT_LINE = 135000;
const ROT_END = 200000;

// The rollback latch: only no file, or a small plain file saying active: false, leaves the warn on.
function maskLatched(cwd) {
	const common = commonDirFs(cwd);
	if (!common) return false;
	const file = path.join(common, 'mask52-rollback.json');
	try {
		const st = fs.lstatSync(file);
		if (!st.isFile() || st.size > 4096) return true;
		return JSON.parse(fs.readFileSync(file, 'utf8')).active !== false;
	} catch (e) {
		return !(e && e.code === 'ENOENT');
	}
}

function contextRotMeter(input) {
	if (!input.transcript_path) return;
	const sid = String(input.session_id || '').replace(/[^\w.-]/g, '_');
	if (!sid) return;
	const { tokens } = leadTokens(String(input.transcript_path));
	const dir = path.join(os.tmpdir(), 'kit-context-rot');
	const mark = (state) => path.join(dir, `${sid}.${state}`);
	// Under the line (after a compact) both warns are armed again.
	if (tokens < ROT_WARN) {
		for (const state of ['warn', 'rot']) fs.rmSync(mark(state), { force: true });
		return;
	}
	const state = tokens >= ROT_LINE ? 'rot' : 'warn';
	if (tokens >= ROT_END || fs.existsSync(mark(state)) || maskLatched(String(input.cwd || process.cwd()))) return;
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(mark(state), '');
	return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: clip(`context ${tokens.toLocaleString('en-US')} (${state}): mask old tool output, keep error tails`) } };
}

function commonDirFs(startDir) {
	for (let dir = path.resolve(String(startDir || process.cwd())); ; dir = path.dirname(dir)) {
		const dotGit = path.join(dir, '.git');
		try {
			const st = fs.statSync(dotGit);
			if (st.isDirectory()) return dotGit;
			if (st.isFile()) {
				const raw = fs.readFileSync(dotGit, 'utf8');
				const m = /^gitdir:\s*(.+)$/mi.exec(raw);
				if (m) {
					const gitDir = path.resolve(dir, m[1].trim());
					try {
						const c = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
						if (c) return path.resolve(gitDir, c);
					} catch { /* normal non-worktree gitdir */ }
					return gitDir;
				}
			}
		} catch { /* walk up */ }
		if (path.dirname(dir) === dir) return null;
	}
}

// Hardened lock acquisition via lock-core.cjs (nested Try-1/Try-2 wait budget, symlink deny, v2 lease metadata).
function withKneeEventsLock(common, fn) {
	const lockPath = path.join(common, 'kit-events.lock');
	if (isSymlinkPath(lockPath)) return { symlink: lockPath };
	const lc = loadLockCore();
	const budget = budgetsFor();
	const waitMs = hasInversion(budget) ? 3500 : budget.try1.innerMs;
	if (lc && typeof lc.withLock === 'function') {
		try {
			const val = lc.withLock({ common, name: 'kit-events.lock', kind: 'events', waitMs }, fn);
			return { ok: true, value: val };
		} catch (e) {
			if (e && e.hookFault) return { symlink: lockPath };
			if (e && e.code === 'LOCK_HELD') return null;
			throw e;
		}
	}
	return null;
}

// The first folder at or above cwd that holds a .git file or folder (the worktree top); cwd itself when none does.
function worktreeTop(cwd) {
	let dir = path.resolve(cwd);
	for (;;) {
		try { fs.lstatSync(path.join(dir, '.git')); return dir; } catch { /* keep walking */ }
		const up = path.dirname(dir);
		if (up === dir) return path.resolve(cwd);
		dir = up;
	}
}

// Live caller wiring into drift-tripwire.mjs: observe-only during golden-line soak, deny on stale SHA when enforced.
function evaluateDriftTripwire(input, { commonDir = null, rootDir = null, mode = 'observe', tablePath = null } = {}) {
	const drift = loadDrift();
	if (!drift || typeof drift.DriftTripwireGuard !== 'function') return { allow: true, skipped: true };
	const cwd = String((input && input.cwd) || rootDir || process.cwd());
	const common = commonDir || commonDirFs(cwd);
	// The worktree top holds the files the guard reads; the common dir (shared by every worktree) only holds the table and log.
	const root = rootDir || worktreeTop(cwd);
	const candidates = tablePath ? [tablePath] : [
		...(common ? [path.join(common, 'INVARIANT_TABLE.json')] : []),
		path.join(root, '.kit', 'INVARIANT_TABLE.json'),
	];
	const found = candidates.find((p) => { try { return Boolean(fs.lstatSync(p)); } catch { return false; } });
	if (!found) return { allow: true, skipped: true };
	const table = drift.readInvariantTable(found);
	const guard = new drift.DriftTripwireGuard({ mode, table, rootDir: root });
	const ti = (input && input.tool_input) || {};
	const filePath = String(ti.file_path || ti.path || ti.Path || '');
	if (!filePath) return { allow: true, skipped: true };
	const res = guard.evaluateToolCall({ toolName: String((input && input.tool_name) || 'Read'), filePath, turn: Number(input && input.turn) || 0 });
	if (common && (res.staleSha || res.dupRead || res.rotate)) {
		try {
			const obsFile = path.join(common, 'kit-drift-observations.jsonl');
			if (!isSymlinkPath(obsFile)) {
				fs.appendFileSync(obsFile, `${JSON.stringify({ at: new Date().toISOString(), mode, path: filePath, staleSha: res.staleSha, dupRead: res.dupRead, rotate: res.rotate })}\n`, 'utf8');
			}
		} catch { /* observe log is best-effort */ }
	}
	return res;
}

// Opt-in advisory lead self-handoff honoring contextLimits.lead (250,000) without ever hard-blocking.
function leadHandoffCheck(input) {
	if (!input || !input.transcript_path) return null;
	const optIn = input.lead_handoff === true || process.env.KIT_LEAD_HANDOFF === '1';
	if (!optIn) return null;
	const lh = loadLeadHandoff();
	if (!lh || typeof lh.evaluateLeadHandoff !== 'function') return null;
	const cwd = String(input.cwd || process.cwd());
	const common = commonDirFs(cwd);
	const repoRoot = common ? path.dirname(common) : cwd;
	const warm = loadWarm();
	const leadCap = Number((warm && warm.CONTEXT_LIMITS && warm.CONTEXT_LIMITS.lead) || 250000);
	const res = lh.evaluateLeadHandoff({ repoRoot, transcriptPath: String(input.transcript_path), cap: leadCap, optIn: true });
	if (!res || !res.advisory || !res.additionalContext) return null;
	return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: res.additionalContext } };
}

function isSymlinkPath(p) {
	try { return fs.lstatSync(p).isSymbolicLink(); }
	catch (e) { if (e && e.code === 'ENOENT') return false; throw e; }
}

function logCtxKnee(input, role, tokens, limit, fence) {
	const common = commonDirFs(String(input.cwd || process.cwd()));
	if (!common) return;
	const cleanRole = String(role || 'worker').replace(/[\r\n]+/g, ' ').trim().slice(0, 32) || 'worker';
	const row = {
		kind: 'ctx-knee',
		ev: 'ctx-knee',
		at: new Date().toISOString(),
		role: cleanRole,
		tokens: Math.trunc(Number(tokens) || 0),
		limit: Math.trunc(Number(limit) || 0),
		pct: Math.trunc(Number(fence.pct) || 0),
		msg: String(fence.msg || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160),
	};
	while (Buffer.byteLength(`${JSON.stringify(row)}\n`, 'utf8') > 512 && row.msg.length > 0) {
		row.msg = row.msg.slice(0, Math.max(0, row.msg.length - 8));
	}
	const eventsFile = path.join(common, 'kit-events.jsonl');
	const lockFile = path.join(common, 'kit-events.lock');
	if (isSymlinkPath(eventsFile) || isSymlinkPath(lockFile)) {
		logOpen(input, 'refusing symlinked kit-events path');
		return;
	}
	const res = withKneeEventsLock(common, () => {
		if (isSymlinkPath(eventsFile)) return false;
		fs.appendFileSync(eventsFile, `${JSON.stringify(row)}\n`, 'utf8');
		return true;
	});
	if (res && (res.symlink || res.value === false)) logOpen(input, 'refusing symlinked kit-events path');
}

// A child's id, from either field the hosts use: Claude Code's agent_id or the adapter's agentId.
const agentIdOf = (input) => String((input && (input.agent_id || input.agentId)) || '');

function claudeSubagentFile(input) {
	if (!input.transcript_path) return null;
	const sub = path.join(String(input.transcript_path).replace(/\.jsonl$/, ''), 'subagents', `agent-${agentIdOf(input)}.jsonl`);
	return fs.existsSync(sub) ? sub : null;
}

// Resolve a subagent's own transcript for live context metering: Claude subagents read ONLY subagents/agent-<id>.jsonl
// and never fall back to the Lead transcript; non-Claude providers (Gemini JSONL, Grok folders/signals/usage) fall back
// when their non-Claude source is passed in transcript_path. Missing Claude subagent files log once to kit-guard-open.log.
function resolveKneeSource(input, warm) {
	if (!input.transcript_path) return { source: null, loggedOpen: false };
	const sub = claudeSubagentFile(input);
	if (sub) return { source: sub, loggedOpen: false };
	const tp = String(input.transcript_path);
	if (!fs.existsSync(tp)) {
		logOpen(input, `missing subagent transcript for ${(agentIdOf(input) || 'subagent')}`);
		return { source: null, loggedOpen: true };
	}
	let st;
	try { st = fs.statSync(tp); }
	catch (e) { logOpen(input, e); return { source: null, loggedOpen: true }; }
	const baseName = path.basename(tp).toLowerCase();
	if (st.isDirectory() || baseName === 'signals.json' || baseName === 'usage.json') {
		return { source: tp, loggedOpen: false };
	}
	if (!warm || typeof warm.liveContextMeter !== 'function') {
		return { source: null, loggedOpen: false };
	}
	let probed;
	try { probed = warm.liveContextMeter(tp); }
	catch (e) { logOpen(input, e); return { source: null, loggedOpen: true }; }
	if (probed && probed.provider && probed.provider !== 'claude') {
		return { source: tp, meterRes: probed, loggedOpen: false };
	}
	logOpen(input, `missing Claude subagent transcript for ${(agentIdOf(input) || 'subagent')}; Lead fallback refused`);
	return { source: null, loggedOpen: true };
}

function kneeFenceCheck(input, type) {
	if (!input.transcript_path) return { knee: null, loggedOpen: false };
	const warm = loadWarm();
	const resolved = resolveKneeSource(input, warm);
	if (!resolved.source || !warm || typeof warm.liveContextMeter !== 'function' || typeof warm.evaluateKneeFence !== 'function') {
		return { knee: null, loggedOpen: resolved.loggedOpen };
	}
	let meterRes = resolved.meterRes;
	if (!meterRes) {
		try { meterRes = warm.liveContextMeter(resolved.source); }
		catch (e) { logOpen(input, e); return { knee: null, loggedOpen: true }; }
	}
	const isReviewer = /(^|:)reviewer$/i.test(type);
	const isChecker = /(^|:)checker$/i.test(type);
	const limits = warm.CONTEXT_LIMITS || {};
	const warmLaneLimits = warm.WARM_LANE_LIMITS || {};
	const limit = Number(isReviewer
		? (limits.reviewerCloseout || 315000)
		: isChecker
			? (warmLaneLimits.checkerCap || CHECKER_CONTEXT_CAP)
			: Math.min(warmLaneLimits.workerCap || 110000, limits.worker || warmLaneLimits.workerCap || 110000));
	const fence = warm.evaluateKneeFence({ tokens: meterRes.tokens, limit, tool_name: input.tool_name, tool_input: input.tool_input });
	if (fence.decision === 'deny') {
		const role = type.includes(':') ? type.split(':').pop().toLowerCase() : (type.toLowerCase() || 'worker');
		try { logCtxKnee(input, role, meterRes.tokens, limit, fence); } catch (e) { logOpen(input, e); }
		return { knee: { deny: deny(`Context limit reached (${fence.pct}% of ${limit.toLocaleString('en-US')}): ${fence.msg}`) }, loggedOpen: resolved.loggedOpen };
	}
	if (fence.decision === 'warn' && fence.msg) return { knee: { warn: fence.msg }, loggedOpen: resolved.loggedOpen };
	return { knee: null, loggedOpen: resolved.loggedOpen };
}

// A subagent's call carries its own agent id. A session started with --agent has a role name and no id: it is the lead.
function isSubagentInput(input) {
	if (!input || typeof input !== 'object') return false;
	return [input.agent_id, input.agentId].some((v) => typeof v === 'string' && v !== '');
}

function check(input) {
	if (!isSubagentInput(input)) return watch(input) || leadHandoffCheck(input) || contextRotMeter(input);
	if (input.tool_name === 'SubagentHandback') return;
	const t = input.tool_input || {};
	const type = String(input.agent_type || '');
	const shell = input.tool_name === 'Bash' || input.tool_name === 'PowerShell';
	// E27: the owner's yes and a resume are the owner's alone; an agent the lead started never logs one. Read in the
	// command's own text, a slip net: a spelling built at run time is the limit the guards already name.
	if (shell && /approve\.mjs/i.test(String(t.command || '')) && /--owner-yes|--resume|--owner-setup/i.test(String(t.command || ''))) {
		return deny('The owner\'s yes, a resume and naming the owner are the owner\'s: no agent logs one. Hand the owner\'s words back to the lead in your report.');
	}
	if (input.tool_name === 'REPL') {
		return deny('Subagents do not run REPL; use Read, Grep, Glob, or foreground shell commands so each step stays visible.');
	}
	// External MCP calls (outside t3-code's own orchestration tools, exact case-sensitive prefix) waiting past 5 minutes idle cache.
	if (/^mcp__(?!t3-code__)/.test(String(input.tool_name || '')) && Math.max(Number(t.timeout) || 0, Number(t.timeoutMs) || 0) > IDLE_MS) {
		return deny('A subagent runs no external MCP wait past 5 minutes: an idle agent has its whole context written to cache again. Poll in shorter steps or return what you found.');
	}
	// N1: a checker reads like a reviewer, so it waits on nothing past 5 minutes; a builder's own test run may be long,
	// but a background run or a monitor leaves it idle while its cache expires. Neither has a call cap.
	if (/(^|:)checker$/i.test(type) && (input.tool_name === 'Monitor' || (shell && (t.run_in_background || Number(t.timeout) > IDLE_MS)))) {
		return deny('A checker runs nothing that waits past 5 minutes (a background run, a monitor, a longer timeout): an idle agent has its whole context written to cache again. Run a targeted check instead; CI runs the full suite.');
	}
	if (/(^|:)builder$/i.test(type) && (input.tool_name === 'Monitor' || (shell && t.run_in_background))) {
		return deny('A builder runs its checks in the foreground: a background run or a monitor leaves it idle while its cache expires. Run the targeted tests and wait for them.');
	}
	const { knee, loggedOpen } = kneeFenceCheck(input, type);
	if (knee && knee.deny) return knee.deny;
	if (/^(?:Read|Edit|Write|MultiEdit)$/i.test(String(input.tool_name || '')) && input.cwd) {
		try {
			const driftRes = evaluateDriftTripwire(input, { mode: 'observe' });
			if (driftRes && driftRes.allow === false) return deny(clip(driftRes.reason || 'Stale invariant SHA detected.'));
		} catch (e) { logOpen(input, e); }
	}
	if (!/(^|:)reviewer$/i.test(type)) {
		let workerHeld = null;
		try { workerHeld = roleMeter(input, type, loggedOpen); } catch (e) { logOpen(input, e); }
		if (workerHeld && workerHeld.hookSpecificOutput) return workerHeld;
		const roleWarn = workerHeld && workerHeld._roleWarn ? workerHeld._roleWarn : '';
		const kneeWarn = knee && knee.warn ? knee.warn : '';
		const merged = [kneeWarn, roleWarn].filter(Boolean).join(' | ');
		if (merged) return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: merged } };
		return;
	}
	// K151 (build 20): the cap and the ceiling answer before any other hold. Build 19's role 1 ran to 1,072,274 against
	// 749,524: the fence answered six calls first, each a whole context read, and told it to use Read, so it went on. A
	// meter that cannot read its transcript lets the call through and writes why in the git folder's log.
	let held = null;
	try { held = meter(input); } catch (e) { if (!loggedOpen) logOpen(input, e); }
	if (held) return held;
	if (input.tool_name === 'Read' && t.offset === undefined && t.limit === undefined) {
		let size = 0;
		try { size = fs.statSync(String(t.file_path)).size; } catch { /* Read reports a missing file itself */ }
		if (size > LARGE_READ) return deny(`${path.basename(String(t.file_path))} is ${Math.round(size / 1024)} KB, over the 40 KB a reviewer reads whole: read the lines you need with offset and limit, or Grep for them first. Your brief's diff names what changed.`);
	}
	if (input.tool_name === 'Monitor' || ((input.tool_name === 'Bash' || input.tool_name === 'PowerShell') && (t.run_in_background || Number(t.timeout) > IDLE_MS))) {
		return deny('A reviewer runs nothing that waits past 5 minutes (a background run, a monitor, a longer timeout): an idle reviewer has its whole context written to cache again. Run a targeted check instead; CI runs the full suite.');
	}
	const fault = (input.tool_name === 'Bash' || input.tool_name === 'PowerShell') ? fenceFault(t.command, input.tool_name) : '';
	if (fault) {
		return deny(`A reviewer's shell runs reads, and writes only in its scratch folder (the Scratch line of your brief); this line has ${fault}. Read with the Read or Grep tool instead, or name your scratch folder in full as the only path.`);
	}
}

function readCalls(file, input) {
	// Each message id once, at its last line (streaming writes one line per content block), in the order calls began.
	const calls = new Map();
	let briefText = null;
	// Only the brief, the first user message, sets the cap and ceiling: a later one is a tool's answer and may hold any text (F37).
	let brief = true;
	const open = new Map();
	const all = fs.readFileSync(file, 'utf8').split('\n');
	for (let lineIdx = 0; lineIdx < all.length; lineIdx++) {
		const line = all[lineIdx];
		if (!line.trim()) continue;
		let m;
		try { m = JSON.parse(line).message; } catch { continue; }
		if (!m) continue;
		if (brief && m.role === 'user') {
			brief = false;
			// The brief's own text, with its line breaks: its JSON has none, so a ceiling line could not be told from a
			// ceiling the role's question quotes.
			briefText = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : JSON.stringify(m.content);
		}
		// A call with no message id still spent: it is keyed by its line, so it counts toward the calls and the dollars.
		if (m.role === 'assistant' && m.usage) {
			const key = m.id || `anon:${lineIdx}`;
			calls.set(key, { ...m.usage, model: m.model });
			for (const b of Array.isArray(m.content) ? m.content : []) if (b && b.type === 'tool_use') open.set(b.id, key);
		}
		if (m.role === 'user' && Array.isArray(m.content)) for (const b of m.content) if (b && b.type === 'tool_result') open.delete(b.tool_use_id);
	}
	// The message making this call may be written before the hook runs or after it (the build 11 sweep: a race). A
	// call still waiting on its answer is this one, so it is left out and the count is always the calls before it.
	if (open.has(String(input.tool_use_id || ''))) calls.delete(open.get(String(input.tool_use_id)));
	else if ([...open.values()].includes([...calls.keys()].pop())) calls.delete([...calls.keys()].pop());
	return { briefText, calls };
}

// A Gemini planner transcript is capped at 60 calls and $1, not the Claude role table.
function geminiRoleCalls(file) {
	const calls = [];
	let saw = false;
	for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || row.type !== 'PLANNER_RESPONSE') continue;
		saw = true;
		const u = row.usageMetadata && typeof row.usageMetadata === 'object' ? row.usageMetadata : null;
		const n = (x) => Math.max(0, Number(x) || 0);
		// A row with no usage token fields carries its counts flat (input_tokens, cache_read_tokens, output_tokens), the
		// shape warm.mjs reads too: billed as written, so a flat row never bills $0.
		const meta = u && ['promptTokenCount', 'cachedContentTokenCount', 'toolUsePromptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount'].some((k) => u[k] != null);
		if (!meta) {
			calls.push({ input_tokens: n(row.input_tokens), cache_read_input_tokens: n(row.cache_read_tokens), output_tokens: n(row.output_tokens), model: row.model || '' });
			continue;
		}
		const prompt = n(u.promptTokenCount);
		const cached = Math.max(0, Number(u.cachedContentTokenCount) || 0);
		// Tool-use prompt tokens are counted apart from promptTokenCount and billed as input.
		const input_tokens = Math.max(0, prompt - cached) + n(u.toolUsePromptTokenCount);
		const output_tokens = n(u.candidatesTokenCount) + n(u.thoughtsTokenCount);
		calls.push({ input_tokens, cache_read_input_tokens: cached, output_tokens, model: row.model || '' });
	}
	return saw ? calls : null;
}

// The Gemini hold on a transcript: { held } (a refusal or null) when it is a Gemini planner's transcript, else null.
function geminiHold(tp, roleName, callCap, dollarCap) {
	if (!fs.existsSync(tp) || fs.statSync(tp).isDirectory()) return null;
	const gemini = geminiRoleCalls(tp);
	if (!gemini) return null;
	if (gemini.length >= callCap) return { held: deny(clip(`Role call ceiling reached for ${roleLabel(roleName)} (${gemini.length} of ${callCap} calls). hand in your report.`)) };
	const spent = gemini.reduce((t, u) => t + dollars(u, priceModel(u.model)), 0);
	if (spent >= dollarCap) return { held: deny(`Dollar ceiling reached ($${spent.toFixed(2)} of $${dollarCap.toFixed(2)}). hand in your report.`) };
	return { held: null };
}

function roleMeter(input, type, alreadyLoggedOpen = false) {
	const roleName = type.includes(':') ? type.split(':').pop().toLowerCase() : type.toLowerCase();
	const lim = limitOf(roleName);
	if (!input.transcript_path) return null;
	const tp = String(input.transcript_path);
	// A Gemini role is held at 60 calls and $1, or at its own role's limits when they are lower (explore, researcher).
	const gemini = geminiHold(tp, roleName, Math.min(60, lim.calls), Math.min(1, lim.dollars));
	if (gemini) return gemini.held;
	const file = claudeSubagentFile(input);
	if (!file || !fs.statSync(file).isFile()) {
		if (!alreadyLoggedOpen && fs.existsSync(String(input.transcript_path)) && !fs.statSync(String(input.transcript_path)).isDirectory()) {
			// Only log if warm did not already log for this missing Claude subagent transcript.
			logOpen(input, `missing Claude subagent transcript for ${(agentIdOf(input) || 'subagent')}`);
		}
		return null;
	}
	const { calls } = readCalls(file, input);
	if (calls.size >= lim.calls) {
		try { emitC5SubagentCapsShadow({ source: 'role-cap', role: roleName, calls: calls.size, limCalls: lim.calls, wouldDeny: true, ok: true, canary: false }); } catch { /* fail-open */ }
		return deny(clip(`Role call ceiling reached for ${roleLabel(roleName)} (${calls.size} of ${lim.calls} calls). Only SubagentHandback still works: hand back your findings now.`));
	}
	const spent = [...calls.values()].reduce((t, u) => t + dollars(u, priceModel(u.model)), 0);
	if (spent >= lim.dollars) {
		try { emitC5SubagentCapsShadow({ source: 'role-cap', role: roleName, calls: calls.size, limCalls: lim.calls, spent, limDollars: lim.dollars, wouldDeny: true, ok: true, canary: false }); } catch { /* fail-open */ }
		return deny(clip(`Role dollar ceiling reached for ${roleLabel(roleName)} ($${spent.toFixed(2)} of $${lim.dollars.toFixed(2)}). Only SubagentHandback still works: hand back your findings now.`));
	}
	// Role >=85% advisory signal: silent observe by default (0 B allow stdout); opt-in advisory mode emits 1-shot warn.
	const callPct = lim.calls > 0 ? Math.floor((calls.size * 100) / lim.calls) : 0;
	const dollarPct = lim.dollars > 0 ? Math.floor((spent * 100) / lim.dollars) : 0;
	const maxPct = Math.max(callPct, dollarPct);
	if (maxPct >= 85) {
		const activePhase = input._harnessSignalsPhase === 2 || String(process.env.KIT_HARNESS_SIGNALS_PHASE || '') === '2' ? 2 : 1;
		try { emitHarnessSignalsShadow({ source: 'call-cap', role: roleName, pct: maxPct, phase: activePhase, wouldWarn: true, ok: true, canary: false }); } catch { /* fail-open */ }
		if (activePhase === 2) {
			const common = input.cwd ? commonDirFs(String(input.cwd)) : null;
			const latch = common ? readHarnessSignalsRollback(common) : { active: false };
			if (latch.hookFault) logOpen(input, `harness-signals-rollback fault: ${latch.reason}`);
			if (!latch.active) {
				const sid = String(input.session_id || 's').replace(/[^\w.-]/g, '_');
				const aid = agentIdOf(input).replace(/[^\w.-]/g, '_') || 'agent';
				const dir = typeof input._signalStateDir === 'string' && input._signalStateDir ? input._signalStateDir : path.join(os.tmpdir(), 'kit-harness-signals');
				const marker = path.join(dir, `role-${sid}-${aid}.mark`);
				try {
					if (!isSymlinkPath(dir)) {
						fs.mkdirSync(dir, { recursive: true });
						if (!isSymlinkPath(marker)) {
							fs.writeFileSync(marker, '1\n', { flag: 'wx' });
							return { _roleWarn: clip(`Role budget at ${maxPct}% for ${roleLabel(roleName)} (${calls.size}/${lim.calls} calls, $${spent.toFixed(2)}/$${lim.dollars.toFixed(2)}): wrap up soon.`) };
						}
					}
				} catch (e) {
					if (!e || e.code !== 'EEXIST') logOpen(input, e);
				}
			}
		}
	}
	if (calls.size === 1 || maxPct >= 50) {
		try { emitC5SubagentCapsShadow({ source: 'role-cap', role: roleName, calls: calls.size, limCalls: lim.calls, spent, limDollars: lim.dollars, wouldDeny: false, ok: true, canary: false }); } catch { /* fail-open */ }
	}
	return null;
}

// The cap and the ceiling, from the reviewer's own transcript: a refusal, or nothing.
function meter(input) {
	const file = path.join(String(input.transcript_path).replace(/\.jsonl$/, ''), 'subagents', `agent-${agentIdOf(input)}.jsonl`);
	// A Gemini reviewer writes no Claude subagent transcript (or one with no Claude usage rows): its own planner rows are
	// metered at 60 calls and $1, so it never runs unmetered.
	const claude = fs.existsSync(file) ? readCalls(file, input) : null;
	if (!claude || claude.calls.size === 0) {
		const gemini = geminiHold(String(input.transcript_path), 'reviewer', 60, 1);
		if (gemini) return gemini.held;
	}
	const { briefText, calls } = claude || readCalls(file, input);
	let cap = null;
	let ceiling = null;
	let inDollars = false;
	let twoCeilings = false;
	if (briefText !== null) {
		const x = briefText.match(/Call cap: (\d+)/);
		if (x) cap = Number(x[1]);
		// A ceiling line starts with its label (as the sweep guard reads it); a brief with no line that starts so
		// (one written on a single line) is read wherever the words are.
		const own = /^(?:Token|Dollar) ceiling:/m.test(briefText);
		const at = (re, flags = '') => briefText.match(new RegExp(`${own ? '^' : ''}${re}`, own ? `m${flags}` : flags));
		const t = at('Token ceiling: (\\d+)');
		if (t) ceiling = Number(t[1]);
		// K182 (build 22): a brief from approve.mjs 1.48.0 on carries its ceiling in list-price dollars.
		const d = at('Dollar ceiling: \\$(\\d+(?:\\.\\d+)?)');
		if (d) { ceiling = Number(d[1]); inDollars = true; }
		// The commit security review: two ceiling lines could be read either way, so neither is.
		twoCeilings = (at('(Token|Dollar) ceiling:', 'g') || []).length > 1;
	}
	// The build 20 sweep: a brief with no cap or no ceiling line is a meter that cannot stop the reviewer, so it is logged
	// as a fail-open and the sweep's outcome names the role.
	if (cap === null || ceiling === null) logOpen(input, `no ${cap === null ? 'Call cap' : 'ceiling (Dollar or Token)'} line in the brief`);
	// The transcript holds the calls before this one, and this one is spent already: refused, it still counts, and the
	// report is one call more (build 11: the 1.36.0 and 1.36.1 sweeps each ran a stopped role two calls past its stop).
	// So the cap's last two calls are this refused one and the report.
	if (cap !== null && calls.size >= cap - 2) return deny(`Call cap reached (${calls.size} of ${cap}). hand in your report.`);
	// The token ceiling (M22 C): every call re-reads the context, so the next call costs about what the last one did.
	// Allowed, this call is followed by one more and the report; refused, by the report alone. The reviewer is stopped
	// while all three still fit, so its report lands under the ceiling.
	if (twoCeilings) return deny('Your brief carries more than one ceiling line, so no ceiling can be read from it. Only your hand-back still works: hand in your report now, and tell the lead the brief was not the one approve.mjs wrote.');
	if (ceiling === null) return;
	// K182: in dollars, each call at its own model's list price (an unknown model at the dearest), and the report's room
	// as 5,000 output tokens at the last call's model.
	if (inDollars) {
		const spend = [...calls.values()].map((u) => dollars(u, priceModel(u.model)));
		const used = spend.reduce((t, x) => t + x, 0);
		const dearest = spend.length ? Math.max(...spend) : 0;
		const lastCall = calls.size ? [...calls.values()].pop() : {};
		const model = priceModel(lastCall.model || '');
		// The next call can cost as much as the dearest so far, and a second one of that cost is kept back too. The
		// report is one more call: its output (reportDollars) and its input, the last call's whole context re-read at
		// the cache-read price of the last call's model.
		const context = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((t, k) => t + (Number(lastCall[k]) || 0), 0);
		const reserve = 2 * dearest + reportDollars(model) + (context * price(model).cacheRead) / 1e6;
		// An unknown model is priced at the dearest, which the reserve follows; the row says so, once per evaluation.
		const unknown = [...calls.values()].find((u) => !price(priceModel(u.model)).known);
		if (unknown) logOpen(input, `model ${String(unknown.model || 'none')} is not in the price table: priced at the dearest`);
		const usd = (x) => `$${x.toFixed(2)}`;
		if (used + reserve >= ceiling) return deny(`Dollar ceiling reached (${usd(used)} of ${usd(ceiling)}). hand in your report.`);
		return;
	}
	const size = (u) => ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'].reduce((t, k) => t + (Number(u[k]) || 0), 0);
	const used = [...calls.values()].reduce((t, u) => t + size(u), 0);
	const sizes = [...calls.values()].map(size);
	const last = sizes.length ? sizes[sizes.length - 1] : 0;
	const prev = sizes.length > 1 ? sizes[sizes.length - 2] : last;
	// The context grows each call, so the next three each cost more than the last did (the build 11 sweep: a role read
	// a large file and passed the ceiling). The reserve adds that growth twice over for each, and room for the report.
	const reserve = 3 * last + 6 * Math.max(0, last - prev) + 5000;
	const n = (x) => x.toLocaleString('en-US');
	if (used + reserve >= ceiling) return deny(`Token ceiling reached (${n(used)} of ${n(ceiling)}): more work would take your report past it. Only your hand-back still works: hand in your report now, with what you did not get to as "not checked".`);
}

// One line per fail-open, the cause and never the content, so a gap shows in the sweep's outcome (K151).
function logOpen(input, e) {
	try {
		// git with the repo's fsmonitor off, from Node's own folder, as the other guards run it (the build 20 sweep).
		const r = require('child_process').spawnSync('git', ['-C', String(input.cwd || process.cwd()), '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 3000, cwd: path.dirname(process.execPath) });
		if (r.status === 0) fs.appendFileSync(path.join(r.stdout.trim(), 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'call-cap', agent: agentIdOf(input), cause: String((e && e.code) || (e && e.message) || e).slice(0, 120) })}\n`);
	} catch { /* nothing more to do */ }
}
// The subagent's own spend, booked under a hash of its own transcript's path (event-log.mjs recordSubagentSpend). Only the
// subagent's file is read, never the Claude lead's transcript_path: a Claude subagent's own file is agent-<id>.jsonl beside
// it, a Gemini planner's transcript is its transcript_path itself (sniffed by its first bytes, never read whole as a lead's).
// flush books a tail under $0.05 too (the Stop event); the answer says why nothing was booked, and a call that cannot book
// never stops the agent.
function flushSpend(input, { flush = false, fallbackEventLog = '' } = {}) {
	if (!isSubagentInput(input)) return { skipped: 'lead' };
	if (!input.cwd) return { skipped: 'no-cwd' };
	const id = String(input.agent_id || input.agentId);
	const agent = { ...input, agent_id: id };
	let tx = null;
	let spent = 0;
	const sub = claudeSubagentFile(agent);
	if (sub && fs.statSync(sub).isFile()) {
		tx = sub;
		spent = [...readCalls(sub, { ...agent, tool_use_id: '' }).calls.values()].reduce((t, u) => t + dollars(u, priceModel(u.model)), 0);
	} else {
		const tp = String(input.transcript_path || '');
		const isGeminiCaller = Boolean(input.agentId || input.agentRole || process.env.KIT_AGENT_ROLE);
		const isClaudeLeadUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i.test(path.basename(tp));
		let gemini = null;
		try {
			if (tp && (!isClaudeLeadUuid || isGeminiCaller) && fs.statSync(tp).isFile()) {
				// The first planner row can sit past a long first line (a system prompt row), so up to 64 KB and the first
				// few lines are sniffed, never the whole file.
				const fd = fs.openSync(tp, 'r');
				const head = Buffer.alloc(64 * 1024);
				let got = 0;
				try { got = fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
				const firstLines = head.subarray(0, got).toString('utf8').split('\n').slice(0, 8);
				if (firstLines.some((l) => /^\s*\{.*"type"\s*:\s*"PLANNER_RESPONSE"/.test(l))) gemini = geminiRoleCalls(tp);
			}
		} catch { /* no readable transcript */ }
		if (!gemini) return { skipped: 'no-transcript' };
		tx = tp;
		spent = gemini.reduce((t, u) => t + dollars(u, priceModel(u.model)), 0);
	}
	const common = commonDirFs(String(input.cwd));
	if (!common) return { skipped: 'no-repo' };
	let log;
	try {
		log = require('../kit-tools/event-log.mjs');
	} catch (e) {
		if (fallbackEventLog && fs.existsSync(fallbackEventLog)) {
			try { log = require(fallbackEventLog); } catch (e2) { logOpen(agent, e2); return { skipped: 'no-event-log' }; }
		} else {
			logOpen(agent, e);
			return { skipped: 'no-event-log' };
		}
	}
	const booked = log.recordSubagentSpend(common, { tx, usd: spent, source: 'sub', flush });
	try { emitC5SubagentCapsShadow({ source: 'flush', role: String(input.agentRole || process.env.KIT_AGENT_ROLE || 'subagent'), spent, wouldDeny: false, ok: true, canary: false }); } catch { /* fail-open */ }
	return booked;
}

// Anything unexpected lets the call through, except a crash on an agent's call: that one answers by the hook's tier
// (high, so a deny) through hook-error.cjs (K375 S1F1). The main session's context watch is small, so its crash passes.
// With the helper missing the agent's call is refused with its own row, as guard.cjs refuses a failed hook then.
const safeCheck = (input) => {
	// The spend flush rides on a subagent's call when its folder is named; a flush that fails never changes the answer.
	if (isSubagentInput(input) && input.cwd) { try { flushSpend(input); } catch (e) { logOpen(input, e); } }
	try { return check(input) || null; } catch (e) {
		if (!isSubagentInput(input)) { logOpen(input || {}, e); return null; }
		try { return require('./hook-error.cjs').onError('call-cap', e, String(input.cwd || process.cwd()), input); } catch (helperError) {
			logOpen(input, helperError);
			return deny('hook error: lead review: hook-error.cjs is missing');
		}
	}
};
if (require.main === module) {
	let out = null;
	try { out = safeCheck(JSON.parse(fs.readFileSync(0, 'utf8') || '{}')); } catch { /* lets it through */ }
	if (out) process.stdout.write(JSON.stringify(out));
}

module.exports = { check: safeCheck, isSubagentInput, flushSpend, contextRotMeter, budgetsFor, hasInversion, readHarnessSignalsRollback, evaluateDriftTripwire, HARNESS_SIGNALS_SHADOW_BASENAME, C5_SUBAGENT_CAPS_SHADOW_BASENAME, emitHarnessSignalsShadow, emitC5SubagentCapsShadow };
