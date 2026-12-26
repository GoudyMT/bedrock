// Mechanical snag gate (zero external deps): atomic <commonDir>/kit-hook-snag.json latch,
// fail-closed lstatSync validation (hookFault exit 2), Layer 2a command detection, Layer 2b
// cross-worktree push matching (branch, headSha, or treeSha), owner-yes nonce waiver, and
// deterministic <= 600 B ASCII Owner Escalation Card. Rollback via kit.config.json snagGate.mode="shadow".
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// #214 U7: the owner's-terminal test below reads the tool markers only (never sessionMarkers, so an owner pop-up push from a
// Claude session, with its session id set, is never held on a recorded snag). This list is the core floor; agent-markers.json
// can only add to it. A registry that is a link, not a plain file, unreadable or not valid JSON fails closed (the push is
// held with exit 2); an absent one (a lone copy of this file) leaves the floor, which is never ownerTerminal.
const TOOL_FLOOR = ['AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT'];
function toolMarkerNames() {
	const fail = (file, why) => new Error(`agent-markers.json cannot be trusted (${why}): ${file}`);
	const near = path.join(__dirname, 'agent-markers.json');
	const repoRoot = path.resolve(__dirname, '..', '..');
	const candidates = fs.existsSync(path.join(repoRoot, 'scripts', 'kit.mjs')) ? [near, path.join(repoRoot, 'user', 'kit-tools', 'agent-markers.json')] : [near];
	for (const file of candidates) {
		let st;
		try { st = fs.lstatSync(file); } catch (e) { if (e && e.code === 'ENOENT') continue; throw fail(file, `stat ${e && e.code}`); }
		if (st.isSymbolicLink() || !st.isFile()) throw fail(file, 'not a plain file');
		if (st.size > 4096) throw fail(file, 'too large');
		let doc;
		let fd = null;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			doc = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw fail(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw fail(file, 'not an object');
		for (const k of ['toolMarkers', 'sessionMarkers', 'ciMarkers']) {
			if (!Array.isArray(doc[k]) || doc[k].length > 64 || !doc[k].every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n))) throw fail(file, `bad ${k}`);
		}
		return [...new Set([...TOOL_FLOOR, ...doc.toolMarkers])];
	}
	return TOOL_FLOOR;
}

