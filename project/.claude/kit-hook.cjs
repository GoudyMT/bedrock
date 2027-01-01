// The methodology kit's hooks, so the kit check cannot be missed by mistake.
// Usage (settings.json): command "node '<this file>' <session-start|prompt|pre-compact|skill-gate>" (or legacy args form).
//   session-start: tells Claude (as context) when the kit has newer rules, and which skills apply to the cases this
//                  project turned on; the same text is shown to the owner.
//   prompt:        on each message, says once per new kit version that the kit was released while this session
//                  ran (another project folded a rule back); silent otherwise, and silent on any failure, since
//                  session start already reported those.
//   pre-compact:   runs fold-back in report mode and shows the owner how many rule changes wait for the kit.
//   skill-gate:    re-hashes live skills against the SessionStart HMAC baseline and denies Skill on tamper, missing
//                  baseline, missing kit, or hook error (fail-closed; exit 2 on unexpected throw).
// It finds the kit through ~/.claude/kit-install.json ("kitDir"), or under a plugin at <plugin root>/kit (K175). Any
// failure on session lifecycle modes is a warning (never stops a session or compact); skill-gate fails closed.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const MODE = process.argv[2];
// The Claude config folder: CLAUDE_CONFIG_DIR when a second one is in use, else ~/.claude.
const HOME = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PROJECT = process.env.CLAUDE_PROJECT_DIR || process.cwd();
// The hook input, read once: stdin can be read only once.
const INPUT = (() => { try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; } })();

function sessionIdOf(input) {
	if (!input || typeof input !== 'object') return '';
	const sid = String(input.session_id || '').trim();
	if (sid) return sid;
	return String(input.conversation_id || '').trim();
}

function emit(text) {
	const out = { systemMessage: text };
	if (MODE === 'session-start') out.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: text };
	if (MODE === 'prompt') out.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext: text };
	process.stdout.write(JSON.stringify(out));
}

function emitSkillDeny(reason) {
	process.stdout.write(JSON.stringify({
		decision: 'block',
		reason,
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			permissionDecision: 'deny',
			permissionDecisionReason: reason,
		},
	}));
}

// The resume packet is written first, in its own try and before the kit is looked up: a compact must leave a packet
// that matches the files even when the kit is missing or a later step throws (T3).
function writePacket() {
	try {
		const session = sessionIdOf(INPUT);
		const script = path.join(PROJECT, '.claude', 'resume-packet.mjs');
		if (!fs.existsSync(script)) return 'resume packet: .claude/resume-packet.mjs is missing (install project).';
		const r = require('child_process').spawnSync(process.execPath, [script, 'write', '--session', session], { cwd: PROJECT, encoding: 'utf8', timeout: 15000 });
		return (r.stdout || '').trim() || `resume packet not written (exit ${r.status})`;
	} catch (e) { return `resume packet not written: ${e.message}`; }
}

// Loop mode's state machine (rule:loop-workflow-mode), held by the loop driver: any owner message but the phrase
// halts an armed loop, and session start and a compact turn it off. Only the phrase's presence is handed on. The
// prompt and session start hooks also record the session, the one whose answers the driver reads: Claude Code hands
// it to the hook, where the caller's environment could name another (the build 12 sweep). Short time-outs, so the
// hook's own 10 seconds still leave room for the rest.
function loopMode() {
	try {
		const script = path.join(PROJECT, '.claude', 'loop.mjs');
		if (!fs.existsSync(script)) return;
		const { spawnSync } = require('child_process');
		const sid = sessionIdOf(INPUT);
		if (MODE !== 'pre-compact' && /^[0-9a-f-]{36}$/i.test(sid)) {
			// git from node's own folder, never the project (build 23).
			const git = require('./safe-spawn.cjs').gitRead(PROJECT, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 3000 });
			if (git.status === 0) fs.writeFileSync(path.join(git.stdout.trim(), 'kit-loop-session'), sid);
		}
		const args = MODE === 'prompt' ? ['prompt', '--text', String(INPUT.prompt || '').trim() === 'begin loop workflow' ? 'begin loop workflow' : 'another message']
			: ['off', '--why', MODE === 'pre-compact' ? 'compact' : 'session start'];
		spawnSync(process.execPath, [script, 'mode', ...args], { cwd: PROJECT, encoding: 'utf8', timeout: 3000 });
	} catch { /* a hook that errors must never stop a session */ }
}

const BLOCKED_PROMPT_RE = /^\/(?:ship|ship-local|steward|claude-approvals)(?:$|\s)|^\/mcp__[^\s]+|^\/(?!kit:)[A-Za-z0-9_.-]+:[^\s]+/i;
const WARM_WORKER_ROLE_RE = /(^|:)(builder|tester|checker|test-reviewer|implementer|test-writer)$/i;

