// The builder's edit fence (rule:agent-role-table): a PreToolUse hook on Edit and Write in the builder role file. #202-E2E R1 adds
// the top-level Lead's read-only rule (leadReadOnly below; shadow until leadEditFence reads "enforce" in the base kit.config.json).
// A builder works in its own git worktree; an edit outside it would land in someone else's checkout. When the
// worktree has a unit file list (one path per line, relative to the worktree) at `git rev-parse --git-path
// kit-unit-files.txt`, edits are also kept to that list, shell writes included. That path is inside the worktree's own
// git folder, so the list is never committed and binds only its own worktree. A builder spawned into a new worktree gets
// its list from the signed ticket the spawn hook staged, on its first call only. Exit 2 blocks the tool call and tells the
// builder why; a crash in the fence answers by its tier (K375, below), and the checker and the lead's integration still
// review the unit.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
// The kit modules load inside the try at the bottom (K375 S1F3): a load crash answers by the tier, not as a bare exit 1.
let safeSpawn = null;
let whyRule = null;
let shadowCore = null;
let commonDirFs = () => null;

// K375 (U10): a crash in this hook obeys its tier. hook-error.cjs decides (a deny under high); with the helper missing the
// call is refused and one row is written, found with fs reads only (no child process, so a stubbed or planted git cannot
// stop the row). `where` is the call's cwd, set once the input is read; the process cwd stands in for an unread input.
const HOOK = 'edit-fence';
let where = process.cwd();

// The refusal for stderr when this hook's crash is a deny, or null when its tier lets the call through.
function failed(error) {
	if (!shadowCore) { try { shadowCore = require('./hook-shadow-core.cjs'); } catch { shadowCore = null; } }
	if (shadowCore) return shadowCore.failedHook(HOOK, error, where);
	let helper = null;
	try { helper = require('./hook-error.cjs'); } catch { helper = null; }
	if (helper) {
		const answer = helper.onError(HOOK, error, where);
		return answer ? answer.hookSpecificOutput.permissionDecisionReason : null;
	}
	try {
		let dir = path.resolve(String(where));
		let gitDir = null;
		for (;;) {
			const dotGit = path.join(dir, '.git');
			if (fs.existsSync(dotGit)) {
				if (fs.statSync(dotGit).isDirectory()) { gitDir = dotGit; break; }
				const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
				if (m) {
					const gd = path.resolve(dir, m[1].trim());
					try { gitDir = path.resolve(gd, fs.readFileSync(path.join(gd, 'commondir'), 'utf8').trim()); } catch { gitDir = gd; }
				}
				break;
			}
			const up = path.dirname(dir);
			if (up === dir) break;
			dir = up;
		}
		if (gitDir) fs.appendFileSync(path.join(gitDir, 'kit-guard-open.log'), `${JSON.stringify({ kind: 'hook-error', id: 'hook-error', hook: `${HOOK}.cjs`, error: `hook-error.cjs is missing: ${String((error && error.message) || error).split('\n')[0]}`, at: new Date().toISOString() })}\n`);
	} catch { /* the refusal stands without its row */ }
	return 'hook error: lead review: hook-error.cjs is missing';
}