const SNAG_FILE = 'kit-hook-snag.json';
const SNAG_MAX_BYTES = 4096;
const CARD_MAX_BYTES = 600;
const SNAG_SHADOW_BASENAME = 'shadow-evt-0453-snag-gate.jsonl';
const SNAG_SHADOW_ROW_MAX = 400;
const SNAG_SHADOW_CONFIG = Object.freeze({
	basename: SNAG_SHADOW_BASENAME,
	rollbackLatchPath: null,
	maxBytes: SNAG_SHADOW_ROW_MAX,
});
const SHADOW_SECRET_PATTERNS = [
	/sk-ant-[A-Za-z0-9_-]{20,}/g,
	/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g,
	/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
	/\bwhsec_[A-Za-z0-9]{24,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{50,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
	/\bAIza[A-Za-z0-9_-]{35}\b/g,
	/\bnpm_[A-Za-z0-9]{36}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/g,
	/\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/g,
	/\bglpat-[A-Za-z0-9_-]{20,}/g,
	/\bhf_[A-Za-z0-9]{30,}/g,
	/\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g,
	/\bGOCSPX-[A-Za-z0-9_-]{20,}/g,
	/\bxai-[A-Za-z0-9_-]{20,}/g,
	/\bya29\.[A-Za-z0-9_.-]{20,}/g,
	/(?<![A-Za-z0-9_/-])1\/\/[A-Za-z0-9_-]{20,}/g,
	/hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{20,}/g,
	/PuTTY-User-Key-File-\d+:/g,
	/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
	/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/$<{]{6,}@[^\s/]+/gi,
	/\bauthorization\s*:\s*(?:bearer|basic|token)\s+[^\s"'$<{]{16,}/gi,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
	/(api[_-]?key|secret|token|password|bearer)["']?\s*[:=]\s*["'][^"'\s]{16,}["']/gi,
	/(api[_-]?key|secret|token|passw(?:or)?d|access[_-]?key)\w*\s*[:=]\s*(?![A-Za-z_]\w*(?:\.\w+)+\b)[A-Za-z0-9+/=_.~-]{16,}(?![^\s;,])/gi,
];
function shadowRedact(val, max = 64, fallback = 'unknown') {
	let s = String(val == null ? '' : val);
	for (const re of SHADOW_SECRET_PATTERNS) {
		re.lastIndex = 0;
		s = s.replace(re, '[REDACTED]');
	}
	s = s.replace(/[^\x20-\x7e]/g, '?').trim().slice(0, max);
	return s || fallback;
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
function emitSnagShadow(common, record = {}, opts = {}) {
	let fd = null;
	try {
		const override = opts.filePath || process.env.KIT_SNAG_SHADOW_PATH || '';
		if (process.env.NODE_TEST_CONTEXT && !override) return { ok: true, skipped: true, hookFault: false };
		const file = override || (common ? path.join(common, 'shadow', SNAG_SHADOW_BASENAME) : '');
		if (!file) return { ok: true, skipped: true, hookFault: false };
		const dir = path.dirname(file);
		if (!ensurePlainShadowDir(dir)) {
			return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		}
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const rawMode = opts.mode || record.mode || process.env.KIT_SHADOW_MODE || 'live-build-soak';
		const mode = rawMode === 'batch-soak' ? 'batch-soak' : 'live-build-soak';
		const clean = {
			at: shadowRedact(record.at || new Date().toISOString(), 40),
			canary: Boolean(record.canary),
			mode,
			action: shadowRedact(record.action, 48, 'guard'),
			decision: shadowRedact(record.decision, 32, 'allow'),
			escapes: Number.isInteger(record.escapes) ? record.escapes : 0,
			fp: Number.isInteger(record.fp) ? record.fp : 0,
			hookFault: Boolean(record.hookFault),
		};
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16, 8]) {
			const trial = {
				...clean,
				action: clean.action.slice(0, cap),
				decision: clean.decision.slice(0, Math.min(32, cap)),
			};
			const digest = crypto.createHash('sha256').update(shadowCanon(trial)).digest('hex');
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= SNAG_SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
			row = null;
		}
		if (!row) return { ok: false, hookFault: true, reason: 'row_exceeds_400b_or_non_ascii' };
		const nof = fs.constants.O_NOFOLLOW || 0;
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) {
			return { ok: false, hookFault: true, reason: 'fstat_nlink_or_non_file' };
		}
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) {
			return { ok: false, hookFault: true, reason: 'fstat_dev_ino_mismatch' };
		}
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) {
				return { ok: false, hookFault: true, reason: 'post_create_mismatch' };
			}
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') {
			try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ }
		}
		return { ok: true, hookFault: false, file, row };
	} catch (err) {
		return { ok: false, hookFault: true, reason: shadowRedact((err && err.code) || (err && err.message) || 'write_error', 48) };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}
const SNAG_KEYS = Object.freeze(['branch', 'headSha', 'treeSha', 'hook', 'stage', 'worktreeRealpath', 'nonce', 'cid', 'status']);
const SHA40 = /^[0-9a-f]{40}$/;
const ZERO40 = /^0{40}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{6,64}$/;
const PRINTABLE_LINE = /^[\x20-\x7e]+$/;
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const GIT_GLOBAL_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--shallow-file']);

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const cleanAscii = (v, max = 128, fallback = 'unknown') => {
	const s = String(v == null ? '' : v).replace(/[^\x20-\x7e]/g, '?').trim().slice(0, max);
	return s || fallback;
};

function normPath(p) {
	if (typeof p !== 'string' || !p.trim()) return '';
	const abs = path.resolve(p);
	let real = abs;
	try { real = fs.realpathSync.native(abs); } catch { /* path may not exist yet */ }
	const posix = real.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
	return process.platform === 'win32' || process.platform === 'darwin' ? posix.toLowerCase() : posix;
}

function realOrResolved(p) {
	const abs = path.resolve(String(p || '.'));
	try { return fs.realpathSync.native(abs); } catch { return abs; }
}

function isPureAsciiBuf(buf) {
	for (let i = 0; i < buf.length; i++) {
		const b = buf[i];
		if (!(b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e))) return false;
	}
	return true;
}

function gitAt(dir, args) {
	return spawnSync('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], {
		encoding: 'utf8',
		timeout: 5000,
		windowsHide: true,
		cwd: path.dirname(process.execPath),
		env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
	});
}

function hookFault(reason) {
	return { ok: false, hookFault: true, exitCode: 2, reason: cleanAscii(reason, 200, 'snag gate hookFault') };
}