function commonDirFs(startDir) {
	let dir = path.resolve(String(startDir || process.cwd()));
	for (;;) {
		const dotGit = path.join(dir, '.git');
		let st = null;
		try { st = fs.statSync(dotGit); } catch { st = null; }
		if (st && st.isDirectory()) return dotGit;
		if (st && st.isFile()) {
			try {
				const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
				if (!m) return null;
				const gitDir = path.resolve(dir, m[1].trim());
				try {
					const c = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
					if (c) return path.resolve(gitDir, c);
				} catch { /* plain gitdir */ }
				return gitDir;
			} catch { return null; }
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

function warmLaneRollbackActive(projectDir) {
	const common = commonDirFs(projectDir);
	if (!common) return false;
	const file = path.join(common, 'evt-0401-rollback.json');
	let st;
	try { st = fs.lstatSync(file); } catch (e) { return !(e && e.code === 'ENOENT'); }
	if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) return true;
	let fd;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const buf = fs.readFileSync(fd);
		if (buf.length > 4096) return true;
		for (let i = 0; i < buf.length; i += 1) {
			const b = buf[i];
			if ((b < 0x20 || b > 0x7e) && b !== 0x0a && b !== 0x0d && b !== 0x09) return true;
		}
		const doc = JSON.parse(buf.toString('utf8'));
		return !doc || typeof doc !== 'object' || doc.active !== false;
	} catch {
		return true;
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

function isWarmLaneWorker(input) {
	if (!input || typeof input !== 'object') return false;
	const role = String(input.agent_type || input.agentRole || process.env.KIT_AGENT_ROLE || '').trim();
	const hasAgent = Boolean(input.agent_id || input.agentId);
	const hasLane = Boolean(input.lane || input.warm_lane === true || process.env.KIT_WARM_LANE);
	return Boolean(hasAgent || hasLane || WARM_WORKER_ROLE_RE.test(role));
}

function logHookOpen(projectDir, cause) {
	try {
		const common = commonDirFs(projectDir);
		if (!common) return;
		const target = path.join(common, 'kit-guard-open.log');
		try {
			const st = fs.lstatSync(target);
			if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return;
		} catch (e) {
			if (e && e.code !== 'ENOENT') return;
		}
		const clean = String(cause || 'unknown').replace(/[^\x20-\x7E]/g, '?').slice(0, 180);
		fs.appendFileSync(target, `${JSON.stringify({ at: new Date().toISOString(), hook: 'kit-hook', cause: clean })}\n`, 'utf8');
	} catch { /* logging must never break the hook */ }
}

function skillRootsOf(projectDir) {
	return [
		path.join(projectDir, '.claude', 'skills'),
		path.join(projectDir, '.agents', 'skills'),
		path.join(HOME, 'skills'),
	].filter((d) => fs.existsSync(d));
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const FRESH_START_SOURCES = new Set(['', 'startup', 'new']);
const CLEAR_OR_RESUME_SOURCES = new Set(['clear', 'resume']);

function skillBaselineScopeKey(projectDir, sessionId = '') {
	const p = path.resolve(String(projectDir || process.cwd())).replace(/\\/g, '/');
	const h = path.resolve(String(HOME || '')).replace(/\\/g, '/');
	const base = process.platform === 'win32' ? `${p}\0${h}`.toLowerCase() : `${p}\0${h}`;
	const s = String(sessionId || '').trim();
	return s ? `${base}\0${s}` : base;
}

function skillBaselineFile(projectDir, sessionId = '') {
	const common = commonDirFs(projectDir);
	const baseDir = common || HOME;
	const hash = crypto.createHash('sha256').update(skillBaselineScopeKey(projectDir, sessionId)).digest('hex').slice(0, 16);
	return path.join(baseDir, `kit-skill-hashes-${hash}.json`);
}

function skillHmacKeyFile() {
	return path.join(os.homedir(), 'kit-guard', 'skill-hmac.key');
}

function baselineCommonDirKey(projectDir, sessionId = '') {
	const common = commonDirFs(projectDir);
	const base = path.resolve(common || HOME).replace(/\\/g, '/');
	const normBase = process.platform === 'win32' ? base.toLowerCase() : base;
	return `${normBase}\0${skillBaselineScopeKey(projectDir, sessionId)}`;
}

// Verify that the project's tracked skills tree matches clean committed HEAD (no uncommitted skill drift)
// before allowing a fresh session_id / conversation_id to establish its own HMAC-signed baseline.
function verifyCleanHeadSkillsTree(kit, projectDir) {
	if (!commonDirFs(projectDir)) return { ok: true };
	const safeSpawn = (() => {
		try { return require('./safe-spawn.cjs'); } catch { /* fallback below */ }
		if (kit) {
			try { return require(path.join(kit, 'project', '.claude', 'safe-spawn.cjs')); } catch { /* none */ }
		}
		return null;
	})();
	if (!safeSpawn || typeof safeSpawn.gitRead !== 'function') {
		const hasProjectSkills = [path.join(projectDir, '.claude', 'skills'), path.join(projectDir, '.agents', 'skills')].some((d) => fs.existsSync(d));
		if (hasProjectSkills) return { ok: false, error: 'safe-spawn.cjs missing; cannot verify committed HEAD skills tree' };
		return { ok: true };
	}
	const headRes = safeSpawn.gitRead(projectDir, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', timeout: 3000 });
	if (!headRes || headRes.error) {
		return { ok: false, error: `git HEAD verification failed (${headRes && headRes.error ? headRes.error.message : 'no result'})` };
	}
	if (headRes.status !== 0) {
		// Unborn repo (git init with no commits yet) or empty .git dir: no committed HEAD exists yet.
		return { ok: true };
	}
	const stRes = safeSpawn.gitRead(projectDir, ['status', '--porcelain', '--untracked-files=all', '--', '.claude/skills', '.agents/skills'], { encoding: 'utf8', timeout: 3000 });
	if (!stRes || stRes.error || stRes.status !== 0) {
		const errMsg = stRes && stRes.error ? stRes.error.message : String((stRes && stRes.stderr) || '').trim() || `exit ${stRes ? stRes.status : 'unknown'}`;
		return { ok: false, error: `git skills tree verification failed (${errMsg})` };
	}
	const dirty = String(stRes.stdout || '').split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
	if (dirty.length) {
		const preview = dirty.slice(0, 5).map((l) => l.trim()).join(', ');
		return { ok: false, error: `uncommitted skill drift against committed HEAD (${preview})` };
	}
	return { ok: true };
}

function canonicalJson(v) {
	if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
	}
	return JSON.stringify(v === undefined ? null : v);
}

function readRegularFileSafe(filePath, maxBytes = 2 * 1024 * 1024) {
	const st = fs.lstatSync(filePath);
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > maxBytes) {
		throw new Error(`unsafe file (symlink, hardlink, or oversize): ${path.basename(filePath)}`);
	}
	const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.nlink !== 1 || fst.size > maxBytes) {
			throw new Error(`unsafe open descriptor: ${path.basename(filePath)}`);
		}
		if (process.platform !== 'win32' && (fst.ino !== st.ino || fst.dev !== st.dev)) {
			throw new Error(`concurrent file swap detected: ${path.basename(filePath)}`);
		}
		const buf = fs.readFileSync(fd);
		if (buf.length > maxBytes) throw new Error(`oversize file: ${path.basename(filePath)}`);
		return buf.toString('utf8');
	} finally {
		try { fs.closeSync(fd); } catch { /* ignore */ }
	}
}

function loadOrCreateHmacKey(createIfMissing) {
	const keyFile = skillHmacKeyFile();
	try {
		const hex = readRegularFileSafe(keyFile, 1024).trim();
		if (!SHA256_HEX_RE.test(hex)) throw new Error('corrupt skill HMAC key');
		return Buffer.from(hex, 'hex');
	} catch (e) {
		if (!e || e.code !== 'ENOENT') throw e;
		if (!createIfMissing) throw new Error('missing skill HMAC key');
		fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
		const hex = crypto.randomBytes(32).toString('hex');
		try {
			fs.writeFileSync(keyFile, `${hex}\n`, { flag: 'wx', mode: 0o600 });
			return Buffer.from(hex, 'hex');
		} catch (we) {
			if (we && we.code === 'EEXIST') {
				const existing = readRegularFileSafe(keyFile, 1024).trim();
				if (!SHA256_HEX_RE.test(existing)) throw new Error('corrupt skill HMAC key');
				return Buffer.from(existing, 'hex');
			}
			throw we;
		}
	}
}

function validateVendorIndexSchema(parsed, label) {
	if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 2) {
		return { ok: false, error: `${label} missing or unsupported schemaVersion` };
	}
	if (!parsed.plugins || typeof parsed.plugins !== 'object' || !parsed.skillGroups || typeof parsed.skillGroups !== 'object') {
		return { ok: false, error: `${label} missing plugins or skillGroups sections` };
	}
	for (const [section, map] of [['plugins', parsed.plugins], ['skillGroups', parsed.skillGroups]]) {
		for (const [name, entry] of Object.entries(map)) {
			if (!entry || typeof entry.hash !== 'string' || !SHA256_HEX_RE.test(entry.hash)) {
				return { ok: false, error: `${label} ${section}.${name} has invalid 64-hex SHA-256 hash` };
			}
		}
	}
	return { ok: true };
}