// Roles whose edits need the lead's file list (their role bodies say so); with none, the edit is refused (E-1: a builder is
// held too, so a unit started before its list was written edits nothing).
// A plugin role is named kit:builder, so a role matches by its last name after a colon, as sweep-guard matches it.
const LISTED_ROLE = /(^|:)(builder|tester|writer)$/i;
const BUILDER_ROLE = /(^|:)builder$/i;
const TESTER_ROLE = /(^|:)tester$/i;
const BUILDER_TESTER_ROLE = /(^|:)(builder|tester)$/i;
const SHELL_TOOL = /^(Bash|PowerShell)$/;
// U4 (build 24): the unit list's name. A builder edits neither a test file (why-rule.cjs's isTestFile) nor the list,
// whatever list there is.
const LIST = 'kit-unit-files.txt';
const TELEMETRY_MEMORY_FENCE_RE = /(?:^|[\\/])(?:\.git[\\/])?(?:kit-events\.jsonl$|kit-agent-model\.log$|kit-memory(?:[\\/]|$)|(?:kit-guard[\\/][^\\/]+[\\/])?(?:lead-keys\.json|rail-kill(?:\.json)?)$|(?:lead-keys\.json|rail-kill(?:\.json)?|kit-recovery-receipt\.json|kit-off-rail\.json|kit-hook-snag\.json|kit-fix-rounds\.jsonl)$)/i;
const FENCED_TOKEN_RE = /(?:^|[\s'"`\\/:=;,({[])(?:kit-events\.jsonl|kit-agent-model\.log|kit-memory(?:[\\/]|$|\s|['"`])|lead-keys\.json|rail-kill(?:\.json)?|kit-recovery-receipt\.json|kit-off-rail\.json|kit-hook-snag\.json|kit-fix-rounds\.jsonl)(?=$|[\s'"`\\/:;,)}\]])/i;
const isTelemetryMemoryPath = (p) => TELEMETRY_MEMORY_FENCE_RE.test(String(p || '').replace(/\\/g, '/'));

function foldTelemetryCommand(cmd) {
	let s = String(cmd || '');
	for (let i = 0; i < 4; i++) {
		const next = s
			.replace(/''|""/g, '')
			.replace(/(['"`])\s*\+\s*\1/g, '')
			.replace(/['"`]\s*\+\s*['"`]/g, '');
		if (next === s) break;
		s = next;
	}
	const vars = new Map();
	for (const m of s.matchAll(/(?:^|[;\n&|]\s*)(?:export\s+|local\s+|const\s+|let\s+|var\s+)?([A-Za-z_]\w*)\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|'"]+))/g)) {
		vars.set(m[1], m[2] ?? m[3] ?? m[4] ?? '');
	}
	if (vars.size) {
		s = s.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => (vars.has(a || b) ? vars.get(a || b) : m));
	}
	return s;
}

// The real path, through any symlink or junction: git reports the worktree's real path, so the target must be
// compared the same way. A file not yet written resolves through its nearest existing folder.
function real(p) {
	const rest = [];
	while (!fs.existsSync(p) && path.dirname(p) !== p) { rest.unshift(path.basename(p)); p = path.dirname(p); }
	return path.join(fs.realpathSync.native(p), ...rest);
}

// One spelling for a path inside the worktree: forward slashes, no leading ./, and no case on Windows.
const norm = (p) => {
	const s = p.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
	return process.platform === 'win32' ? s.toLowerCase() : s;
};

const listOf = (listFile) => fs.readFileSync(listFile, 'utf8').split(/\r?\n/).map(norm).filter((p) => p && !p.startsWith('#'));
const outsideOf = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

function listMetaOf(listFile) {
	const meta = {};
	for (const line of fs.readFileSync(listFile, 'utf8').split(/\r?\n/)) {
		const t = line.trim();
		if (!t.startsWith('#')) continue;
		const m = /^#\s*(lane|role|epoch|worktree)\s+(.+)$/i.exec(t);
		if (m) meta[m[1].toLowerCase()] = m[2].trim();
	}
	return meta;
}

