// The kit gate (rule:kit-standards item 13). A missing kit is a full stop (the owner, 2026-10-31): the kit flow is how
// all work here is done, so a session in a folder without the kit refuses every prompt until the kit is installed.
//
// UserPromptSubmit, wired by `kit.mjs install user` into the Claude config folder's settings.json, so it runs in every
// folder - even one with no kit files to carry a hook. A prompt goes through when: the project has a kit install
// record (.kit/kit-version.json; its own hook checks the rest), the folder is the kit itself, the folder opted out
// with .kit/no-kit, or the prompt is the fix (it names methodology-kit or kit.mjs). Anything unexpected lets the
// prompt through.
const fs = require('fs');
const path = require('path');
// Loaded inside the try at the bottom (K463): a load crash answers by the tier, not as a bare exit 1.
let safeSpawn = null;

// K375 (U10): a crash in this hook obeys its tier. hook-error.cjs decides (small: the prompt goes through and the row is
// logged); with the helper missing the call is refused and one row is written, found with fs reads only (no child
// process). callCwd is the prompt's cwd, set once the input is read; the process cwd stands in for an unread input.
const HOOK = 'kit-gate';
let callCwd = process.cwd();

// The git common dir of `from`, from fs reads only: a folder's .git is the common dir; a "gitdir:" file names a worktree's
// folder, whose commondir file names the common one. Null when `from` is in no repo.
function commonDirFs(from) {
	let dir = path.resolve(String(from));
	for (;;) {
		const dotGit = path.join(dir, '.git');
		if (fs.existsSync(dotGit)) {
			if (fs.statSync(dotGit).isDirectory()) return dotGit;
			const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
			if (!m) return null;
			const gitdir = path.resolve(dir, m[1].trim());
			try { return path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim()); } catch { return gitdir; }
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

// K463: this hook's own tier, read straight from holds.json with fs alone (a broken helper must not hide it). Null when the
// file cannot be read or parsed, or holds no row for this hook.
function holdTier() {
	try {
		const holds = JSON.parse(fs.readFileSync(path.join(__dirname, 'holds.json'), 'utf8')).holds;
		const row = Array.isArray(holds) ? holds.find((h) => h && h.id === HOOK) : null;
		return row ? row.tier : null;
	} catch { return null; }
}

// One row for a crash the helper cannot record, written with fs reads only; a failure to write it is swallowed.
function logCrash(error, cause) {
	try {
		const dir = commonDirFs(callCwd);
		if (dir) fs.appendFileSync(path.join(dir, 'kit-guard-open.log'), `${JSON.stringify({ kind: 'hook-error', id: 'hook-error', hook: `${HOOK}.cjs`, error: `${cause}: ${String((error && error.message) || error).split('\n')[0]}`, at: new Date().toISOString() })}\n`);
	} catch { /* the refusal stands without its row */ }
}

// The refusal for stderr when this hook's crash is a deny, or null when its tier lets the prompt through.
function failed(error) {
	const tier = holdTier();
	// No readable tier: nothing says how this crash counts, so the prompt goes through with its row.
	if (!tier) {
		logCrash(error, 'holds.json has no readable kit-gate tier');
		return null;
	}
	let helper = null;
	try { helper = require('./hook-error.cjs'); } catch { helper = null; }
	// A small tier lets the prompt through; the helper logs the row when it loads.
	if (tier === 'small') {
		if (helper) helper.onError(HOOK, error, callCwd); else logCrash(error, 'hook-error.cjs is missing');
		return null;
	}
	if (helper) {
		const answer = helper.onError(HOOK, error, callCwd);
		return answer ? answer.hookSpecificOutput.permissionDecisionReason : null;
	}
	logCrash(error, 'hook-error.cjs is missing');
	return 'hook error: lead review: hook-error.cjs is missing';
}

/**
 * Whether the guard launcher the user settings run is missing or cannot load (V3, 1.25.1). Its entry blocks on
 * failure (the owner's pick, 2026-11-11: a broken guard never lets a call through), so every tool call in every folder
 * stops; this says why, and what to run, before the session finds out one refused call at a time.
 */
function launcherBroken(home) {
	let s;
	try { s = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')); } catch { return ''; }
	if (!JSON.stringify((s && s.hooks && s.hooks.PreToolUse) || '').includes('kit-launch.cjs')) return '';
	const f = path.join(home, 'kit-tools', 'kit-launch.cjs');
	if (!fs.existsSync(f)) return 'missing';
	try { new (require('vm').Script)(fs.readFileSync(f, 'utf8'), { filename: f }); } catch { return 'broken (it does not load)'; }
	// Its entry names node by the path install user recorded (B14): a node moved or upgraded since fails every call.
	let node = null;
	try { node = JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')).node || null; } catch { /* none */ }
	if (node && !fs.existsSync(node)) {
		// A checked stand-in, named for the repair only: the entries still name the recorded node.
		let other = null;
		try { other = require(f).resolveNode({ recorded: node }); } catch { /* none to name */ }
		const repair = other ? `; run install user again with ${String(other).split(path.sep).join('/')}` : '';
		return `started by a node that is no longer there (${String(node).split(path.sep).join('/')}; moved or upgraded since install user${repair})`;
	}
	return '';
}

// The phase card (K374 S2 to S4): the first prompt of each session in a repo that holds a lead state record prints one
// line with the phase, the next step, the owed count and the VERDICT of lead-state check. It never blocks a prompt.
const LEAD_STATE = path.join(__dirname, '..', 'kit-tools', 'lead-state.mjs');
const CARD_DIR = 'kit-phase-card';

// The newest plans/<folder>/lead-state.json of the repo, or null when there is none.
function recordOf(root) {
	let best = null;
	let names = [];
	try { names = fs.readdirSync(path.join(root, 'plans')); } catch { return null; }
	for (const n of names) {
		const file = path.join(root, 'plans', n, 'lead-state.json');
		let mtime;
		try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
		if (!best || mtime > best.mtime) best = { file, mtime };
	}
	return best ? best.file : null;
}

// One row {at, hook, cause} in the git common folder's kit-guard-open.log; a failure to write it is swallowed.
function logRow(common, cause) {
	try {
		fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'kit-gate', cause: String(cause).slice(0, 120) })}\n`);
	} catch { /* the row is lost; the card line still prints */ }
}

const BLOCKED_PROMPT_RE = /^\/(?:ship|ship-local|steward|claude-approvals)(?:$|\s)|^\/mcp__[^\s]+|^\/(?!kit:)[A-Za-z0-9_.-]+:[^\s]+/i;
const UNFAMILIAR_NOTICE = 'Kit: this repository has no kit install record; repo-local setup scripts, lifecycle installs, and destructive or outward shell commands require read-first or owner approval.';
const WIN = process.platform === 'win32';

function realFs(p) {
	try { return fs.realpathSync.native(path.resolve(String(p))); } catch { return path.resolve(String(p)); }
}

function sameFsPath(a, b) {
	const ra = realFs(a);
	const rb = realFs(b);
	return WIN ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isVerifiedSelfHost(root, gateHome) {
	if (!fs.existsSync(path.join(root, 'scripts', 'kit.mjs')) || !fs.existsSync(path.join(root, 'rules')) || !fs.existsSync(path.join(root, 'kit.config.json'))) return false;
	let kitDir = null;
	try { kitDir = JSON.parse(fs.readFileSync(path.join(gateHome, 'kit-install.json'), 'utf8')).kitDir || null; } catch { /* none */ }
	if (!kitDir) return false;
	if (sameFsPath(root, kitDir)) return true;
	const rootCommon = commonDirFs(root);
	const kitCommon = commonDirFs(kitDir);
	return Boolean(rootCommon && kitCommon && sameFsPath(rootCommon, kitCommon));
}

function unfamiliarGateNotice(root, gateHome, input) {
	const has = (f) => fs.existsSync(path.join(root, f));
	const isRepo = commonDirFs(root) !== null || has('CLAUDE.md') || has('package.json');
	if (!isRepo || has('.kit/kit-version.json') || isVerifiedSelfHost(root, gateHome)) return '';
	const sid = String((input && input.session_id) || 'default').replace(/[^\w.-]/g, '_');
	// Repo-source runs without KIT_CLAUDE_HOME must not write kit-guard markers into <repo>/user/.
	const markerBase = path.basename(gateHome) === 'user' && !process.env.KIT_CLAUDE_HOME ? (process.env.CLAUDE_CONFIG_DIR || require('os').tmpdir()) : gateHome;
	const markerDir = fs.existsSync(markerBase) ? path.join(markerBase, 'kit-guard') : path.dirname(markerBase);
	const markerFile = path.join(markerDir, 'kit-unfamiliar-sessions.json');
	const key = `gate:${realFs(root)}\0${sid}`;
	let seen = {};
	try { seen = JSON.parse(fs.readFileSync(markerFile, 'utf8')); } catch { seen = {}; }
	if (!seen || typeof seen !== 'object' || Array.isArray(seen)) seen = {};
	if (seen[key]) return '';
	seen[key] = new Date().toISOString();
	try {
		const isLink = fs.existsSync(markerDir) && fs.lstatSync(markerDir).isSymbolicLink();
		if (!isLink) {
			fs.mkdirSync(markerDir, { recursive: true });
			fs.writeFileSync(markerFile, JSON.stringify(seen));
		}
	} catch { /* best-effort once-per-session marker */ }
	const hookEventName = (input && typeof input.hook_event_name === 'string' && input.hook_event_name) || 'UserPromptSubmit';
	return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: UNFAMILIAR_NOTICE } });
}

function normPathItem(p) {
	let s = String(p || '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').toLowerCase();
	while (s.includes('/./')) s = s.replace('/./', '/');
	return s;
}

function countDisjointGroups(fileLists) {
	if (!Array.isArray(fileLists) || fileLists.length < 2) return fileLists ? fileLists.length : 0;
	const parent = fileLists.map((_, i) => i);
	const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
	const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
	const owner = new Map();
	for (let i = 0; i < fileLists.length; i++) {
		for (const f of fileLists[i]) {
			if (!f) continue;
			if (owner.has(f)) union(i, owner.get(f));
			else owner.set(f, i);
		}
	}
	return new Set(fileLists.map((_, i) => find(i))).size;
}

function readyWaveDirective(root, rec) {
	if (!rec || typeof rec.plan !== 'string') return '';
	const planPath = path.join(root, rec.plan);
	const lanesPath = path.join(path.dirname(planPath), 'lanes.jsonl');
	let disjointFileLanes = 0;
	if (fs.existsSync(lanesPath)) {
		const laneLists = [];
		try {
			for (const line of fs.readFileSync(lanesPath, 'utf8').split(/\r?\n/)) {
				if (!line.trim()) continue;
				let row;
				try { row = JSON.parse(line); } catch { continue; }
				if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
				if (row.nofile || !Array.isArray(row.files) || row.files.length === 0) continue;
				const norm = [...new Set(row.files.map(normPathItem).filter(Boolean))];
				if (norm.length) laneLists.push(norm);
			}
		} catch { /* unreadable lanes.jsonl falls back safely */ }
		if (laneLists.length > 0) disjointFileLanes = countDisjointGroups(laneLists);
	}
	let disjointReadyUnits = 0;
	let planText = '';
	try { planText = fs.readFileSync(planPath, 'utf8'); } catch { planText = ''; }
	if (planText) {
		const lines = planText.split(/\r?\n/);
		const unitsIdx = lines.findIndex((l) => /^##\s+Units\b/i.test(l.trim()));
		if (unitsIdx >= 0) {
			const merged = new Set((Array.isArray(rec.merged) ? rec.merged : []).map((x) => String(x || '').trim()));
			let colId = -1;
			let colFiles = -1;
			let colRuns = -1;
			const unitLists = [];
			for (let i = unitsIdx + 1; i < lines.length; i++) {
				const line = lines[i].trim();
				if (/^#{1,6}\s/.test(line)) break;
				if (!line.startsWith('|')) continue;
				const cells = line.split('|').slice(1, -1).map((c) => c.trim());
				if (!cells.length) continue;
				if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
				if (colId < 0) {
					colId = cells.findIndex((c) => /^id$/i.test(c));
					colFiles = cells.findIndex((c) => /^files$/i.test(c));
					colRuns = cells.findIndex((c) => /^runs$/i.test(c));
					continue;
				}
				if (colFiles < 0) continue;
				const id = (cells[colId] || '').trim();
				const filesCell = (cells[colFiles] || '').trim();
				const runsCell = colRuns >= 0 ? (cells[colRuns] || '').trim() : '';
				if (!id || merged.has(id)) continue;
				if (/\balone\b/i.test(runsCell)) continue;
				const deps = /\bafter\b/i.test(runsCell) ? [...runsCell.matchAll(/\b(U\d+[a-z]?)\b/gi)].map((m) => m[1]) : [];
				if (deps.length && deps.some((d) => !merged.has(d))) continue;
				const files = [...filesCell.matchAll(/`([^`]+)`/g)].map((m) => normPathItem(m[1])).filter((f) => f && f !== 'no file' && /[./]/.test(f));
				if (!files.length) continue;
				unitLists.push([...new Set(files)]);
			}
			if (unitLists.length > 0) disjointReadyUnits = countDisjointGroups(unitLists);
		}
	}
	const workers = Math.min(4, Math.max(disjointReadyUnits, disjointFileLanes));
	return workers >= 2 ? `DISPATCH_MODE: PARALLEL_SWARM (workers=${workers}, hardCap=8, isolation=worktree)` : '';
}