function validateSnagDoc(doc) {
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'kit-hook-snag.json is not a JSON object';
	const keys = Object.keys(doc);
	if (keys.length !== SNAG_KEYS.length || !SNAG_KEYS.every((k) => Object.prototype.hasOwnProperty.call(doc, k))) {
		return 'kit-hook-snag.json has unexpected or missing keys';
	}
	if (!SHA40.test(String(doc.headSha))) return 'headSha is not 40 lowercase hex';
	if (!SHA40.test(String(doc.treeSha))) return 'treeSha is not 40 lowercase hex';
	if (!NONCE_RE.test(String(doc.nonce))) return 'nonce is invalid';
	if (doc.status !== 'open' && doc.status !== 'cleared') return 'status must be open or cleared';
	for (const k of ['branch', 'hook', 'stage', 'worktreeRealpath', 'cid']) {
		if (typeof doc[k] !== 'string' || !PRINTABLE_LINE.test(doc[k])) return `${k} is not printable ASCII`;
	}
	return null;
}

function readSnag(commonDir) {
	if (typeof commonDir !== 'string' || !commonDir.trim()) return { ok: true, snag: null, open: false };
	let dirSt;
	try {
		dirSt = fs.lstatSync(commonDir, { throwIfNoEntry: false });
	} catch (e) {
		return hookFault(`cannot inspect commonDir: ${e.code || e.message}`);
	}
	if (!dirSt) return { ok: true, snag: null, open: false };
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return hookFault('commonDir is a symlink or not a directory');
	const file = path.join(commonDir, SNAG_FILE);
	let st;
	try {
		st = fs.lstatSync(file, { throwIfNoEntry: false });
	} catch (e) {
		return hookFault(`cannot lstat ${SNAG_FILE}: ${e.code || e.message}`);
	}
	if (!st) return { ok: true, snag: null, open: false };
	if (st.isSymbolicLink() || !st.isFile()) return hookFault(`${SNAG_FILE} is a symlink or not a regular file`);
	if (st.nlink !== 1) return hookFault(`${SNAG_FILE} has nlink ${st.nlink} (hardlink refused)`);
	if (st.size > SNAG_MAX_BYTES) return hookFault(`${SNAG_FILE} exceeds ${SNAG_MAX_BYTES} bytes`);
	let buf;
	try {
		buf = fs.readFileSync(file);
	} catch (e) {
		return hookFault(`cannot read ${SNAG_FILE}: ${e.code || e.message}`);
	}
	if (buf.length > SNAG_MAX_BYTES) return hookFault(`${SNAG_FILE} exceeds ${SNAG_MAX_BYTES} bytes`);
	if (!isPureAsciiBuf(buf)) return hookFault(`${SNAG_FILE} contains non-ASCII bytes`);
	let doc;
	try {
		doc = JSON.parse(buf.toString('utf8'));
	} catch {
		return hookFault(`${SNAG_FILE} contains corrupt JSON`);
	}
	const err = validateSnagDoc(doc);
	if (err) return hookFault(err);
	return { ok: true, snag: doc, open: doc.status === 'open' };
}

function normWtPath(p) {
	return normPath(cleanAscii(realOrResolved(p), 512, '.'));
}