// Verify optional # lane / # role / # epoch / # worktree metadata embedded in kit-unit-files.txt.
function laneBindRefusal(input, root, listFile) {
	if (!listFile || !fs.existsSync(listFile)) return 0;
	const meta = listMetaOf(listFile);
	if (!meta.lane && !meta.role && !meta.epoch && !meta.worktree) return 0;
	const callerRole = String(input.agent_type || '').toLowerCase().split(':').pop();
	if (meta.role && callerRole && LISTED_ROLE.test(String(input.agent_type || '')) && callerRole !== meta.role.toLowerCase()) {
		return refuse('Blocked: ', callerRole, ` does not match bound list role ${meta.role}.`);
	}
	if (meta.worktree) {
		try {
			if (norm(real(meta.worktree)) !== norm(root)) {
				return refuse('Blocked: ', meta.lane || 'lane', ' list is bound to another worktree.');
			}
		} catch {
			return refuse('Blocked: ', meta.lane || 'lane', ' worktree binding cannot be resolved.');
		}
	}
	if (meta.epoch !== undefined) {
		const boundEpoch = Number(meta.epoch);
		if (!Number.isInteger(boundEpoch) || boundEpoch < 0) {
			return refuse('Blocked: ', meta.lane || 'lane', ' has invalid epoch binding.');
		}
		if (input.lane_epoch !== undefined && Number(input.lane_epoch) !== boundEpoch) {
			return refuse('Blocked: ', meta.lane || 'lane', ` stale epoch (${input.lane_epoch} != ${boundEpoch}).`);
		}
		const common = commonDirFs(root);
		if (common && meta.lane) {
			const statePath = path.join(common, 'kit-lane-state.json');
			let st = null;
			try { st = fs.lstatSync(statePath); } catch (e) { if (!e || e.code !== 'ENOENT') return refuse('Blocked: ', meta.lane, ' lane state cannot be inspected.'); }
			if (st) {
				if (st.isSymbolicLink() || !st.isFile() || st.size > 16384) {
					return refuse('Blocked: ', meta.lane, ' lane state is a link or oversize.');
				}
				let doc;
				try {
					const fd = fs.openSync(statePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
					try { doc = JSON.parse(fs.readFileSync(fd, 'utf8')); } finally { fs.closeSync(fd); }
				} catch {
					return refuse('Blocked: ', meta.lane, ' lane state is unreadable.');
				}
				const entry = doc && doc.lanes && doc.lanes[meta.lane];
				if (entry) {
					if (entry.status === 'flushed' || entry.freshCheckerRequired) {
						return refuse('Blocked: ', meta.lane, ' was flushed; fresh checker review required.');
					}
					if (Number.isInteger(entry.epoch) && entry.epoch !== boundEpoch) {
						return refuse('Blocked: ', meta.lane, ` stale epoch (${boundEpoch} != ${entry.epoch}).`);
					}
				}
			}
		}
	}
	return 0;
}

// A refusal in at most 128 bytes: what, where, the fix and the next step. A long path keeps its end.
const MAX_DENY = 128;
function refuse(head, at, tail) {
	let shown = String(at).replace(/[^\x20-\x7e]/g, '?');
	const room = MAX_DENY - 1 - Buffer.byteLength(head + tail) - 3;
	if (Buffer.byteLength(shown) > room + 3) shown = `...${Buffer.from(shown).subarray(-Math.max(room, 8)).toString('utf8').replace(/^\uFFFD+/, '')}`;
	process.stderr.write(`${head}${shown}${tail}\n`);
	return 2;
}
const noList = (type) => refuse('Blocked: ', String(type).slice(0, 40), ' has no file list.\nSafe alt: report to lead and stop.');
const offList = (rel) => refuse('Blocked: ', rel, " is not in this unit's file list.\nSafe alt: report to lead.");

// The Lead's own folders outside any worktree: its auto-memory and the T3 scratch folder.
function leadFolder(target) {
	const rel = path.relative(real(os.homedir()), target).replace(/\\/g, '/');
	const spelled = process.platform === 'win32' ? rel.toLowerCase() : rel;
	return /^\.claude\/projects\/[^/]+\/memory\/[^/]/.test(spelled) || /^\.t3\/scratch\/[^/]/.test(spelled);
}

// #202-E2E R1: the Lead is read-only on the worktree. Its own folders (leadFolder above) and its three plan state files stay
// writable; every other write is a builder's. The mode comes from the base kit.config.json (origin/main) key leadEditFence, where an
// absent key, an unreadable file or any value but "enforce" reads as "shadow" (a row is logged, the write passes). The env value
// KIT_LEAD_EDIT_FENCE=enforce can only tighten, so a test or a cautious owner can turn it on; nothing in env turns it off.
const LEAD_PLAN_RE = /^plans\/[^/]+\/(?:lead-state\.json|flow\.jsonl|lead-checklist\.jsonl)$/;
const leadPlanFile = (rel) => {
	const s = String(rel || '').replace(/\\/g, '/');
	return LEAD_PLAN_RE.test(process.platform === 'win32' ? s.toLowerCase() : s);
};

function leadFenceMode(root) {
	if (process.env.KIT_LEAD_EDIT_FENCE === 'enforce') return 'enforce';
	try {
		const r = safeSpawn.gitRead(root, ['--no-replace-objects', 'show', 'origin/main:kit.config.json'], { encoding: 'utf8' });
		if (r.status !== 0) return 'shadow';
		const doc = JSON.parse(r.stdout);
		return doc && doc.leadEditFence === 'enforce' ? 'enforce' : 'shadow';
	} catch {
		return 'shadow';
	}
}

// One row in kit-guard-open.log for a Lead write the fence would refuse under enforce; a failure to write it passes the call.
function leadShadowRow(root, what, tool) {
	try {
		const dir = commonDirFs(root);
		if (dir) fs.appendFileSync(path.join(dir, 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'edit-fence', cause: 'lead-ro-shadow', file: String(what).slice(0, 160), tool: String(tool || '').slice(0, 40), wouldDeny: true })}\n`);
	} catch { /* a shadow row never blocks */ }
}

// The Lead's write to `what` (a path relative to the worktree, or a note for a target the fence cannot read): 0 to let it through.
function leadReadOnly(root, what, tool) {
	if (leadPlanFile(what)) return 0;
	if (leadFenceMode(root) !== 'enforce') {
		leadShadowRow(root, what, tool);
		return 0;
	}
	return refuse('Blocked: ', what, ' is tracked work and the lead is read-only.\nSafe alt: hand it to a builder.');
}

// ---------------------------------------------------------------------------------------------------------------------
// The unit list of an isolated builder, from the signed ticket in <common>/kit-unit-locks/ that the spawn hook keyed by the
// sha256 of the brief. The ticket is read only before the agent has finished any call that could write: after one, the
// agent could have made the ticket itself.
const MUTATING = /^(?:Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|run_command|edit_file|write_file)$/;
const DAY_MS = 86400000;
const MAX_TRANSCRIPT = 8 * 1024 * 1024;

const textOf = (content) => (Array.isArray(content) ? content.filter((c) => c && c.type === 'text').map((c) => c.text).join('') : typeof content === 'string' ? content : '');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const regular = (file) => {
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	return Boolean(st && st.isFile() && !st.isSymbolicLink());
};

// The agent's own transcript: the one the call names when it is that file, else subagents/agent-<id>.jsonl beside it.
function transcriptOf(input) {
	const want = `agent-${input.agent_id}.jsonl`;
	const named = [input.agent_transcript_path, input.transcript_path].filter((p) => typeof p === 'string' && p);
	for (const p of named) {
		const found = path.basename(p) === want ? [p] : [path.join(path.dirname(p), path.basename(p, '.jsonl'), 'subagents', want), path.join(path.dirname(p), 'subagents', want)];
		const hit = found.find(regular);
		if (hit) return hit;
	}
	return null;
}

// The brief the agent was started with, when its transcript shows no finished call that could write; else null. A line
// that cannot be read answers null.
function turnZeroBrief(file) {
	if (fs.statSync(file).size > MAX_TRANSCRIPT) return null;
	let brief = null;
	const reads = new Set();
	for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		const row = JSON.parse(line);
		if (row.type === 'TOOL_RESULT') {
			if (!row.tool_name && !row.name) return null;
			if (MUTATING.test(String(row.tool_name || '')) || MUTATING.test(String(row.name || ''))) return null;
			continue;
		}
		if (row.type === 'USER_INPUT') {
			if (brief === null) brief = String(row.text || row.content || '');
			continue;
		}
		const message = row.message;
		if (!message || typeof message !== 'object') continue;
		const parts = Array.isArray(message.content) ? message.content : [];
		for (const part of parts) {
			if (part && part.type === 'tool_use' && !MUTATING.test(String(part.name))) reads.add(part.id);
			// A result of a call that is not a known reader closes the window, one whose call is not shown included.
			if (part && part.type === 'tool_result' && !reads.has(part.tool_use_id)) return null;
		}
		if (brief === null && message.role === 'user') brief = textOf(message.content);
	}
	return brief || null;
}

// Every red-run key of the repo's worktrees: the spawn hook signs with the key of the folder it ran in.
function proofKeys(contracts, rootTop, common) {
	const dirs = new Set([rootTop, path.dirname(common)]);
	const listed = safeSpawn.gitRead(rootTop, ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
	if (listed.status === 0) for (const m of listed.stdout.matchAll(/^worktree (.+)$/gm)) dirs.add(path.resolve(m[1].trim()));
	return [...dirs].map((d) => contracts.readRedRunKey([d])).filter(Boolean);
}

// True when the unit has a close row, or the close log cannot be read in full.
function unitClosed(common, unit) {
	const file = path.join(common, 'kit-unit-close.jsonl');
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return false;
	if (!st.isFile()) return true;
	try {
		return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
			.some((row) => String(row.unit).toUpperCase() === unit.toUpperCase() && row.testIntegrity === 0 && row.unitCheck === 0);
	} catch {
		return true;
	}
}

/**
 * Writes the unit list of an isolated builder from its signed ticket, claiming the ticket so it is used once.
 *
 * Args:
 *     input: the hook payload
 *     rootTop: the worktree top of the call
 *     listFile: where the unit list belongs
 *
 * Returns:
 *     nothing; the list is there afterwards only when a ticket passed every check
 */
function hydrateIsolatedUnitList(input, rootTop, listFile) {
	if (!listFile || fs.existsSync(listFile) || !/^[\w-]+$/.test(String(input.agent_id || '')) || !LISTED_ROLE.test(String(input.agent_type))) return;
	// Only a linked worktree (a .git file) gets a list this way, never the main checkout.
	if (!regular(path.join(rootTop, '.git'))) return;
	const common = commonDirFs(rootTop);
	const log = common ? transcriptOf(input) : null;
	if (!log) return;
	const locks = path.join(common, 'kit-unit-locks');
	const held = fs.lstatSync(locks, { throwIfNoEntry: false });
	if (!held || !held.isDirectory() || held.isSymbolicLink()) return;
	let brief = null;
	try { brief = turnZeroBrief(log); } catch { return; }
	if (brief === null) return;
	// The raw brief first, as the spawn hook hashes it; then the CRLF-folded, trimmed form a client may hand on.
	const sha = [sha256(brief), sha256(brief.replace(/\r\n/g, '\n').trim())].find((s) => regular(path.join(locks, `${s}.json`)));
	if (!sha) return;
	const ticket = path.join(locks, `${sha}.json`);
	const text = fs.readFileSync(ticket, 'utf8');
	const row = JSON.parse(text);
	const age = Date.now() - row.createdAtMs;
	if (row.promptSha256 !== sha || row.role !== String(input.agent_type).toLowerCase().split(':').pop()) return;
	if (typeof row.listText !== 'string' || !row.listText.trim() || typeof row.unit !== 'string') return;
	if (!Number.isInteger(row.createdAtMs) || age < -60000 || age > DAY_MS) return;
	if (typeof row.crossSession !== 'boolean' || (!row.crossSession && row.session !== input.session_id)) return;
	const contracts = require('../kit-tools/contracts.mjs');
	if (!proofKeys(contracts, rootTop, common).some((key) => contracts.verifyProofRow(row, key))) return;
	if (unitClosed(common, row.unit)) return;
	const claim = `${ticket}.claim-${process.pid}`;
	// Another call of this agent claimed it first: the list it writes is the answer.
	try { fs.renameSync(ticket, claim); } catch (e) { if (e && e.code === 'ENOENT') return; throw e; }
	if (fs.readFileSync(claim, 'utf8') !== text) return;
	const tmp = `${listFile}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, row.listText, { flag: 'wx' });
	fs.renameSync(tmp, listFile);
	fs.unlinkSync(claim);
}