// Cross-check vendor-index.json against committed HEAD:vendor-index.json (when in a git repo) or fall back to on-disk validation.
function verifyCommittedVendorIndex(kit, projectDir, core) {
	const seen = new Set();
	const dirs = [kit, projectDir].filter(Boolean).filter((d) => {
		const resolved = path.resolve(d);
		const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	const digests = [];
	const safeSpawn = (() => { try { return require('./safe-spawn.cjs'); } catch { return null; } })();
	for (const dir of dirs) {
		const diskPath = path.join(dir, 'vendor-index.json');
		let diskStat = null;
		try {
			diskStat = fs.lstatSync(diskPath);
		} catch (e) {
			if (e && e.code !== 'ENOENT') return { ok: false, error: `unreadable vendor-index.json: ${e.message}` };
		}
		if (diskStat && (diskStat.isSymbolicLink() || !diskStat.isFile() || diskStat.nlink !== 1)) {
			return { ok: false, error: 'vendor-index.json is a symlink or invalid file' };
		}
		let committed = null;
		if (safeSpawn && typeof safeSpawn.gitRead === 'function' && commonDirFs(dir)) {
			try {
				const gitRes = safeSpawn.gitRead(dir, ['show', 'HEAD:vendor-index.json'], { encoding: 'utf8', timeout: 3000 });
				if (gitRes && !gitRes.error && gitRes.status === 0 && gitRes.stdout && gitRes.stdout.trim()) {
					committed = JSON.parse(gitRes.stdout);
					const v = validateVendorIndexSchema(committed, 'HEAD:vendor-index.json');
					if (!v.ok) return v;
				}
			} catch (e) {
				return { ok: false, error: `corrupt committed HEAD:vendor-index.json: ${e && e.message ? e.message : e}` };
			}
		}
		if (committed) {
			if (!diskStat) {
				return { ok: false, error: 'vendor-index.json missing on disk while committed in HEAD' };
			}
			let diskParsed;
			try {
				diskParsed = JSON.parse(readRegularFileSafe(diskPath));
			} catch (e) {
				return { ok: false, error: `unreadable on-disk vendor-index.json: ${e && e.message ? e.message : e}` };
			}
			const loaded = core.loadVendorIndex(diskPath, { cwd: projectDir });
			if (!loaded.ok) return { ok: false, error: loaded.error || 'corrupt vendor-index.json' };
			const committedCanon = canonicalJson(committed);
			const diskCanon = canonicalJson(diskParsed);
			if (committedCanon !== diskCanon) {
				return { ok: false, error: 'vendor-index.json on disk differs from committed HEAD:vendor-index.json' };
			}
			digests.push(crypto.createHash('sha256').update(committedCanon).digest('hex'));
		} else if (diskStat) {
			let diskParsed;
			try {
				diskParsed = JSON.parse(readRegularFileSafe(diskPath));
			} catch (e) {
				return { ok: false, error: `unreadable on-disk vendor-index.json: ${e && e.message ? e.message : e}` };
			}
			const loaded = core.loadVendorIndex(diskPath, { cwd: projectDir });
			if (!loaded.ok) return { ok: false, error: loaded.error || 'corrupt vendor-index.json' };
			digests.push(crypto.createHash('sha256').update(canonicalJson(diskParsed)).digest('hex'));
		}
	}
	if (!digests.length) return { ok: true, sha256: null };
	const sha256 = digests.length === 1 ? digests[0] : crypto.createHash('sha256').update(digests.join(':')).digest('hex');
	return { ok: true, sha256 };
}

function buildBaselinePayload(snap, vendorIndexSha256, commonDir) {
	return {
		schemaVersion: snap.schemaVersion,
		hashAlgorithm: snap.hashAlgorithm,
		rollbackLatchPath: snap.rollbackLatchPath,
		soakGate: snap.soakGate,
		skills: snap.skills,
		vendorIndexSha256: vendorIndexSha256 || null,
		commonDir,
	};
}

function signSkillBaseline(snap, vendorIndexSha256, projectDir, sessionId = '') {
	const key = loadOrCreateHmacKey(true);
	const payload = buildBaselinePayload(snap, vendorIndexSha256, baselineCommonDirKey(projectDir, sessionId));
	const canon = canonicalJson(payload);
	const baselineSha256 = crypto.createHash('sha256').update(canon).digest('hex');
	const hmacSha256 = crypto.createHmac('sha256', key).update(canon).digest('hex');
	return { ...payload, baselineSha256, hmacSha256 };
}

function timingEqualHex(aHex, bHex) {
	if (!SHA256_HEX_RE.test(String(aHex || '')) || !SHA256_HEX_RE.test(String(bHex || ''))) return false;
	const a = Buffer.from(aHex, 'hex');
	const b = Buffer.from(bHex, 'hex');
	return a.length === 32 && b.length === 32 && crypto.timingSafeEqual(a, b);
}

function verifySignedBaseline(rawText, projectDir, sessionId = '') {
	const doc = JSON.parse(rawText);
	if (!doc || typeof doc !== 'object' || !doc.skills || typeof doc.skills !== 'object') {
		return { ok: false, error: 'skill hash baseline has invalid structure' };
	}
	if (!SHA256_HEX_RE.test(String(doc.baselineSha256 || '')) || !SHA256_HEX_RE.test(String(doc.hmacSha256 || ''))) {
		return { ok: false, error: 'skill hash baseline missing valid SHA-256 or HMAC-SHA256 signature' };
	}
	const expectedCommon = baselineCommonDirKey(projectDir, sessionId);
	if (doc.commonDir !== expectedCommon) {
		return { ok: false, error: 'skill hash baseline commonDir binding mismatch' };
	}
	const payload = buildBaselinePayload(doc, doc.vendorIndexSha256 || null, doc.commonDir);
	const canon = canonicalJson(payload);
	const expectedSha = crypto.createHash('sha256').update(canon).digest('hex');
	if (!timingEqualHex(expectedSha, doc.baselineSha256)) {
		return { ok: false, error: 'skill hash baseline SHA-256 integrity mismatch' };
	}
	const key = loadOrCreateHmacKey(false);
	const expectedHmac = crypto.createHmac('sha256', key).update(canon).digest('hex');
	if (!timingEqualHex(expectedHmac, doc.hmacSha256)) {
		return { ok: false, error: 'skill hash baseline HMAC-SHA256 signature invalid (possible tampering)' };
	}
	return { ok: true, baseline: doc };
}

async function loadSkillScanCore(kit) {
	const candidates = [
		path.join(HOME, 'kit-tools', 'skill-scan-core.mjs'),
		kit ? path.join(kit, 'user', 'kit-tools', 'skill-scan-core.mjs') : null,
	].filter(Boolean);
	const found = candidates.find((p) => fs.existsSync(p));
	if (!found) return null;
	return await import(pathToFileURL(found).href);
}

// R2 / v2.7.3 U8: per-session baseline keying (session_id || conversation_id) + vendor-neutral fresh-start
// ('' / 'startup' / 'new') and new-session 'clear' / 'resume' when no baseline exists yet. A fresh session
// establishes its own HMAC-signed baseline ONLY when the tracked skills tree matches clean committed HEAD
// (no uncommitted skill drift). Any uncommitted skill tamper between sessions OR any mid-session
// compact/resume/clear/load/repeat SessionStart drift for an existing session MUST fail closed.
async function recordSkillSessionStart(kit, projectDir, source, sessionId = '') {
	const notices = [];
	try {
		const src = String(source || '').trim().toLowerCase();
		const sid = String(sessionId || '').trim();
		const target = skillBaselineFile(projectDir, sid);
		let targetStat = null;
		try {
			targetStat = fs.lstatSync(target);
		} catch (e) {
			if (e && e.code !== 'ENOENT') throw e;
		}
		const hasExistingBaseline = Boolean(targetStat);
		const isFreshSource = FRESH_START_SOURCES.has(src);
		const isNewClearOrResume = !hasExistingBaseline && CLEAR_OR_RESUME_SOURCES.has(src);
		const allowWrite = isNewClearOrResume || (isFreshSource && (sid ? !hasExistingBaseline : (src !== '' || !hasExistingBaseline)));
		if (!allowWrite) {
			const drift = await checkSkillRehash(kit, projectDir, true, sid);
			if (drift) return { notices: [drift], block: drift };
			return { notices, block: null };
		}
		const core = await loadSkillScanCore(kit);
		if (!core) return { notices, block: null };
		const headCheck = verifyCleanHeadSkillsTree(kit, projectDir);
		if (!headCheck.ok) {
			logHookOpen(projectDir, headCheck.error || 'uncommitted skill drift against HEAD');
			const msg = `Skill supply-chain block: ${headCheck.error} (fail-closed).`;
			return { notices: [msg], block: msg };
		}
		const vendorCheck = verifyCommittedVendorIndex(kit, projectDir, core);
		if (!vendorCheck.ok) {
			logHookOpen(projectDir, vendorCheck.error || 'corrupt vendor-index.json');
			const msg = `Skill supply-chain block: ${vendorCheck.error}`;
			return { notices: [msg], block: msg };
		}
		if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isFile() || targetStat.nlink !== 1)) {
			const msg = 'Skill supply-chain block: skill hash baseline target is a symlink or invalid file (fail-closed).';
			logHookOpen(projectDir, msg);
			return { notices: [msg], block: msg };
		}
		const roots = skillRootsOf(projectDir);
		const snap = core.computeSkillSnapshot(roots);
		const signed = signSkillBaseline(snap, vendorCheck.sha256, projectDir, sid);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
		try {
			fs.writeFileSync(tmp, JSON.stringify(signed) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
			try {
				const stAfter = fs.lstatSync(target);
				if (stAfter.isSymbolicLink() || !stAfter.isFile() || stAfter.nlink !== 1) {
					throw new Error('skill hash baseline target replaced with symlink or invalid file');
				}
			} catch (e) {
				if (e && e.code !== 'ENOENT') throw e;
			}
			fs.renameSync(tmp, target);
		} catch (writeErr) {
			try { fs.unlinkSync(tmp); } catch { /* ignore */ }
			throw writeErr;
		}
		return { notices, block: null };
	} catch (e) {
		const msg = `Skill supply-chain block: scanner failed closed (${e && e.message ? e.message : e}).`;
		logHookOpen(projectDir, `session-start skill scan error: ${e && e.message ? e.message : e}`);
		return { notices: [msg], block: msg };
	}
}

// R2: re-hash live skills against the HMAC-authenticated SessionStart baseline and cross-check committed vendor-index.json.
async function checkSkillRehash(kit, projectDir, strict, sessionId = '') {
	const sid = String(sessionId || '').trim();
	const target = skillBaselineFile(projectDir, sid);
	let st = null;
	try {
		st = fs.lstatSync(target);
	} catch (e) {
		if (e && e.code === 'ENOENT') {
			if (!strict) return null;
			const reason = 'Skill gate blocked: missing SessionStart skill hash baseline (fail-closed).';
			logHookOpen(projectDir, reason);
			return reason;
		}
		const reason = `Skill gate blocked: unreadable skill hash baseline (${e && e.message ? e.message : e}).`;
		logHookOpen(projectDir, reason);
		return reason;
	}
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
		const reason = 'Skill gate blocked: skill hash baseline is a symlink or invalid file.';
		logHookOpen(projectDir, reason);
		return reason;
	}
	try {
		const core = await loadSkillScanCore(kit);
		if (!core) {
			if (!strict) return null;
			const reason = 'Skill gate blocked: skill-scan-core.mjs missing (fail-closed).';
			logHookOpen(projectDir, reason);
			return reason;
		}
		const raw = readRegularFileSafe(target);
		const verified = verifySignedBaseline(raw, projectDir, sid);
		if (!verified.ok) {
			const reason = `Skill gate blocked: ${verified.error} (fail-closed).`;
			logHookOpen(projectDir, reason);
			return reason;
		}
		const vendorCheck = verifyCommittedVendorIndex(kit, projectDir, core);
		if (!vendorCheck.ok) {
			const reason = `Skill gate blocked: ${vendorCheck.error} (fail-closed).`;
			logHookOpen(projectDir, reason);
			return reason;
		}
		if ((verified.baseline.vendorIndexSha256 || null) !== (vendorCheck.sha256 || null)) {
			const reason = 'Skill gate blocked: vendor-index.json drifted from SessionStart baseline (fail-closed).';
			logHookOpen(projectDir, reason);
			return reason;
		}
		const ver = core.verifySkillSnapshot(skillRootsOf(projectDir), verified.baseline);
		if (!ver.ok) {
			const names = (ver.tampered || []).map((t) => `${t.skill} (${t.reason})`).join(', ') || ver.error || 'tampering detected';
			const reason = `Skill gate blocked: mid-session skill tampering detected: ${names}`;
			logHookOpen(projectDir, reason);
			return reason;
		}
		return null;
	} catch (e) {
		const reason = `Skill gate blocked: re-hash verification failed closed (${e && e.message ? e.message : e}).`;
		logHookOpen(projectDir, reason);
		return reason;
	}
}