function isNonGitT3Scratch(cwd) {
	if (commonDirFs(cwd) !== null) return false;
	const userHome = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
	if (!userHome) return false;
	const scratchRoot = path.join(userHome, '.t3', 'scratch');
	if (!fs.existsSync(scratchRoot)) return false;
	let realRoot;
	let realCwd;
	try {
		realRoot = fs.realpathSync.native(scratchRoot);
		realCwd = fs.realpathSync.native(path.resolve(String(cwd)));
	} catch {
		return false;
	}
	const rel = path.relative(realRoot, realCwd);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The card for this session's first prompt, or '' when there is nothing to show (no record, a later prompt, no session id).
function phaseCard(root, input) {
	const file = recordOf(root);
	const sid = String(input.session_id || '');
	if (!file || !sid) return '';
	const g = safeSpawn.gitRead(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
	if (g.status !== 0) return '';
	const common = g.stdout.trim();
	const marker = path.join(common, CARD_DIR, sid.replace(/[^\w.-]/g, '_'));
	if (fs.existsSync(marker)) return '';
	try { fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, ''); } catch { /* a repeat card is the worst case */ }
	let rec;
	try {
		rec = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (!rec || !Array.isArray(rec.owed) || typeof rec.plan !== 'string') throw new Error('the record has no owed list or plan');
	} catch (e) {
		logRow(common, e.message);
		return 'lead state unreadable: run lead-state check';
	}
	const r = require('child_process').spawnSync(process.execPath, [LEAD_STATE, 'check', path.join(root, rec.plan)], { encoding: 'utf8', timeout: 60000, windowsHide: true });
	const verdict = /^VERDICT: .*$/m.exec(String(r.stdout || ''));
	const base = `lead state: phase ${rec.phase || 'none'}; next: ${rec.next || 'none'}; owed: ${rec.owed.length}; ${verdict ? verdict[0] : 'VERDICT: unknown'}`;
	const directive = readyWaveDirective(root, rec);
	return directive ? `${base}\n${directive}` : base;
}

// #181 Memory Canary + #176 C2 Owner Intent fail-closed gate (U8 carry-over).
// Always binds explicit non-wildcard requiredScope, derives repoRoot+commonDir+HEAD from git,
// passes killOpts so leaked/invalid canaries trip L1 kill-switch, and rejects caller keyPath/now.
function readOwnerMemoryGuardsConfig(spawn, repoRoot) {
	for (const ref of ['origin/main', 'main', 'HEAD']) {
		const rev = spawn.gitRead(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' });
		if (rev.status !== 0 || !rev.stdout.trim()) continue;
		const shown = spawn.gitRead(repoRoot, ['show', `${rev.stdout.trim()}:kit.config.json`], { encoding: 'utf8' });
		if (shown.status !== 0 || !shown.stdout) return { ok: true, requireCanary: false, requireIntent: false };
		try {
			const cfg = JSON.parse(shown.stdout);
			const mg = cfg && typeof cfg === 'object' && cfg.memoryGuards && typeof cfg.memoryGuards === 'object' ? cfg.memoryGuards : null;
			return {
				ok: true,
				requireCanary: Boolean(mg && mg.requireCanary === true),
				requireIntent: Boolean(mg && mg.requireIntent === true),
			};
		} catch {
			return { ok: false, code: 'CONFIG_FAULT', reason: `corrupt kit.config.json at ${ref}` };
		}
	}
	return { ok: true, requireCanary: false, requireIntent: false };
}

function verifyGateMemoryGuards(cwd, opts = {}) {
	if (!opts || typeof opts !== 'object') {
		return { ok: false, allowed: false, code: 'INVALID_OPTIONS', reason: 'invalid guard options' };
	}
	if ((Object.prototype.hasOwnProperty.call(opts, 'keyPath') && opts.keyPath !== undefined)
		|| (Object.prototype.hasOwnProperty.call(opts, 'now') && opts.now !== undefined)) {
		return { ok: false, allowed: false, code: 'FORBIDDEN_CALLER_OVERRIDE', reason: 'caller-supplied keyPath or now is forbidden' };
	}
	const requiredScope = opts.requiredScope !== undefined && opts.requiredScope !== null
		? String(opts.requiredScope)
		: 'kit-gate:prompt';
	if (!requiredScope.trim() || requiredScope !== requiredScope.trim() || requiredScope.includes('*')) {
		return { ok: false, allowed: false, code: 'WILDCARD_SCOPE_REJECTED', reason: 'explicit non-wildcard requiredScope is required' };
	}
	const spawn = safeSpawn || require('./safe-spawn.cjs');
	const topRes = spawn.gitRead(cwd, ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	const repoRoot = topRes.status === 0 && topRes.stdout.trim() ? path.resolve(topRes.stdout.trim()) : null;
	const commonDir = repoRoot ? commonDirFs(repoRoot) : commonDirFs(cwd);
	if (!repoRoot || !commonDir) {
		if (opts.requireCanary || opts.requireIntent) {
			return { ok: false, allowed: false, code: 'MISSING_GIT_CONTEXT', reason: 'cannot derive repoRoot and commonDir from git' };
		}
		return { ok: true, allowed: true, skipped: true, code: null, reason: null };
	}
	const ownerCfg = readOwnerMemoryGuardsConfig(spawn, repoRoot);
	if (!ownerCfg.ok) {
		return { ok: false, allowed: false, code: ownerCfg.code, reason: ownerCfg.reason };
	}
	const scopeSlug = requiredScope.replace(/[^a-zA-Z0-9._-]+/g, '_');
	const canaryPath = opts.canaryReceiptPath ? path.resolve(opts.canaryReceiptPath) : path.join(commonDir, 'kit-memory', 'canary-receipt.json');
	const intentPath = opts.intentPath ? path.resolve(opts.intentPath) : path.join(commonDir, 'kit-memory', `owner-intent-${scopeSlug}.json`);
	const hasCanary = Boolean(fs.lstatSync(canaryPath, { throwIfNoEntry: false }));
	const hasIntent = Boolean(fs.lstatSync(intentPath, { throwIfNoEntry: false }));
	const needCanary = Boolean(hasCanary || opts.requireCanary === true || ownerCfg.requireCanary);
	const needIntent = Boolean(hasIntent || opts.requireIntent === true || ownerCfg.requireIntent);
	if (!needCanary && !needIntent) {
		return { ok: true, allowed: true, skipped: true, code: null, reason: null };
	}
	const claudeHome = opts.claudeHome || process.env.KIT_CLAUDE_HOME || path.dirname(__dirname);
	const headRes = spawn.gitRead(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], { encoding: 'utf8' });
	const expectedHeadSha = headRes.status === 0 ? headRes.stdout.trim() : '';
	let memoryLifecycle;
	let memoryKill;
	try {
		memoryLifecycle = require('../kit-tools/memory-lifecycle.mjs');
		memoryKill = require('../kit-tools/memory-kill.mjs');
	} catch (err) {
		logRow(commonDir, `memory guard module load failed: ${err && err.message}`);
		return { ok: false, allowed: false, code: 'MEMORY_GUARD_UNAVAILABLE', reason: 'memory lifecycle or kill module unavailable' };
	}
	try {
		memoryKill.isMemoryKilled({ repoRoot, claudeHome });
	} catch (err) {
		logRow(commonDir, `memory kill check fault: ${err && err.message}`);
		return { ok: false, allowed: false, code: (err && err.code) || 'KILL_STATE_FAULT', reason: String((err && err.message) || err) };
	}
	const killOpts = { repoRoot, claudeHome };
	const guard = memoryLifecycle.verifyLifecycleGuards({
		repoRoot,
		commonDir,
		claudeHome,
		expectedHeadSha,
		requiredScope,
		requireCanary: needCanary,
		requireIntent: needIntent,
		canaryReceiptPath: needCanary ? canaryPath : undefined,
		intentPath: needIntent ? intentPath : undefined,
		killOpts,
	});
	if (!guard.ok) {
		logRow(commonDir, `memory guard denied: ${guard.code || guard.reason}`);
	}
	return guard;
}

// Intake #204: delegate Claude prompt-stage memory hook routing to the thin vendor-neutral adapter.
// Default origin/main:kit.config.json memoryPromptRoute is "shadow" (0 B delivered); kill tamper/del exits 2.
function delegateClaudeMemoryHook(root, gateHome, input) {
	let adapter;
	try {
		adapter = require('../kit-tools/memory-adapters/claude.mjs');
	} catch (err) {
		if (err && (err.code === 'MODULE_NOT_FOUND' || /Cannot find module/.test(String(err.message || '')))) {
			return { ok: true, skipped: true, text: '', bytes: 0, output: null };
		}
		const common = commonDirFs(root);
		if (common) logRow(common, `claude memory adapter load fault: ${err && err.message}`);
		return { ok: false, fault: true, ch1: 'mem:off(fault)', text: '', bytes: 0, output: null };
	}
	return adapter.runClaudeMemoryHook({
		hook_event_name: (input && typeof input.hook_event_name === 'string' && input.hook_event_name) || 'UserPromptSubmit',
		cwd: root,
		prompt: String((input && input.prompt) || ''),
		session_id: String((input && input.session_id) || ''),
	}, { claudeHome: gateHome });
}

function main() {
	const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
	callCwd = input.cwd || callCwd;
	const gateHome = process.env.KIT_CLAUDE_HOME || path.dirname(__dirname);
	const broken = launcherBroken(gateHome);
	if (broken) {
		let kit = null;
		try { kit = JSON.parse(fs.readFileSync(path.join(gateHome, 'kit-install.json'), 'utf8')).kitDir || null; } catch { /* none */ }
		const where = path.join(gateHome, 'kit-tools', 'kit-launch.cjs').split(path.sep).join('/');
		process.stdout.write(JSON.stringify({
			decision: 'block',
			reason: `The kit guard launcher (${where}) is ${broken}, so Claude Code blocks every tool call in every folder: a broken guard never lets a call through. Repair it in a terminal from the release copy: node "${kit || '<kit folder>'}/scripts/kit.mjs" install user`,
		}));
		return;
	}
	if (input && input.source === 'poll_event') return;
	const promptText = String(input.prompt || '').trimStart();
	if (BLOCKED_PROMPT_RE.test(promptText)) {
		process.stdout.write(JSON.stringify({
			decision: 'block',
			reason: 'Blocked: /ship, /steward, /claude-approvals, /mcp__*, and non-kit /server:skill prompt invocations are disabled by kit policy.',
		}));
		return;
	}
	const cwd = input.cwd || process.cwd();
	if (/methodology-kit|kit\.mjs/i.test(String(input.prompt || ''))) {
		if (!isNonGitT3Scratch(cwd)) {
			const topPre = safeSpawn.gitRead(cwd, ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
			const rootPre = topPre.status === 0 ? topPre.stdout.trim() : cwd;
			const notice = unfamiliarGateNotice(rootPre, gateHome, input);
			if (notice) process.stdout.write(`${notice}\n`);
		}
		return;
	}
	if (isNonGitT3Scratch(cwd)) return;
	// git from node's own folder, never the folder of the prompt (build 23).
	const top = safeSpawn.gitRead(cwd, ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	const root = top.status === 0 ? top.stdout.trim() : cwd;
	const has = (f) => fs.existsSync(path.join(root, f));
	if (has('.kit/kit-version.json') || has('.kit/no-kit') || (has('scripts/kit.mjs') && has('rules'))) {
		const memGuard = verifyGateMemoryGuards(root, {
			requiredScope: 'kit-gate:prompt',
			claudeHome: gateHome,
			requireCanary: Boolean(input && input.requireMemoryGuards === true),
			requireIntent: Boolean(input && input.requireMemoryGuards === true),
		});
		if (!memGuard.ok) {
			process.stdout.write(JSON.stringify({
				decision: 'block',
				reason: `kit-gate memory guard refused: ${memGuard.code || memGuard.reason || 'denied'}`,
			}));
			return;
		}
		const card = phaseCard(root, input);
		if (card) process.stdout.write(`${card}\n`);
		else {
			const notice = unfamiliarGateNotice(root, gateHome, input);
			if (notice) process.stdout.write(`${notice}\n`);
		}
		if (!has('.kit/no-kit')) {
			const memHook = delegateClaudeMemoryHook(root, gateHome, input);
			if (memHook && memHook.bytes > 0 && memHook.output) {
				process.stdout.write(`${JSON.stringify(memHook.output)}\n`);
			}
		}
		return;
	}
	const where = root.split(path.sep).join('/');
	// The kit folder, from this config folder's install record (this file sits in <config folder>/kit-hooks/).
	const home = process.env.KIT_CLAUDE_HOME || path.dirname(__dirname);
	let kitDir = null;
	try { kitDir = JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')).kitDir || null; } catch { /* none */ }
	// A pull moves the kit folder off its release tag, and install then refuses it, so the step names the tag.
	const pull = kitDir ? `git -C "${kitDir}" fetch --tags, then check out the newest release tag (git -C "${kitDir}" tag --sort=-v:refname lists it first)`
		: 'in your kit folder, git fetch --tags, then check out the newest release tag';
	// K175: under the plugin the skill carries the plugin's prefix.
	const skill = process.env.CLAUDE_PLUGIN_ROOT ? '/kit:methodology-kit' : '/methodology-kit';
	process.stdout.write(JSON.stringify({
		decision: 'block',
		reason: `Full stop: this folder (${where}) has no methodology kit. To install the latest: (1) in a terminal, ${pull}; (2) send ${skill} existing here (or ${skill} new for a fresh project), and Claude installs it. To work here without the kit, create .kit/no-kit in this folder.`,
	}));
}

module.exports = { verifyGateMemoryGuards, delegateClaudeMemoryHook };

// A crash obeys the tier: small lets the prompt through (the row is logged); a tier that denies writes exit 2 and the reason.
if (require.main === module) {
	try {
		safeSpawn = require('./safe-spawn.cjs');
		main();
	} catch (error) {
		if (error && error.exitCode === 2 && error.hookFault === true) {
			logCrash(error, 'memory kill switch fault');
			process.stderr.write(`${String(error.message || error)}\n`);
			process.exitCode = 2;
			return;
		}
		const reason = failed(error);
		if (reason) {
			process.stderr.write(`${reason}\n`);
			process.exitCode = 2;
		}
	}
}