// The list's path in the worktree's own git folder, or '' when git cannot say.
function listPath(rootTop) {
	const gitPath = safeSpawn.gitRead(rootTop, ['rev-parse', '--path-format=absolute', '--git-path', LIST], { encoding: 'utf8' });
	return gitPath.status === 0 ? gitPath.stdout.trim() : '';
}

// The text a write leaves in its file: Write's content, or the file with each Edit applied in turn. Null when an edit
// cannot be applied (its old_string is absent or empty, or the content is not text), so the test cannot be parsed.
function resultOf(tool, input, old) {
	const apply = (text, e) => (text !== null && e && typeof e.old_string === 'string' && typeof e.new_string === 'string' && e.old_string && text.includes(e.old_string)
		? (e.replace_all ? text.split(e.old_string).join(e.new_string) : text.replace(e.old_string, () => e.new_string)) : null);
	if (tool === 'Write') return typeof input.content === 'string' ? input.content : null;
	if (tool === 'Edit') return apply(old, input);
	if (tool === 'MultiEdit') return Array.isArray(input.edits) ? input.edits.reduce(apply, old) : null;
	return undefined;
}

// K368 S1-S5: a test file's write must give each new test( a why line whyFault passes, and a write this check cannot
// parse is refused and logged. Returns the refusal's exit code, or 0 to let the write through.
function whyRefusal(tool, input, rel, abs, root) {
	const { tests, whyFault } = whyRule;
	const old = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
	const next = resultOf(tool, input, old);
	if (next === undefined) return 0;
	if (next === null) {
		try {
			const common = safeSpawn.gitRead(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
			if (common.status === 0) fs.appendFileSync(path.join(common.stdout.trim(), 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'edit-fence', file: rel, tool, reason: 'unparsable' })}\n`);
		} catch { /* the refusal stands without its log row */ }
		process.stderr.write(`Blocked: ${rel} is an unparsable test file: the ${tool} cannot be applied to it, so its tests cannot be checked. Stop and report it.\n`);
		return 2;
	}
	const known = whyRule.loadRuleIndex(root);
	const oldTests = tests(old);
	const nextTests = tests(next);
	const faults = [];
	// U21 C3: a name that newly repeats is refused outright, whatever its why, since the check reads only the last test of a name.
	for (const name of nextTests.twice) {
		if (!oldTests.twice.has(name)) faults.push(`test "${name}": two tests in this file share the name: the check reads only the last, so give each its own`);
	}
	for (const [name, body] of nextTests) {
		// Judged: a new name, a name that newly repeats, and a test whose old why passed and whose new one does not. A legacy
		// test that never had a passing why stays editable.
		const fresh = !oldTests.has(name) || (nextTests.twice.has(name) && !oldTests.twice.has(name));
		const regressed = oldTests.has(name) && !whyFault(oldTests.get(name), known) && whyFault(body, known);
		if (!fresh && !regressed) continue;
		const fault = whyFault(body, known);
		if (fault) faults.push(`test "${name}": ${fault}`);
	}
	if (!faults.length) return 0;
	// A mistyped rule id is answered with the near one, in the short form.
	const typo = faults.map((f) => /names rule:([a-z0-9-]+).*did you mean rule:([a-z0-9-]+)\?/.exec(f)).find(Boolean);
	if (typo) return refuse('Blocked: ', rel, `: unknown rule:${typo[1].slice(0, 30)}; use rule:${typo[2]} and save again.`);
	process.stderr.write(`Blocked: ${rel} cannot be saved as written. ${faults.join('; ')}. Give each test its own name and a usable why line above it, or report it if you cannot.\n`);
	return 2;
}

// A shell call runs telemetry/memory fence for every role (including Lead), and listed roles also require a unit file list.
function shellCall(input, cwd) {
	if (!SHELL_TOOL.test(String(input.tool_name))) return 0;
	const command = input.tool_input && input.tool_input.command;
	const targets = typeof command === 'string' ? whyRule.shellWriteTargets(command, cwd) : { writes: [], blind: [] };
	for (const abs of targets.writes) {
		const target = real(abs);
		if (isTelemetryMemoryPath(abs) || isTelemetryMemoryPath(target)) {
			return refuse('Blocked: ', target, ' is a kit telemetry/memory file and cannot be edited directly.');
		}
	}
	// R3-F2: block dynamic/blind shell writes targeting fenced telemetry/memory/rail filenames for all roles (including Lead).
	const hasOpaqueWrite = (Array.isArray(targets.blind) && targets.blind.length > 0)
		|| (Array.isArray(targets.dynamic) && targets.dynamic.length > 0);
	if (hasOpaqueWrite && typeof command === 'string') {
		const folded = foldTelemetryCommand(command);
		const opaqueItems = [...(targets.blind || []), ...(targets.dynamic || [])];
		if (opaqueItems.some((item) => isTelemetryMemoryPath(item) || FENCED_TOKEN_RE.test(String(item || '')))
			|| FENCED_TOKEN_RE.test(command)
			|| FENCED_TOKEN_RE.test(folded)) {
			return refuse('Blocked: ', String(input.tool_name), ' targets a fenced kit telemetry/memory/rail file dynamically.');
		}
	}
	if (!LISTED_ROLE.test(String(input.agent_type))) {
		// #202-E2E R1: the top-level Lead's shell writes meet the same read-only rule as its Edit and Write calls (B1-B4, B8, B10).
		if (input.agent_id || typeof command !== 'string') return 0;
		const opaque = [...(targets.blind || []), ...(targets.dynamic || [])];
		if (!opaque.length && !targets.writes.length) return 0;
		const leadTop = safeSpawn.gitRead(cwd, ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
		if (leadTop.status !== 0) return 0;
		const leadRoot = real(path.resolve(leadTop.stdout.trim()));
		if (opaque.length) {
			const fault = leadReadOnly(leadRoot, `${String(input.tool_name)} write to ${String(opaque[0]).slice(0, 60)}`, input.tool_name);
			if (fault) return fault;
		}
		for (const abs of targets.writes) {
			const target = real(abs);
			if (leadFolder(target)) continue;
			const rel = path.relative(leadRoot, target);
			const fault = leadReadOnly(leadRoot, rel || target, input.tool_name);
			if (fault) return fault;
		}
		return 0;
	}
	const top = safeSpawn.gitRead(cwd, ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	if (top.status !== 0) {
		// The same answer the Edit path gives: no git top level means no worktree to hold the list against.
		process.stderr.write(`Blocked: ${input.agent_type} edit has no git worktree to check its file list against. Stop and report it.\n`);
		return 2;
	}
	const rootTop = path.resolve(top.stdout.trim());
	const gitPath = safeSpawn.gitRead(rootTop, ['rev-parse', '--path-format=absolute', '--git-path', LIST], { encoding: 'utf8' });
	const listFile = gitPath.status === 0 ? gitPath.stdout.trim() : '';
	hydrateIsolatedUnitList(input, rootTop, listFile);
	// K547: for a builder or tester a target only the shell knows (a variable, a substitution) is as unreadable as a blind
	// one, and a command that runs a script the installer did not record is refused, so a dynamic write cannot hide.
	// An unrecorded script run is refused for every listed role, a writer included, whether or not a target is dynamic.
	if (typeof command === 'string') {
		const run = whyRule.unrecordedRun(command, cwd, rootTop);
		if (run) return refuse('Blocked: ', run, ' is no script the installer recorded. Report it to the lead and stop.');
	}
	if (Array.isArray(targets.dynamic) && targets.dynamic.length) {
		// A builder or tester refuses every dynamic target; a writer keeps reading a plain unknown word (git foo-bar) as before,
		// but a target built by the shell ($VAR, a substitution) is as unreadable for it as for them.
		if (!BUILDER_TESTER_ROLE.test(String(input.agent_type))) targets.dynamic = targets.dynamic.filter((d) => /[$`]|%[^%\s]+%|[<>]\(/.test(d));
		targets.blind = [...targets.blind, ...targets.dynamic];
	}
	if (targets.writes.length || targets.blind.length) return writingCall(input, rootTop, listFile, targets);
	// A call that writes nothing needs only the list.
	if (gitPath.status === 0 && fs.existsSync(gitPath.stdout.trim())) return 0;
	return noList(input.agent_type);
}