function writeSnag(commonDir, record) {
	if (typeof commonDir !== 'string' || !commonDir.trim()) return hookFault('commonDir is missing');
	let dirSt;
	try {
		dirSt = fs.lstatSync(commonDir);
	} catch (e) {
		return hookFault(`commonDir unreadable: ${e.code || e.message}`);
	}
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return hookFault('commonDir is a symlink or not a directory');
	const file = path.join(commonDir, SNAG_FILE);
	let existing;
	try {
		existing = fs.lstatSync(file, { throwIfNoEntry: false });
	} catch (e) {
		return hookFault(`cannot stat ${SNAG_FILE}: ${e.code || e.message}`);
	}
	if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
		return hookFault(`${SNAG_FILE} is a symlink, hardlink, or not a regular file`);
	}
	const r = record && typeof record === 'object' ? record : {};
	const envCid = process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.CLAUDE_CODE_SESSION_ID || 'none';
	const doc = {
		branch: cleanAscii(r.branch, 160, 'HEAD'),
		headSha: String(r.headSha || '').trim().toLowerCase(),
		treeSha: String(r.treeSha || '').trim().toLowerCase(),
		hook: cleanAscii(r.hook, 64, 'pre-push'),
		stage: cleanAscii(r.stage, 64, 'push-gate'),
		worktreeRealpath: cleanAscii(realOrResolved(r.worktreeRealpath || process.cwd()), 512, '.'),
		nonce: r.nonce && NONCE_RE.test(String(r.nonce)) ? String(r.nonce) : crypto.randomBytes(8).toString('hex'),
		cid: cleanAscii(r.cid || envCid, 128, 'none'),
		status: r.status === 'cleared' ? 'cleared' : 'open',
	};
	const err = validateSnagDoc(doc);
	if (err) return hookFault(err);
	const text = `${JSON.stringify(doc)}\n`;
	const buf = Buffer.from(text, 'utf8');
	if (buf.length > SNAG_MAX_BYTES || !isPureAsciiBuf(buf)) {
		return hookFault(`${SNAG_FILE} payload exceeds cap or is non-ASCII`);
	}
	const tmp = path.join(commonDir, `.${SNAG_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
	try {
		fs.writeFileSync(tmp, buf, { flag: 'wx', mode: 0o600 });
		for (let i = 0; ; i++) {
			try {
				const before = fs.lstatSync(file, { throwIfNoEntry: false });
				if (before && (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1)) {
					fs.rmSync(tmp, { force: true });
					return hookFault(`${SNAG_FILE} is a symlink, hardlink, or not a regular file`);
				}
				fs.renameSync(tmp, file);
				break;
			} catch (e) {
				if (i >= 10 || !RETRY_CODES.has(e.code)) {
					fs.rmSync(tmp, { force: true });
					return hookFault(`cannot rename ${SNAG_FILE}: ${e.code || e.message}`);
				}
				sleepMs(15 * (i + 1));
			}
		}
		const after = fs.lstatSync(file);
		if (after.isSymbolicLink() || !after.isFile() || after.nlink !== 1 || after.size > SNAG_MAX_BYTES) {
			return hookFault(`${SNAG_FILE} failed post-write lstat verification`);
		}
		return { ok: true, snag: doc, file };
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		return hookFault(`cannot write ${SNAG_FILE}: ${e.code || e.message}`);
	}
}

function clearSnag(commonDir, worktreePath) {
	const cur = readSnag(commonDir);
	if (!cur.ok) return cur;
	if (!cur.open || !cur.snag) return { ok: true, cleared: false, snag: cur.snag };
	if (normWtPath(worktreePath) !== normWtPath(cur.snag.worktreeRealpath)) {
		return { ok: true, cleared: false, snag: cur.snag };
	}
	const wrote = writeSnag(commonDir, { ...cur.snag, status: 'cleared' });
	if (!wrote.ok) return wrote;
	return { ok: true, cleared: true, snag: wrote.snag };
}

// Rollback is owner-only via committed kit.config.json snagGate.mode="shadow" pinned to default branch
// (origin/main -> main -> HEAD; dirty working-tree edits ignored when any of those refs tracks kit.config.json).
function readSnagMode(repoRoot) {
	if (typeof repoRoot !== 'string' || !repoRoot.trim()) return 'enforce';
	for (const spec of ['refs/remotes/origin/main:kit.config.json', 'refs/heads/main:kit.config.json', 'HEAD:kit.config.json']) {
		const committed = gitAt(repoRoot, ['show', spec]);
		if (committed.status === 0) {
			try {
				const cfg = JSON.parse(committed.stdout);
				return cfg && cfg.snagGate && cfg.snagGate.mode === 'shadow' ? 'shadow' : 'enforce';
			} catch {
				return 'enforce';
			}
		}
	}
	const file = path.join(repoRoot, 'kit.config.json');
	try {
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 65536) return 'enforce';
		const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
		return cfg && cfg.snagGate && cfg.snagGate.mode === 'shadow' ? 'shadow' : 'enforce';
	} catch {
		return 'enforce';
	}
}

function matchesSnagPush(snag, { worktreeRealpath, branch, headSha, treeSha } = {}) {
	if (!snag || snag.status !== 'open') return false;
	if (worktreeRealpath && normWtPath(worktreeRealpath) === normWtPath(snag.worktreeRealpath)) return false;
	const b = branch ? String(branch).replace(/^refs\/heads\//, '') : '';
	const sb = String(snag.branch || '').replace(/^refs\/heads\//, '');
	const h = headSha ? String(headSha).toLowerCase() : '';
	const t = treeSha ? String(treeSha).toLowerCase() : '';
	if (b && sb && b === sb) return true;
	if (h && SHA40.test(h) && h === String(snag.headSha).toLowerCase()) return true;
	if (t && SHA40.test(t) && t === String(snag.treeSha).toLowerCase()) return true;
	return false;
}

function formatEscalationCard({ snag, verb }) {
	const s = snag || {};
	const v = cleanAscii(verb, 48, 'git escape');
	const hookStage = `${cleanAscii(s.hook, 32, 'pre-push')}:${cleanAscii(s.stage, 48, 'push-gate')}`;
	const head = cleanAscii(s.headSha, 40, 'unknown');
	const nonce = cleanAscii(s.nonce, 32, 'none');
	const lines = [
		`SNAG GATE BLOCK (${v})`,
		`Hook: ${hookStage} | Head: ${head}`,
		`Nonce: ${nonce}`,
		`Path: fix in failing worktree and retry there, or ask owner to waive \`snag waive ${nonce}\` (or KIT_OWNER_PUSH=1 in owner terminal).`,
	];
	let card = lines.join('\n');
	if (Buffer.byteLength(card, 'utf8') > CARD_MAX_BYTES) {
		card = card.slice(0, CARD_MAX_BYTES);
	}
	return card;
}