function sessionStartNotices(kit, projectDir) {
	const notices = [];
	const candidates = [
		path.join(HOME, 'kit-tools', 'kit-launch.cjs'),
		path.join(kit, 'user', 'kit-tools', 'kit-launch.cjs'),
	];
	const launchFile = candidates.find((p) => fs.existsSync(p));
	const launch = launchFile ? (() => { try { return require(launchFile); } catch { return null; } })() : null;
	if (launch && typeof launch.userLayerLag === 'function') {
		const lag = launch.userLayerLag(HOME, projectDir);
		if (lag) notices.push(`Kit user layer lag: ${lag}`);
	}
	if (launch && typeof launch.detectAgentsMdShadow === 'function') {
		const shadowed = launch.detectAgentsMdShadow(projectDir);
		if (Array.isArray(shadowed) && shadowed.length) {
			notices.push(`AGENTS.md is not imported by CLAUDE.md and will be ignored: ${shadowed.join(', ')}. Add @${shadowed[0]} to CLAUDE.md if needed.`);
		}
	}
	const credsExist = fs.existsSync(path.join(HOME, '.credentials.json'));
	const keyVars = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].filter((k) => Boolean(process.env[k]));
	if (credsExist && keyVars.length) {
		notices.push(`Auth coexistence warning: ${keyVars.join(', ')} is set alongside ~/.credentials.json OAuth; non-interactive claude -p uses API key billing unless scrubbed.`);
	}
	if (launch && typeof launch.skillShellDirectives === 'function') {
		const found = launch.skillShellDirectives(projectDir);
		if (Array.isArray(found) && found.length) {
			notices.push(`Skill/command inline shell directives (!) found in: ${found.join(', ')}.`);
		}
	}
	return notices;
}