// A plain file with multiple hard links shares an inode across paths, which may point outside this worktree.
function hasHardLinks(filePath) {
	try {
		const st = fs.lstatSync(filePath);
		return st.isFile() && st.nlink > 1;
	} catch { return false; }
}

// A shell call that writes: every target is one the fence can read, in this worktree and on the list.
function writingCall(input, rootTop, listFile, targets) {
	if (!listFile || !fs.existsSync(listFile)) return noList(input.agent_type);
	if (targets.blind.length) return refuse('Blocked: ', String(input.tool_name), ' writes a target it cannot read.\nSafe alt: name file or use Edit.');
	const root = real(rootTop);
	const bindFault = laneBindRefusal(input, root, listFile);
	if (bindFault) return bindFault;
	const allowed = listOf(listFile);
	for (const abs of targets.writes) {
		const target = real(abs);
		const rel = path.relative(root, target);
		if (isTelemetryMemoryPath(abs) || isTelemetryMemoryPath(target) || isTelemetryMemoryPath(rel)) {
			return refuse('Blocked: ', rel || target, ' is a kit telemetry/memory file and cannot be edited directly.');
		}
		if (outsideOf(rel)) return refuse('Blocked: write outside your worktree: ', target, ". Write only your unit's files.");
		if (hasHardLinks(abs) || (target !== abs && hasHardLinks(target))) return refuse('Blocked: ', rel, ' has multiple hard links (nlink > 1); refuse editing a shared inode.');
		if (BUILDER_ROLE.test(String(input.agent_type)) && (whyRule.isTestFile(rel) || path.basename(rel) === LIST)) return refuse('Blocked: ', rel, ' is a test file or the unit list; a builder reports it to the lead.');
		if (TESTER_ROLE.test(String(input.agent_type)) && (!whyRule.isTestFile(rel) || path.basename(rel) === LIST)) return refuse('Blocked: ', rel, ' is a source file; a tester edits test files only.');
		if (!allowed.includes(norm(rel))) return offList(rel);
	}
	return 0;
}