function hasNonceWaiver(snag, { repo, sessionId, now = Date.now(), ownerYesMod } = {}) {
	if (!snag || !NONCE_RE.test(String(snag.nonce || ''))) return false;
	const sid = sessionId || process.env.CLAUDE_CODE_SESSION_ID;
	if (!sid || !/^[0-9a-f-]{36}$/i.test(String(sid))) return false;
	let mod = ownerYesMod;
	if (!mod) {
		try { mod = require('./owner-yes.cjs'); } catch { return false; }
	}
	if (!mod || typeof mod.sessionLatest !== 'function') return false;
	const act = `snag waive ${snag.nonce}`;
	let latest;
	try {
		latest = mod.sessionLatest(act, { since: 0, sessionId: sid, repo: repo || process.cwd() });
	} catch {
		return false;
	}
	if (!latest || latest.yes !== true || latest.single !== true) return false;
	const freshMs = Number.isFinite(mod.FRESH_MS) ? mod.FRESH_MS : 60 * 60 * 1000;
	return Number.isFinite(latest.at) && now - latest.at >= 0 && now - latest.at <= freshMs;
}

// Lightweight quote-aware shell command splitter into segments and tokens (0 external deps).
function splitShellSegments(text) {
	const segs = [];
	let cur = [];
	let tok = '';
	let inTok = false;
	let quote = '';
	const pushTok = () => { if (inTok) { cur.push(tok); tok = ''; inTok = false; } };
	const pushSeg = () => { pushTok(); if (cur.length) { segs.push(cur); cur = []; } };
	const s = String(text || '');
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (quote === "'") {
			if (ch === "'") quote = '';
			else { tok += ch; inTok = true; }
		} else if (quote === '"') {
			if (ch === '"') quote = '';
			else if (ch === '\\' && i + 1 < s.length && /["\\$`]/.test(s[i + 1])) { tok += s[++i]; inTok = true; }
			else { tok += ch; inTok = true; }
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			inTok = true;
		} else if (ch === '\\' && i + 1 < s.length && !/[\r\n]/.test(s[i + 1])) {
			tok += s[++i];
			inTok = true;
		} else if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
			pushSeg();
		} else if (/\s/.test(ch)) {
			pushTok();
		} else {
			tok += ch;
			inTok = true;
		}
	}
	pushSeg();
	return segs;
}

function baseProgram(word) {
	return path.basename(String(word || '').replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '');
}