// The kit library install user copied into kit-tools, loaded only while the entry files and every bundled runtime file
// hash to the install record: a moved kit folder then still reports, and a changed copy is never run.
async function installedLib() {
	try {
		const { files } = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8'));
		if (!files || typeof files !== 'object') return null;
		const runtimeKeys = Object.keys(files).filter((k) => k.startsWith('kit-tools/runtime/'));
		const must = ['kit-tools/kit.mjs', 'kit-tools/verify.mjs', ...runtimeKeys];
		if (!must.every((k) => typeof files[k] === 'string' && files[k].length === 64)) return null;
		const crypto = require('crypto');
		for (const k of must) {
			const file = path.join(HOME, k);
			const st = fs.lstatSync(file);
			if (st.isSymbolicLink() || !st.isFile()) return null;
			const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
			if (files[k] !== hash) return null;
		}
		return await import(pathToFileURL(path.join(HOME, 'kit-tools', 'kit.mjs')).href);
	} catch {
		return null; // missing or unloadable: the kit folder answers
	}
}

async function main() {
	if (MODE !== 'skill-gate' && INPUT && INPUT.source === 'poll_event') return;
	// First, so a missing kit never leaves an armed loop on; its two calls are cut at 3 seconds each, inside the hook's 10.
	// Skill-gate is a read-only PreToolUse check and must never disarm an armed loop.
	if (MODE !== 'skill-gate') loopMode();
	if (MODE === 'prompt') {
		const p = String(INPUT.prompt || '').trimStart();
		if (BLOCKED_PROMPT_RE.test(p)) {
			process.stdout.write(JSON.stringify({
				decision: 'block',
				reason: 'Blocked: /ship, /steward, /claude-approvals, /mcp__*, and non-kit /server:skill prompt invocations are disabled by kit policy.',
			}));
			return;
		}
	}
	if (MODE === 'pre-compact' && isWarmLaneWorker(INPUT) && !warmLaneRollbackActive(INPUT.cwd || PROJECT)) {
		// PreCompact /compact ban on warm-lane workers: emit a structured JSON block decision (some hosts treat
		// PreCompact as non-blocking / fail-open, so both top-level block fields and hookSpecificOutput deny are sent).
		const reason = 'Blocked: /compact is banned on warm-lane workers; rotate via <=4KB capsule instead.';
		process.stdout.write(JSON.stringify({
			decision: 'block',
			continue: false,
			reason,
			stopReason: reason,
			hookSpecificOutput: {
				hookEventName: 'PreCompact',
				permissionDecision: 'deny',
				permissionDecisionReason: reason,
			},
		}));
		return;
	}
	const packet = MODE === 'pre-compact' ? writePacket() : '';
	const stampPath = path.join(HOME, 'kit-install.json');
	let kit = null;
	try { kit = JSON.parse(fs.readFileSync(stampPath, 'utf8')).kitDir || null; } catch { /* no stamp, or not JSON: the full stop below */ }
	// K175: a plugin has no install step, so no stamp names the kit; it ships its own copy at <plugin root>/kit. The build
	// 23b sweep: under a plugin that copy is the kit in use, before any user install's record (one naming a kit that
	// moved full-stopped every prompt, and an older one beat the plugin's own).
	const pluginKit = process.env.CLAUDE_PLUGIN_ROOT ? path.join(process.env.CLAUDE_PLUGIN_ROOT, 'kit') : null;
	if (pluginKit) kit = pluginKit;
	// The installed copy comes first; kitDir is the developer's fallback. Under a plugin its own copy stays in use.
	const installed = pluginKit ? null : await installedLib();
	if (!installed && (!kit || !fs.existsSync(path.join(kit, 'scripts', 'kit.mjs')))) {
		if (MODE === 'skill-gate') {
			const reason = pluginKit
				? `Skill gate blocked: the kit plugin has no kit copy at ${pluginKit.split(path.sep).join('/')} (fail-closed).`
				: `Skill gate blocked: methodology kit not found in ${HOME.split(path.sep).join('/')} (fail-closed).`;
			logHookOpen(PROJECT, reason);
			emitSkillDeny(reason);
			return;
		}
		// A missing kit is a full stop (the owner, 2026-10-31): every prompt is refused with the fix, except a prompt
		// that installs it.
		if (MODE === 'prompt') {
			const prompt = String(INPUT.prompt || '');
			if (/methodology-kit|kit\.mjs/i.test(prompt)) return;
			const where = HOME.split(path.sep).join('/');
			// The kit folder, from this project's install record.
			let kitDir = null;
			try { kitDir = JSON.parse(fs.readFileSync(path.join(PROJECT, '.kit', 'kit-version.json'), 'utf8')).kitDir || null; } catch { /* none */ }
			const install = process.platform === 'win32'
				? `in PowerShell: $env:CLAUDE_CONFIG_DIR='${where}'; node "${kitDir}/scripts/kit.mjs" install user`
				: `CLAUDE_CONFIG_DIR='${where.replace(/'/g, "'\\''")}' node "${kitDir}/scripts/kit.mjs" install user`;
			const steps = kitDir
				? `(1) git -C "${kitDir}" fetch --tags, then check out the newest release tag (git -C "${kitDir}" tag --sort=-v:refname lists it first); (2) ${install}`
				: `(1) in your kit folder, git fetch --tags, then check out the newest release tag; (2) with CLAUDE_CONFIG_DIR set to ${where}, run node <kit folder>/scripts/kit.mjs install user`;
			const reason = pluginKit
				? `Full stop: the kit plugin has no kit copy at ${pluginKit.split(path.sep).join('/')}. Reinstall the kit plugin from its release, then start a fresh session.`
				: `Full stop: the methodology kit is not installed in the Claude config folder ${where}. Install the latest in a terminal: ${steps}. Then start a fresh session.`;
			process.stdout.write(JSON.stringify({ decision: 'block', reason }));
			return;
		}
		emit(`${packet ? `${packet}\n` : ''}Methodology kit not found in the Claude config folder ${HOME.split(path.sep).join('/')} (no kitDir in its kit-install.json). Run "node <kit>/scripts/kit.mjs install user" with CLAUDE_CONFIG_DIR set to that folder.`);
		return;
	}
	const lib = installed || await import(pathToFileURL(path.join(kit, 'scripts', 'kit.mjs')).href);
	const runtimeRoot = path.join(HOME, 'kit-tools', 'runtime');
	if (!kit || !fs.existsSync(path.join(kit, 'VERSION'))) {
		kit = installed && fs.existsSync(path.join(runtimeRoot, 'VERSION')) ? runtimeRoot : (kit || path.join(HOME, 'kit-tools'));
	}
	// Claude Code / Cursor / Grok pass the hook input on stdin; fresh start sources are startup, new, or empty.
	const sessionId = sessionIdOf(INPUT);
	const ctx = { kit, home: HOME, projectDir: PROJECT, source: INPUT.source, session: sessionId };
	if (MODE === 'skill-gate') {
		const gateErr = await checkSkillRehash(kit, PROJECT, true, sessionId);
		if (gateErr) emitSkillDeny(gateErr);
		return;
	}
	if (MODE === 'session-start') {
		const text = lib.sessionStartReport(ctx);
		const skillRes = await recordSkillSessionStart(kit, PROJECT, INPUT.source, sessionId);
		const combined = [text, ...sessionStartNotices(kit, PROJECT), ...(skillRes.notices || [])].filter(Boolean).join('\n');
		if (skillRes.block) {
			process.stdout.write(JSON.stringify({
				decision: 'block',
				continue: false,
				reason: skillRes.block,
				stopReason: skillRes.block,
				systemMessage: combined || skillRes.block,
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext: combined || skillRes.block,
					permissionDecision: 'deny',
					permissionDecisionReason: skillRes.block,
				},
			}));
			return;
		}
		if (combined) emit(combined);
	} else if (MODE === 'prompt') {
		const tamper = await checkSkillRehash(kit, PROJECT, false, sessionId);
		if (tamper) {
			process.stdout.write(JSON.stringify({
				decision: 'block',
				reason: tamper,
				hookSpecificOutput: {
					hookEventName: 'UserPromptSubmit',
					permissionDecision: 'deny',
					permissionDecisionReason: tamper,
				},
			}));
			return;
		}
		// K191: the closeout cue rides the same message; a kit too old to have it says nothing.
		const prompt = String(INPUT.prompt || '');
		// A cue that cannot be recorded (git's folder read-only, say) is dropped alone; the rest of the reply still goes.
		let cue = '';
		try { cue = typeof lib.closeoutCue === 'function' ? lib.closeoutCue({ ...ctx, prompt }) : ''; } catch { cue = ''; }
		// K192: the rule a message names, in the rule's own words.
		const rules = typeof lib.ruleCues === 'function' ? lib.ruleCues({ kit, prompt }) : '';
		// U6: the banner comes from the kit's small scripts/kit-prompt.mjs when it has one, else from kit.mjs itself.
		let banner;
		const promptFile = path.join(kit, 'scripts', 'kit-prompt.mjs');
		if (!(installed && typeof lib.promptCheckReport === 'function') && fs.existsSync(promptFile)) {
			const mod = await import(pathToFileURL(promptFile).href);
			const report = typeof mod.promptCheckReport === 'function' ? mod.promptCheckReport : mod.default;
			banner = report(ctx);
		} else banner = lib.promptCheckReport(ctx);
		const text = [banner, cue, rules].filter(Boolean).join('\n');
		if (text) emit(text);
	} else if (MODE === 'pre-compact') {
		emit(`${packet}\n${lib.preCompactReport(ctx)}`);
	}
}

main().catch((e) => {
	const msg = e && e.message ? e.message : String(e);
	if (MODE === 'skill-gate') {
		const reason = `Skill gate blocked: hook error (${msg}) (fail-closed).`;
		logHookOpen(PROJECT, reason);
		emitSkillDeny(reason);
		process.stderr.write(`${reason}\n`);
		process.exitCode = 2;
		return;
	}
	if (MODE !== 'prompt') emit(`Methodology kit hook skipped: ${msg}`);
	process.exitCode = 0;
});