function isMainWorktree(root) {
	const r = safeSpawn.gitRead(root, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { encoding: 'utf8' });
	if (r.status !== 0) return false;
	const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
	if (lines.length < 2) return false;
	return norm(lines[0]).replace(/\/+$/, '') === norm(lines[1]).replace(/\/+$/, '');
}

function main(input) {
	const file = input.tool_input && (input.tool_input.file_path || input.tool_input.notebook_path);
	const cwd = input.cwd || process.cwd();
	// A shell call names no file: what it writes is read from its command.
	if (!file) return shellCall(input, cwd);
	const abs = path.resolve(cwd, file);
	const target = real(abs);
	// Fence kit telemetry/memory files (including kit-memory/*, scratch/*.jsonl, lead-keys.json, rail-kill, recovery receipt)
	// BEFORE the Lead folder allowlist so Lead cannot bypass via ~/.t3/scratch or ~/.claude/projects/*/memory (#169 R1 F1).
	if (isTelemetryMemoryPath(abs) || isTelemetryMemoryPath(target)) {
		process.stderr.write(`Blocked: ${target} is a kit telemetry/memory file and cannot be edited directly.\n`);
		return 2;
	}
	// Only the top-level Lead, never a subagent, writes its memory and scratch folders outside the worktree.
	const isLead = !input.agent_id && !LISTED_ROLE.test(String(input.agent_type));
	if (isLead && leadFolder(target)) return 0;
	// git from node's own folder, never the worktree (build 23).
	const top = safeSpawn.gitRead(cwd, ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	if (top.status !== 0) {
		// No git top level means no file list to check a builder, tester or writer against: stop it, as with a missing list.
		if (LISTED_ROLE.test(String(input.agent_type))) {
			process.stderr.write(`Blocked: ${input.agent_type} edit has no git worktree to check its file list against. Stop and report it.\n`);
			return 2;
		}
		return 0;
	}
	const root = real(path.resolve(top.stdout.trim()));
	const rel = path.relative(root, target);
	if (isTelemetryMemoryPath(rel)) {
		process.stderr.write(`Blocked: ${rel || target} is a kit telemetry/memory file and cannot be edited directly.\n`);
		return 2;
	}
	if (rel.startsWith('..') || path.isAbsolute(rel)) {
		process.stderr.write(`Blocked: ${target} is outside this builder's worktree (${root}). Edit only files of your unit, in your worktree.\n`);
		return 2;
	}
	if (LISTED_ROLE.test(String(input.agent_type)) && (hasHardLinks(abs) || (target !== abs && hasHardLinks(target)))) {
		process.stderr.write(`Blocked: ${rel} has multiple hard links (nlink > 1); refuse editing a shared inode.\n`);
		return 2;
	}
	// #202-E2E R1: the top-level Lead edits no file of the worktree outside its plan state files (shadow by default).
	if (isLead) {
		const fault = leadReadOnly(root, rel, input.tool_name);
		if (fault) return fault;
	} else if (Boolean(input.agent_id) && !LISTED_ROLE.test(String(input.agent_type || '')) && isMainWorktree(root)) {
		return refuse('Blocked: ', rel, ' is in the main checkout; subagent must use a linked worktree.');
	}
	const listFile = listPath(root);
	hydrateIsolatedUnitList(input, path.resolve(top.stdout.trim()), listFile);
	const warmRoleFence = (() => {
		try {
			if (listFile && fs.existsSync(listFile) && /^#\s*(?:lane|role)\s+\S/im.test(fs.readFileSync(listFile, 'utf8'))) return true;
			const c = safeSpawn.gitRead(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
			return c.status === 0 && fs.existsSync(path.join(c.stdout.trim(), 'kit-lane-state.json'));
		} catch { return false; }
	})();
	if (BUILDER_ROLE.test(String(input.agent_type)) && (whyRule.isTestFile(rel) || path.basename(rel) === LIST)) {
		process.stderr.write(`Blocked: ${rel} is a test file or the unit list, which a builder does not edit. Report it to the lead instead of editing it.\n`);
		return 2;
	}
	if (warmRoleFence && TESTER_ROLE.test(String(input.agent_type)) && (!whyRule.isTestFile(rel) || path.basename(rel) === LIST)) {
		process.stderr.write(`Blocked: ${rel} is a source file, which a tester does not edit. Report it to the lead instead of editing it.\n`);
		return 2;
	}
	if (listFile && fs.existsSync(listFile)) {
		const bindFault = laneBindRefusal(input, root, listFile);
		if (bindFault) return bindFault;
		if (!listOf(listFile).includes(norm(rel))) return offList(rel);
	} else if (LISTED_ROLE.test(String(input.agent_type))) {
		// A builder, tester or writer edits only what the lead listed, so with no list it stops.
		return noList(input.agent_type);
	}
	if (whyRule.isTestFile(rel)) return whyRefusal(input.tool_name, input.tool_input || {}, rel, target, root);
	return 0;
}

// A crash obeys the tier: under high a deny is exit 2 with its reason on stderr, so an unchecked edit never gets through.
// The input is read before any kit module loads (K476), so a load crash is logged in the repo of the call.
try {
	const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
	where = input.cwd || where;
	shadowCore = require('./hook-shadow-core.cjs');
	commonDirFs = shadowCore.commonDirFs;
	whyRule = require('./why-rule.cjs');
	safeSpawn = require('./safe-spawn.cjs');
	process.exitCode = main(input);
} catch (error) {
	const reason = failed(error);
	if (reason) {
		process.stderr.write(`${reason}\n`);
		process.exitCode = 2;
	} else {
		process.exitCode = 0;
	}
}