// D1: tightened subcommand detection inspects only actual git subcommand position after global flags,
// never commit messages or arguments of other subcommands.
function detectSnagEscape(command, { cwd = process.cwd(), depth = 0 } = {}) {
	if (typeof command !== 'string' || !command.trim() || depth > 3) return null;
	let curDir = cwd ? path.resolve(cwd) : process.cwd();
	let cdMoved = false;
	for (const seg of splitShellSegments(command)) {
		let idx = 0;
		const WRAPPERS = new Set(['env', 'command', 'sudo', 'nohup', 'time', 'nice']);
		for (;;) {
			while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx])) idx++;
			if (idx >= seg.length) break;
			const w = baseProgram(seg[idx]);
			if (!WRAPPERS.has(w)) break;
			idx++;
			while (idx < seg.length && (seg[idx].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx]))) idx++;
		}
		if (idx >= seg.length) continue;
		const prog = baseProgram(seg[idx]);
		if (['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location'].includes(prog)) {
			const dest = seg.slice(idx + 1).find((w) => w && !w.startsWith('-'));
			if (dest) { curDir = path.resolve(curDir, dest); cdMoved = true; }
			continue;
		}
		if (['bash', 'sh', 'zsh', 'dash', 'ksh', 'powershell', 'pwsh', 'cmd'].includes(prog)) {
			for (let k = idx + 1; k < seg.length; k++) {
				const f = seg[k].toLowerCase();
				if (['-c', '-lc', '-command', '-cmd', '/c', '/k'].includes(f) && seg[k + 1]) {
					const inner = detectSnagEscape(seg[k + 1], { cwd: curDir, depth: depth + 1 });
					if (inner) return inner;
				}
			}
			continue;
		}
		if (prog !== 'git') continue;
		let targetDir = curDir;
		let explicitDir = false;
		let k = idx + 1;
		while (k < seg.length && seg[k].startsWith('-')) {
			const opt = seg[k];
			if (opt === '--') { k++; break; }
			if (opt === '-C' && k + 1 < seg.length) {
				targetDir = path.resolve(targetDir, seg[k + 1]);
				explicitDir = true;
				k += 2;
				continue;
			}
			if (opt.startsWith('-C') && opt.length > 2) {
				targetDir = path.resolve(targetDir, opt.slice(2));
				explicitDir = true;
				k++;
				continue;
			}
			if (opt === '--work-tree' && k + 1 < seg.length) {
				targetDir = path.resolve(targetDir, seg[k + 1]);
				explicitDir = true;
				k += 2;
				continue;
			}
			if (opt.startsWith('--work-tree=')) {
				targetDir = path.resolve(targetDir, opt.slice('--work-tree='.length));
				explicitDir = true;
				k++;
				continue;
			}
			if (GIT_GLOBAL_VALUE.has(opt)) {
				k += 2;
				continue;
			}
			k++;
		}
		if (k >= seg.length) continue;
		const sub = seg[k].toLowerCase();
		if (sub === 'clone') return { kind: 'clone', verb: 'git clone' };
		if (sub === 'worktree') {
			const wtSub = seg.slice(k + 1).find((w) => w && !w.startsWith('-'));
			if (wtSub && wtSub.toLowerCase() === 'add') return { kind: 'worktree-add', verb: 'git worktree add' };
			continue;
		}
		if (sub === 'push') {
			return { kind: 'push', verb: 'git push', targetDir, explicitOtherDir: explicitDir || cdMoved };
		}
	}
	return null;
}

function repoContextOf(dir) {
	if (!dir) return null;
	const c = gitAt(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const t = gitAt(dir, ['rev-parse', '--show-toplevel']);
	if (c.status !== 0 || t.status !== 0) return null;
	return { commonDir: path.resolve(c.stdout.trim()), toplevel: path.resolve(t.stdout.trim()) };
}

function checkGuardSnag({ command, canon, cwd, repoRoot, commonDir, sessionId, agentId, ownerYesMod } = {}) {
	const hit = detectSnagEscape(command, { cwd }) || (canon && canon !== command ? detectSnagEscape(canon, { cwd }) : null);
	if (!hit) return null;
	let common = commonDir;
	let root = repoRoot;
	if (!common || !root) {
		const ctx = repoContextOf(cwd || repoRoot || process.cwd());
		if (!ctx) return null;
		common = common || ctx.commonDir;
		root = root || ctx.toplevel;
	}
	const state = readSnag(common);
	if (!state.ok) {
		emitSnagShadow(common, { action: hit.kind, decision: 'hookFault', escapes: 0, fp: 0, hookFault: true });
		return { decision: 'deny', hookFault: true, reason: `Snag gate hookFault (exit 2): ${state.reason}` };
	}
	if (!state.open || !state.snag) return null;
	if (readSnagMode(root) === 'shadow') {
		emitSnagShadow(common, { action: hit.kind, decision: 'shadow-allow', escapes: 0, fp: 0, hookFault: false });
		return null;
	}

	const snag = state.snag;
	if (hit.kind === 'push') {
		const ctx = repoContextOf(hit.targetDir);
		const pushWt = ctx ? ctx.toplevel : hit.targetDir;
		if (normWtPath(pushWt) === normWtPath(snag.worktreeRealpath)) {
			emitSnagShadow(common, { action: 'push-same-wt', decision: 'allow', escapes: 0, fp: 0, hookFault: false });
			return null;
		}
		if (!hit.explicitOtherDir && ctx) {
			const b = gitAt(ctx.toplevel, ['symbolic-ref', '--short', 'HEAD']);
			const h = gitAt(ctx.toplevel, ['rev-parse', 'HEAD']);
			const tr = gitAt(ctx.toplevel, ['rev-parse', 'HEAD^{tree}']);
			const branch = b.status === 0 ? b.stdout.trim() : '';
			const headSha = h.status === 0 ? h.stdout.trim() : '';
			const treeSha = tr.status === 0 ? tr.stdout.trim() : '';
			if (!matchesSnagPush(snag, { worktreeRealpath: pushWt, branch, headSha, treeSha })) return null;
		}
	}
	if (!agentId && hasNonceWaiver(snag, { repo: root, sessionId, ownerYesMod })) {
		emitSnagShadow(common, { action: hit.kind, decision: 'waived', escapes: 0, fp: 0, hookFault: false });
		return null;
	}
	const verb = hit.kind === 'push' ? 'git push (cross-worktree)' : hit.verb;
	emitSnagShadow(common, { action: hit.kind, decision: 'deny', escapes: 0, fp: 0, hookFault: false });
	return { decision: 'deny', hookFault: false, reason: formatEscalationCard({ snag, verb }) };
}

function parseRefsText(text) {
	const rows = [];
	for (const line of String(text || '').split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 4) continue;
		const [lref, lsha, rref, rsha] = parts;
		if (!SHA40.test(lsha.toLowerCase()) || ZERO40.test(lsha)) continue;
		const branch = rref.startsWith('refs/heads/') ? rref.slice('refs/heads/'.length) : lref.startsWith('refs/heads/') ? lref.slice('refs/heads/'.length) : rref;
		rows.push({ lref, lsha: lsha.toLowerCase(), rref, rsha: rsha.toLowerCase(), branch });
	}
	return rows;
}

function parseCliFlags(argv) {
	const out = { cmd: argv[0] || '' };
	for (let i = 1; i < argv.length; i++) {
		const a = argv[i];
		if (['--common', '--wt', '--root', '--branch', '--head', '--tree', '--hook', '--stage', '--cid'].includes(a) && argv[i + 1] !== undefined) {
			out[a.slice(2)] = argv[++i];
		} else if (a === '--refs-stdin') {
			out.refsStdin = true;
		}
	}
	return out;
}

function verifyCliWt(wtArg) {
	if (!wtArg) return null;
	const cleanEnv = { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' };
	delete cleanEnv.GIT_DIR;
	delete cleanEnv.GIT_WORK_TREE;
	const top = spawnSync('git', ['-C', process.cwd(), '-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], {
		encoding: 'utf8',
		timeout: 5000,
		windowsHide: true,
		cwd: path.dirname(process.execPath),
		env: cleanEnv,
	});
	if (top.status === 0 && top.stdout.trim()) {
		if (normWtPath(top.stdout.trim()) !== normWtPath(wtArg)) {
			return hookFault('--wt does not match current git worktree toplevel');
		}
	}
	return null;
}

function runCli(argv) {
	const args = parseCliFlags(argv);
	const stdinText = args.refsStdin ? fs.readFileSync(0, 'utf8') : '';
	if (args.cmd === 'clear') {
		const wtErr = verifyCliWt(args.wt);
		if (wtErr) {
			process.stderr.write(`snag-gate: hookFault: ${wtErr.reason}\n`);
			return 2;
		}
		const res = clearSnag(args.common, args.wt || process.cwd());
		if (!res.ok) {
			process.stderr.write(`snag-gate: hookFault: ${res.reason}\n`);
			return 2;
		}
		return 0;
	}
	if (args.cmd === 'record') {
		const wtErr = verifyCliWt(args.wt);
		if (wtErr) {
			process.stderr.write(`snag-gate: hookFault: ${wtErr.reason}\n`);
			return 2;
		}
		const wt = args.wt || process.cwd();
		const refs = parseRefsText(stdinText);
		const first = refs[0] || null;
		let headSha = (args.head || (first && first.lsha) || '').toLowerCase();
		let branch = args.branch || (first && first.branch) || '';
		let treeSha = (args.tree || '').toLowerCase();
		if (!SHA40.test(headSha)) {
			const h = gitAt(wt, ['rev-parse', '--verify', '--quiet', 'HEAD']);
			if (h.status === 0) headSha = h.stdout.trim().toLowerCase();
		}
		if (!SHA40.test(headSha)) return 0;
		if (!SHA40.test(treeSha)) {
			const tr = gitAt(wt, ['rev-parse', '--verify', '--quiet', `${headSha}^{tree}`]);
			if (tr.status === 0) treeSha = tr.stdout.trim().toLowerCase();
		}
		if (!SHA40.test(treeSha)) return 0;
		if (!branch) {
			const b = gitAt(wt, ['symbolic-ref', '--short', 'HEAD']);
			branch = b.status === 0 ? b.stdout.trim() : 'HEAD';
		}
		const existingSnag = readSnag(args.common);
		if (existingSnag.ok && existingSnag.open && existingSnag.snag && normWtPath(wt) !== normWtPath(existingSnag.snag.worktreeRealpath)) {
			return 0;
		}
		const res = writeSnag(args.common, {
			branch,
			headSha,
			treeSha,
			hook: args.hook || 'pre-push',
			stage: args.stage || 'push-gate',
			worktreeRealpath: wt,
			cid: args.cid,
		});
		if (!res.ok) {
			process.stderr.write(`snag-gate: hookFault: ${res.reason}\n`);
			return 2;
		}
		return 0;
	}
	if (args.cmd === 'check-push') {
		const wt = args.wt || process.cwd();
		const root = args.root || wt;
		const state = readSnag(args.common);
		if (!state.ok) {
			process.stderr.write(`snag-gate: hookFault: ${state.reason}\n`);
			return 2;
		}
		if (!state.open || !state.snag) return 0;
		if (readSnagMode(root) === 'shadow') return 0;
		if (normWtPath(wt) === normWtPath(state.snag.worktreeRealpath)) return 0;
		const candidates = parseRefsText(stdinText);
		if (!candidates.length && (args.branch || args.head || args.tree)) {
			candidates.push({ branch: args.branch || '', lsha: (args.head || '').toLowerCase(), treeSha: (args.tree || '').toLowerCase() });
		}
		let matched = false;
		for (const item of candidates) {
			let treeSha = item.treeSha || '';
			if (!SHA40.test(treeSha) && SHA40.test(item.lsha || '')) {
				const tr = gitAt(wt, ['rev-parse', '--verify', '--quiet', `${item.lsha}^{tree}`]);
				if (tr.status === 0) treeSha = tr.stdout.trim().toLowerCase();
			}
			if (matchesSnagPush(state.snag, { worktreeRealpath: wt, branch: item.branch, headSha: item.lsha, treeSha })) {
				matched = true;
				break;
			}
		}
		if (!matched) return 0;
		let toolMarkers;
		try {
			toolMarkers = toolMarkerNames();
		} catch (e) {
			process.stderr.write(`WHY: push blocked, ${e.message}\nFIX: restore agent-markers.json from the kit, or ask the owner to reinstall it.\nSCOPE: every push over a recorded snag, until the file is whole.\n`);
			return 2;
		}
		const ownerTerminal = process.env.KIT_OWNER_PUSH === '1' && !toolMarkers.some((k) => process.env[k]);
		if (ownerTerminal || hasNonceWaiver(state.snag, { repo: root })) return 0;
		process.stderr.write(`${formatEscalationCard({ snag: state.snag, verb: 'git push (cross-worktree)' })}\n`);
		return 1;
	}
	process.stderr.write('usage: node snag-gate.cjs record|check-push|clear --common <dir> --wt <dir> ...\n');
	return 2;
}

if (require.main === module) {
	process.exitCode = runCli(process.argv.slice(2));
}

module.exports = {
	SNAG_FILE,
	SNAG_MAX_BYTES,
	CARD_MAX_BYTES,
	readSnag,
	writeSnag,
	clearSnag,
	readSnagMode,
	matchesSnagPush,
	formatEscalationCard,
	hasNonceWaiver,
	detectSnagEscape,
	checkGuardSnag,
	emitSnagShadow,
	SNAG_SHADOW_CONFIG,
};
