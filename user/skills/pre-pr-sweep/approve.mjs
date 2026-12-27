#!/usr/bin/env node
// Sweep auto-approval (rule:swarm-contract). Approves a Swarm Contract (rule:swarm-contract) that stays inside
// its tier's rules, so a routine sweep need not wait for the owner, and hands back to the owner on anything else.
// It is a script on purpose: the same contract always gets the same answer, at no token cost.
//
// The contract is a JSON file written next to the table the owner would have read:
//   { "tier": "feature" | "fix" | "triage" | "first push" | "launch gate",
//     "modifiers": ["security-sensitive" | "new-dependency" | "public-text" | "user-data"],
//     "testsChanged": true,
//     "roles": [{ "role", "kind" (KINDS below), "question", "context": [...], "finding", "calls", "callsReason" }] }
// One sweep per branch (the owner, 2026-11-17, D-3): there is no re-sweep. A contract that names one ("resweepOf") is
// refused; each fix after the sweep carries a failing-first test, and CI's test check is the gate (rule:finding-pipeline).
// Any other pass after a sweep that ran on the branch asks the owner.
//
// Budgets are processed tokens (input + cache read + cache write + output), which the script reads itself from each
// reviewer's own transcript at --outcome. A role sets its call cap; the script computes its budget from that. More
// than the standard cap needs a callsReason, and more than 2x is the owner's. Each brief carries the cap ("Call cap: N"), the
// guard checks it and a hook holds the reviewer to it. A tier's cap counts only the roles beyond its floor.
//
// What the contract says about itself is not taken on trust where the branch can show it: the diff against the base
// sets the tier's floor, adds the dependency modifier and marks changed tests. The log lives in the repo's git folder
// (never pushed, one per repo), each line chained to the one before, so a careless hand edit shows (a careful one does not; the owner reads the log with --summary).
// The script pauses itself, and only the owner resumes it, by their Yes in Claude Code's choice pop-up, after: tokens a
// quarter or more over budget, a ceiling that did not hold, the call-cap meter letting calls through unread, a call cap
// no hook held, a log changed by hand, a bug that escaped a sweep it passed, or a reviewer whose model cannot be read.
// Drift (a stopped share over a third, repeated findings, start drift, content per call, cache re-writes, sweep dollars
// over the p95) is a logged warning: it shows in --summary and in the outcome's report, and it does not pause. The next
// approval waits for the last sweep's outcome. A mistake Claude can fix itself is not the owner's: it answers FIX THE CONTRACT, and the owner
// reads a contract only once it is whole. Every ask and every pause writes <contract>.triage.md beside the contract: what tripped, the
// numbers, the log lines and the fix options.
//
// Usage (from inside the repo):
//   node approve.mjs <contract.json> [--base <ref>]                     decide (exit 0 approved, 1 ask the owner or refused,
//                                                                       3 fix the contract: Claude's to fix and rerun)
//   node approve.mjs <contract.json> --outcome --agents <id,...> --findings N --real N --duplicates N [--real-mid N]
//        [--closed-carries N (carried findings this sweep fixed)]
//   node approve.mjs <contract.json> --outcome --t3-receipts <file> --findings N --real N --duplicates N
//        reviewers delegated through T3 Code leave no subagent transcript here: the file is
//        {"reviews":[{"taskId","role":"review","sweep":<decision hash>,"sweepRole":n,"model","tokens"}]}, one per role
//   node approve.mjs <contract.json> --owner-yes                      after an ASK, once the owner tapped Yes in the pop-up
//   node approve.mjs <contract.json> --retry <n> --crashed <id>         one more start for role n, whose reviewer crashed
//   node approve.mjs <contract.json> --escape "<what slipped through>"
//   node approve.mjs --summary
//   node approve.mjs --resume                                           after a pause, once the owner tapped Yes in the pop-up
// In the cloud: a cloud worker never runs this. A cloud session runs only a verified kit plugin's copy, once for each
// call its PreToolUse hook attested, and never --resume, --owner-yes or --escape.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const SELF = fileURLToPath(import.meta.url);
const toPosix = (p) => p.split(path.sep).join('/');
const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
// Whether any existing part of a path is a link or a junction, as the plugin's launcher reads it before it writes an
// attestation. A part that cannot be read counts as one.
function hasLink(p) {
	let cur = path.resolve(p);
	for (;;) {
		try {
			// macOS keeps /var, /tmp and /etc as the system's own links into /private.
			if (fs.lstatSync(cur).isSymbolicLink() && !(process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(cur))) return true;
		} catch (e) {
			if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return true;
		}
		const up = path.dirname(cur);
		if (up === cur) return false;
		cur = up;
	}
}
const realOf = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
function gitRootOf(startDir) {
	let cur = realOf(startDir);
	for (;;) {
		try { if (fs.existsSync(path.join(cur, '.git'))) return cur; } catch { /* keep walking */ }
		const up = path.dirname(cur);
		if (up === cur) return null;
		cur = up;
	}
}
function insideDir(child, parent) {
	if (!child || !parent) return false;
	const c = fold(path.resolve(child));
	const p = fold(path.resolve(parent));
	const sep = p.endsWith(path.sep) ? p : p + path.sep;
	return c === p || c.startsWith(sep);
}
const MIRROR_SKILL_RE = /^(.*)\/(\.agents|\.codex|\.claude)\/skills\//i;
const AGENTS_DIR_RE = /(?:^|\/)\.(?:agents|codex)(?:\/|$)/i;
const USER_CLAUDE_REAL = realOf(path.join(os.homedir(), '.claude'));
const MIRROR_INFO = (() => {
	for (const p of [SELF, realOf(SELF)]) {
		const m = MIRROR_SKILL_RE.exec(toPosix(p));
		if (!m) continue;
		const parent = m[1] || '/';
		if (m[2].toLowerCase() === '.claude') {
			const dotClaude = path.join(parent, m[2]);
			if (!fs.existsSync(path.join(parent, '.git')) || fold(realOf(dotClaude)) === fold(USER_CLAUDE_REAL)) continue;
		}
		return { mirror: true, repoRoot: gitRootOf(parent) || realOf(parent) };
	}
	return { mirror: false, repoRoot: null };
})();
const IS_MIRROR = MIRROR_INFO.mirror;
function kitRoot() {
	if (!IS_MIRROR) return path.resolve(path.dirname(SELF), '..', '..');
	const rawHome = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
	if (AGENTS_DIR_RE.test(toPosix(rawHome))) throw new Error('K539: refusing kit home inside .agents');
	if (hasLink(rawHome)) throw new Error('K539: invalid or linked kit home');
	let stHome, realHome;
	try { stHome = fs.lstatSync(rawHome); realHome = fs.realpathSync.native(rawHome); } catch { throw new Error(`K539: installed kit home missing at ${rawHome}`); }
	if (stHome.isSymbolicLink() || !stHome.isDirectory() || AGENTS_DIR_RE.test(toPosix(realHome))) throw new Error('K539: invalid or linked kit home');
	if (insideDir(realHome, MIRROR_INFO.repoRoot) || insideDir(realHome, gitRootOf(process.cwd()))) throw new Error('K539: refusing kit home inside repository');
	for (const [name, fn] of [['kit-install.json', 'isFile'], ['kit-tools', 'isDirectory'], ['kit-hooks', 'isDirectory']]) {
		let st;
		try { st = fs.lstatSync(path.join(realHome, name)); } catch { throw new Error(`K539: missing ${name} in ${realHome}`); }
		if (st.isSymbolicLink() || !st[fn]()) throw new Error(`K539: invalid or linked ${name} in ${realHome}`);
	}
	let installMeta;
	try { installMeta = JSON.parse(fs.readFileSync(path.join(realHome, 'kit-install.json'), 'utf8')); } catch { throw new Error(`K539: invalid kit-install.json in ${realHome}`); }
	if (!installMeta || typeof installMeta !== 'object' || Array.isArray(installMeta) || typeof installMeta.version !== 'string' || !installMeta.version.trim()) {
		throw new Error(`K539: invalid kit-install.json in ${realHome}`);
	}
	return realHome;
}
const KIT_ROOT = kitRoot();
const req = createRequire(import.meta.url);
function kitPath(...parts) {
	const target = path.resolve(KIT_ROOT, ...parts);
	if (!IS_MIRROR) return target;
	const base = fold(KIT_ROOT.endsWith(path.sep) ? KIT_ROOT : KIT_ROOT + path.sep);
	if (!fold(target).startsWith(base)) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
	const relParts = path.relative(KIT_ROOT, target).split(path.sep).filter(Boolean);
	let cur = KIT_ROOT;
	for (let i = 0; i < relParts.length - 1; i++) {
		cur = path.join(cur, relParts[i]);
		let stSeg;
		try { stSeg = fs.lstatSync(cur); } catch { throw new Error(`K539: missing helper ${parts.join('/')}`); }
		if (stSeg.isSymbolicLink() || !stSeg.isDirectory()) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
	}
	let st, realTarget;
	try { st = fs.lstatSync(target); realTarget = fs.realpathSync.native(target); } catch { throw new Error(`K539: missing helper ${parts.join('/')}`); }
	if (st.isSymbolicLink() || !st.isFile() || fold(realTarget) !== fold(target) || !fold(realTarget).startsWith(base) || AGENTS_DIR_RE.test(toPosix(realTarget))) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
	return realTarget;
}
// The record check a hand-back's RECORD: block must pass (the kit's tools folder sits beside the skills folder).
let checkRecord = null, findingAbove = null, namedBy = null;
try { ({ check: checkRecord, findingAbove, namedBy } = await import(pathToFileURL(kitPath('kit-tools', 'handoff.mjs')).href)); } catch (e) { if (IS_MIRROR || /^K539:/.test(e?.message)) throw e; /* no checker: a RECORD report is not tallied */ }
// The signed red-run checks; with no module the rows cannot be verified, and redLogFaults refuses them.
let proof = null;
try { proof = await import(pathToFileURL(kitPath('kit-tools', 'contracts.mjs')).href); } catch (e) { if (IS_MIRROR || /^K539:/.test(e?.message)) throw e; }
let memoryCore = null;
let memoryKill = null;
try { memoryCore = await import(pathToFileURL(kitPath('kit-tools', 'memory-core.mjs')).href); } catch (e) { if (IS_MIRROR || /^K539:/.test(e?.message)) throw e; }
try { memoryKill = await import(pathToFileURL(kitPath('kit-tools', 'memory-kill.mjs')).href); } catch (e) { if (IS_MIRROR || /^K539:/.test(e?.message)) throw e; }

export function deliverSweepMemory({ root, commonDir, baseSha = null, files = [], claudeHome = null, seenIds = null, sessionBytesUsed = 0 } = {}) {
	if (!memoryCore || !memoryKill || !root || !Array.isArray(files) || files.length === 0) {
		return { text: '', bytes: 0, delivered: [] };
	}
	if (!/^[0-9a-f]{40}$/i.test(String(baseSha || ''))) {
		return { text: '', bytes: 0, delivered: [] };
	}
	if (memoryKill.isMemoryKilled({ repoRoot: root, claudeHome })) {
		return { text: '', bytes: 0, delivered: [] };
	}
	const shelf = memoryCore.loadShelf({ repoRoot: root, commonDir, baseSha });
	const ranked = memoryCore.rankCards(shelf.cards, { files });
	return memoryCore.formatDelivery(ranked, { stage: 'review', seenIds, sessionBytesUsed });
}
let appendEventBestEffort = null;
if (!process.env.CI && !process.env.GITHUB_ACTIONS && !process.env.NODE_TEST_CONTEXT && process.env.KIT_NO_DASHBOARD !== '1') {
	try { ({ appendEventBestEffort } = await import(pathToFileURL(kitPath('kit-tools', 'event-log.mjs')).href)); } catch { /* best-effort only */ }
}
// K315: the template slots a rules block must not still hold (one list, shared with install).
const { slotsIn, adapterValueSlots } = await import(pathToFileURL(IS_MIRROR ? kitPath('skills', 'pre-pr-sweep', 'slots.mjs') : path.resolve(path.dirname(SELF), 'slots.mjs')).href);
// E36 and E40: the model catalog's rank and family, the one table the whole kit reads (kit-tools sits beside the skills folder).
const { rank: catalogRank, modelFamilyOf, resolvePool } = await import(pathToFileURL(kitPath('kit-tools', 'model-table.mjs')).href);
export { modelFamilyOf, resolvePool };
// K182: the one price table, beside the call-cap hook that meters with it (kit-hooks sits two folders up, in the kit
// source and in the Claude folder alike).
const { price, dollars, reportDollars } = req(kitPath('kit-hooks', 'prices.cjs'));

// The owner's pop-up answers, read the way the guards read them (an exact copy the kit's build keeps in kit-tools).
const { sessionYes, unquotedYes, sessionGap, sessionAnswers, sessionLatest, passkeyApproval, home: ownerHome } = req(kitPath('kit-tools', 'owner-yes.cjs'));
// git starts from node's own folder, never the repo, through the helper the PR audits use (build 23).
const safeSpawn = req(kitPath('kit-tools', 'audits', 'safe-spawn.cjs'));

// A tier's cap counts only the roles beyond its floor (2026-11-03): a cap below the floor made a
// security-sensitive fix unapprovable. A project may only LOWER it, in .kit/sweep-approval.json
// ({ "caps": { "<tier>": { "maxExtras", "maxAgents", "maxRoleBudget", "maxTotalBudget" } } }); raising a cap is a
// kit change, the owner's call.
const CAPS = { feature: { maxExtras: 5 }, fix: { maxExtras: 1 }, triage: { maxExtras: 0 } };
// A role's budget (locked 2026-11-03; it replaced the fixed standards): every call re-reads the context, so
// spend is about PER_CALL x calls + growth x calls^2 / 2, back-tested at 0.91x to 0.97x on two real sweeps. Growth is
// what each call adds; a role that must read a file over LARGE_FILE adds about twice as much (fit on one sweep: a
// guess until a second large-file sweep confirms it). STANDARD_CALLS is what the capped re-sweep of 2026-11-03 asked
// for; a role may ask for up to SPECIAL x by naming why.
const PER_CALL = 14000;
const GROWTH = 3000;
const GROWTH_LARGE = 6000;
const LARGE_FILE = 40 * 1024;
const STANDARD_CALLS = 15;
// The hook refuses tools from the cap's last two calls, so a smaller cap leaves a role no room to review.
const MIN_CALLS = 5;
const SPECIAL = 2;
const budgetFor = (calls, growth) => PER_CALL * calls + growth * calls * calls / 2;
// The reviewer role's own model (user/agents/reviewer.md), for a role that names none. K114 (1.42.0): the mid model,
// once MC3 showed mid-model reviewers find what top-model ones find at about half the cost (the trial's end).
const DEFAULT_MODEL = 'claude-sonnet-5-5';
// Security and the novel lens stay on the top model: a role of those kinds that names no model runs on it, and its
// Agent call names it (the outcome refuses a reviewer that ran on another model than the contract's).
const TOP_DEFAULT = 'claude-opus-5-5';
// A model's comparison key: the four Claude lines by name, any other model by its id (provider prefix, a [context] suffix and a
// date suffix dropped). Two models with no readable key are never equal, so a swap between unknown models is seen as a mismatch.
// F3.1: a line counts only when the whole id is a Claude id (the catalog's anchored pattern), never a substring, so gpt-opus
// is its own model, not opus.
const CLAUDE_LINE = /^(?:claude-)?(fable|opus|sonnet|haiku)(?:-\d+(?:[.-]\d+)*)?$/;
const modelKey = (m) => {
	let id = String(m ?? DEFAULT_MODEL).trim().toLowerCase().split('/').pop();
	// R8-F8: the [..] and date suffixes come off in any order and any number, as canonicalModelId reads them.
	for (let prev = ''; prev !== id;) { prev = id; id = id.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, ''); }
	const line = CLAUDE_LINE.exec(id);
	return line ? line[1] : id || null;
};
const CARRY_HOME = 'the handoff\'s "Carry-overs from the last PR" (_Active Plan.md); fixed first in the next build';
const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
// How long a transcript must stay unwritten before --retry reads it as a crash, not a reviewer still running.
const CRASH_QUIET_MINUTES = 10;
const OWNER_TIERS = ['first push', 'launch gate'];
const KINDS = ['security', 'test-value', 'novel-lens', 'fix-root', 'blast-radius', 'modelled-on', 'supply-chain', 'privacy', 'content', 'data-loss', 'dimension', 'triage'];
const NEEDS = {
	feature: { security: 3, 'test-value': 1, 'novel-lens': 1 },
	fix: { 'fix-root': 1, 'blast-radius': 1 },
	triage: { triage: 1 },
};
const MODIFIER_NEEDS = {
	'security-sensitive': { security: 3 },
	'new-dependency': { 'supply-chain': 1, privacy: 1 },
	'public-text': { content: 1 },
	'user-data': { 'data-loss': 1 },
};
const MAX_CONTEXT = 30;
const TOP_ONLY = ['security', 'novel-lens'];
const roleModel = (r) => r.model ?? (TOP_ONLY.includes(r.kind) ? TOP_DEFAULT : DEFAULT_MODEL);
const OVERRUN = 1.25;
// M22 option C (the owner, 2026-11-05; workbench results/m22-budget): no pre-run guess lands within 25%, so each role is
// bounded. Its token ceiling is the p90 of the last CEILING_ROLES roles the log measured, and the call-cap hook stops a
// reviewer there. The pause then trips on drift signals, each against the log's own baseline. Before CEILING_MIN roles
// are measured there is no baseline: the ceiling is OVERRUN x the role's budget and the whole-sweep trip stays.
const CEILING_ROLES = 60;
const CEILING_MIN = 20;
const CEILING_PCT = 0.9;
// Drift: the starting context over its median by this much (rules or tool bloat; its sd was under 2%); content per
// call over the p95 (a new kind of work); more than this share of roles stopped at their ceiling (the work outgrew
// it); this many cache re-writes after a role's first call (the cache expired: dollar drift).
const START_DRIFT = 1.1;
const CONTENT_PCT = 0.95;
const STOPPED_SHARE = 1 / 3;
const REWRITES_TRIP = 2;
// The prompt cache lives 5 minutes; a shorter gap between two calls cannot have let it expire.
const REWRITE_GAP_MS = 5 * 60 * 1000;
// Two questions sharing this much of their words are one question asked twice. Rewording beats a word count, so the
// outcome's repeated-findings trip is the real backstop for clones.
const CLONE = 0.5;
// The changed lines a triage sweep may cover: every line of code, but none of docs or data, and none a test file
// gains that a deleted test file lost (a test file split or moved unchanged). A line taken out of a test file that
// stays is a test changed, so it counts.
function triageLines(base) {
	// The whole diff, renames off: a test split reads as a rename of one file, which hides the other side's lines.
	// --text: a file git would show as binary (a NUL byte, a -diff attribute) is read line by line, never as 0 lines.
	const d = git('diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--text', `${base}...HEAD`);
	if (d.status !== 0) return Infinity;
	// The file a hunk belongs to is read from its own header: "--- a/x" names a removed file, "+++ b/x" any other. A
	// header is read only before a file's first @@, since a removed line "-- x" shows as "--- x" inside a hunk. A quoted
	// name (git quotes odd characters) is not read at all: its lines count as code.
	let file = '';
	let gone = false;
	let hunk = false;
	let other = 0;
	const moved = new Map();
	for (const l of d.stdout.split('\n')) {
		if (l.startsWith('diff --git ')) { file = ''; gone = false; hunk = false; continue; }
		if (!hunk && l.startsWith('@@')) { hunk = true; continue; }
		if (!hunk && (l.startsWith('--- ') || l.startsWith('+++ '))) {
			if (l === '+++ /dev/null') gone = true;
			else if (l !== '--- /dev/null') file = l[4] === '"' ? '"' : l.slice(6);
			continue;
		}
		if (!hunk || !/^[-+]/.test(l)) continue;
		if (file !== '"' && (DOC_FILE.test(file) || DATA_FILE.test(file) || sweepOwned(file))) continue;
		if (file === '"' || !TEST_FILE.test(file) || (l[0] === '-' && !gone)) { other++; continue; }
		// A moved test line cancels one of its twin on the other side, counted, so ten copies do not hide behind one.
		const t = l.slice(1).trim();
		moved.set(t, (moved.get(t) || 0) + (l[0] === '-' ? 1 : -1));
	}
	let tests = 0;
	for (const n of moved.values()) tests += Math.abs(n);
	return other + tests;
}

// What the diff shows. Triage is at most this many changed lines with no new file (a starting value, like the caps).
const TRIAGE_MAX_LINES = 20;
// I7 (build 18): Maven, Gradle, .NET and PHP dependency files too.
const DEP_FILE = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|Pipfile(\.lock)?|Cargo\.(toml|lock)|go\.(mod|sum)|Gemfile(\.lock)?|pom\.xml|(build|settings)\.gradle(\.kts)?|gradle\.lockfile|[^/]+\.csproj|packages\.lock\.json|Directory\.Packages\.props|composer\.(json|lock))$/;
// T10 (build 18): the floor comes from what the diff touches. Gate code (CI, git hooks, a guard or hook of the project's
// .claude folder, the kit's own hooks, tools and install, this script) is feature work with the security modifier.
// Any .claude file counts: settings, bounds and kit json steer the guards, and a command or agent file's front matter
// grants tools. So do the CI templates a project installs, the skills' own scripts, and any script a CI workflow runs
// (read from the workflows on both sides of the diff, ciRuns below).
const GATE_FILE = /(^|\/)\.(github|githooks|claude)\/|(^|\/)_Templates\/ci-[^/]*\.ya?ml$|^user\/(kit-hooks|kit-tools)\/|^user\/skills\/[^/]+\/[^/]+\.(c?js|mjs)$|^scripts\/kit\.mjs$|(^|\/)approve\.mjs$/;
// I9 (build 18): a release's record, its changelog and version, and the root docs/ folder's prose, data and pictures
// are not source, however long. Code under docs/ (a migration script, a page) still counts.
const DATA_FILE = /^docs\/.*\.(md|json|jsonl|txt|png|svg|jpe?g|gif|csv)$|^(VERSION|CHANGELOG\.md)$|^\.kit\/[^/]+\.json$/;
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$/;
const DOC_FILE = /\.(md|txt|rst)$/i;
// CM6 (c, reproduced on 1.47.0): code a project ships, and a skill's own file, are fix work however small; only tests,
// docs, records and maps are triage (the build 18 plan, section 4).
const SHIPPED_CODE = /\.(c?js|mjs|tsx?|jsx|py|sh|bash|ps1|psm1|go|rs|java|kt|rb|php|cs|swift|c|cc|cpp|h|sql|vue|svelte)$/i;
const SKILL_FILE = /(^|\/)skills\/[^/]+\/SKILL\.md$/i;
// What a sweep or a release commits about itself is not source: a committed contract, the project's caps file
// and a migration file pushed a fix or triage sweep up a tier. Any other added .json still counts.
const KIT_JSON = /^(docs\/migrations\/[^/]+\.json|\.kit\/sweep-approval\.json)$/i;
const TIER_RANK = { triage: 0, fix: 1, feature: 2, 'first push': 3, 'launch gate': 4 };
export const FIX_EXIT = 3;
// A reviewer must rank at least this in the model catalog; the security and novel-lens roles, at least the top rank.
const REVIEWER_MIN_RANK = 2;
const TOP_RANK = 3;
// E40: one reviewer from outside the other roles' model families (a role marked "outside": true), senior, and held to
// this many list-price dollars. Any truthy mark counts, so a mistyped one is checked rather than skipped.
const OUTSIDE_CAP_DOLLARS = 3;
const isOutside = (r) => Boolean(r && r.outside);
// The role a T3 delegate_task receipt must carry: only a task run as a review counts as one.
const T3_ROLE = 'review';
// The line each reviewer's brief carries: the cleared contract's hash and the role's place in it (the sweep guard reads it).
const SWEEP_TAG = /Sweep: ([0-9a-f]{16}) role (\d+)/;
const sweepLine = (hash) => `Each brief carries "Sweep: ${hash} role <n>" (n is the role's place in the contract), its role's "Call cap: <n>" and its ceiling line ("Dollar ceiling: $<x>", or "Token ceiling: <n>" on a log with no dollar baseline).`;
// K182: the brief's ceiling line, in the unit the decision set.
const ceilingLine = (unit, x) => (unit === 'dollars' ? `Dollar ceiling: $${Number(x).toFixed(2)}` : `Token ceiling: ${x}`);

// The roles the log measured, the last CEILING_ROLES of them: what a ceiling and the drift baselines are read from.
// A role whose reviewer crashed and was retried counts as its retry: each run had a whole ceiling of its own.
const ownRun = (r) => (r && r.crashedTokens ? { ...r, tokens: Number(r.tokens) - Number(r.crashedTokens), calls: Number(r.calls) - Number(r.crashedCalls || 0) } : r);
const measuredRoles = (log) => log.filter((e) => e.kind === 'outcome' && Array.isArray(e.roles)).flatMap((e) => e.roles).map(ownRun).filter((r) => r && Number(r.tokens) > 0 && Number(r.calls) > 0).slice(-CEILING_ROLES);
// Nearest rank, so the value is one a real role spent.
const nearestRank = (values, p) => { const v = [...values].sort((a, b) => a - b); return v.length ? v[Math.max(0, Math.ceil(p * v.length) - 1)] : 0; };
const median = (values) => nearestRank(values, 0.5);
// K182 (build 22): a role's ceiling in list-price dollars, forward from its own call cap: its cap x the p90 of what past
// roles on the same model spent a call, plus room for its report. A token ceiling counted cache re-reads (84% of the
// kit's reviewer tokens, 12% of its dollars) and came from other roles' totals, so a bigger diff hit it sooner: 16 roles
// stopped before their cap, where this ceiling stops 4 (bt-meter on the kit's own log, 2026-11-21). Used when every
// role's model has CEILING_MIN past roles with their spend split by kind; otherwise the token ceiling below, as before.
const dollarRoles = (log, key) => log.filter((e) => e.kind === 'outcome' && Array.isArray(e.roles)).flatMap((e) => e.roles).map(ownRun)
	.filter((r) => r && r.split && Number(r.calls) > 0 && !r.crashedTokens && price(r.model).key === key).slice(-CEILING_ROLES);
const perCall = (r) => dollars(r.split, r.model) / Number(r.calls);
const cents = (x) => Math.ceil(x * 100) / 100;
function dollarCeilings(log, roles) {
	const out = [];
	let expected = 0;
	for (const r of roles) {
		const model = roleModel(r);
		const past = dollarRoles(log, price(model).key);
		if (past.length < CEILING_MIN) {
			// An outside model rarely has a baseline of its own; its cap is a ceiling in itself.
			if (!isOutside(r)) return null;
			out.push(OUTSIDE_CAP_DOLLARS);
			expected += OUTSIDE_CAP_DOLLARS;
			continue;
		}
		const ceiling = cents(Number(r.calls) * nearestRank(past.map(perCall), CEILING_PCT) + reportDollars(model));
		out.push(isOutside(r) ? Math.min(ceiling, OUTSIDE_CAP_DOLLARS) : ceiling);
		const usual = Number(r.calls) * median(past.map(perCall));
		expected += isOutside(r) ? Math.min(usual, OUTSIDE_CAP_DOLLARS) : usual;
	}
	return { ceilings: out, unit: 'dollars', expected: cents(expected), from: `the p90 dollars a call of the last ${CEILING_ROLES} roles on each role's model, x its call cap, plus its report` };
}
function ceilingsFor(log, budgets, roles = []) {
	const d = roles.length ? dollarCeilings(log, roles) : null;
	if (d) return d;
	// In tokens, the outside seat's dollars are read at its input price, the dearest a re-read context is billed at.
	const held = (ceilings) => ceilings.map((x, i) => (isOutside(roles[i]) ? Math.min(x, Math.floor((OUTSIDE_CAP_DOLLARS * 1e6) / price(roleModel(roles[i])).input)) : x));
	const past = measuredRoles(log);
	if (past.length < CEILING_MIN) return { ceilings: held(budgets.map((b) => Math.round(b * OVERRUN))), from: `${OVERRUN}x each role's budget (fewer than ${CEILING_MIN} roles measured in this repo's log)` };
	const at = nearestRank(past.map((r) => Number(r.tokens)), CEILING_PCT);
	return { ceilings: held(budgets.map(() => at)), from: `the p90 of the last ${past.length} roles measured` };
}

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const has = (name) => args.includes(name);
const contractFile = args[0] && !args[0].startsWith('--') ? path.resolve(args[0]) : null;
const git = (...a) => safeSpawn.gitRead(contractFile ? path.dirname(contractFile) : process.cwd(), a, { encoding: 'utf8' });
// K218: git for the base copy of the rules, through the safe-spawn read (node's own folder, fsmonitor and every fetch
// protocol off), with lazy fetch off too: a planted git.exe or a hook program in the repo config never runs.
const baseGit = (...a) => safeSpawn.gitRead(contractFile ? path.dirname(contractFile) : process.cwd(), a, { encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
const fullSha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sha = (s) => fullSha256(s).slice(0, 16);
// K357 S1: the checkout the contract sits in (a linked worktree's own, or the main checkout's); '' when git cannot read one.
// Read once: the contract's folder does not move during a run, and each git start costs time on every approval.
let topCache;
const toplevel = () => { if (topCache === undefined) { const t = git('rev-parse', '--show-toplevel'); topCache = t.status === 0 ? t.stdout.trim() : ''; } return topCache; };

// The log: one per repo, in its git folder.
const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
const LOG = common.status === 0 ? path.join(common.stdout.trim(), 'kit-sweep-approvals.jsonl') : null;

// Intake #99 T2: owner-only config rollback (rollbackLatchPath: null, zero env bypasses) and symlink/hardlink/replay hardening.
export const SWEEP_APPROVAL_CONFIG = Object.freeze({
	rollbackLatchPath: null,
	envBypassAllowed: false,
});
const TRUSTED_SWEEP_BASE_REFS = Object.freeze([
	'refs/remotes/origin/HEAD',
	'refs/remotes/origin/main',
	'refs/remotes/origin/master',
	'refs/heads/main',
	'refs/heads/master',
]);
const SAFE_SWEEP_REF = /^(?!-)[A-Za-z0-9._/@^~+-]{1,160}$/;

/**
 * Intake #99 T2: check that a sweep approval state or contract file is a plain regular file with nlink === 1
 * and no symlink/junction ancestor. Fails closed on symlinks, junctions, non-files, and hardlinks.
 */
export function checkApprovalFileSafety(filePath, { allowMissing = true } = {}) {
	if (!filePath || typeof filePath !== 'string') {
		return { ok: false, code: 'INVALID_PATH', error: 'approval state path is missing or invalid' };
	}
	const abs = path.resolve(filePath);
	if (hasLink(abs)) {
		return { ok: false, code: 'SYMLINK_REJECTED', error: `symlink or junction rejected: ${abs}` };
	}
	let st;
	try {
		st = fs.lstatSync(abs);
	} catch (e) {
		if (e && e.code === 'ENOENT' && allowMissing) return { ok: true, missing: true };
		return { ok: false, code: e && e.code === 'ENOENT' ? 'MISSING_FILE' : 'UNREADABLE_FILE', error: `file unreadable (${e?.code || 'error'}): ${abs}` };
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return { ok: false, code: 'NOT_REGULAR_FILE', error: `not a regular file: ${abs}` };
	}
	if (st.nlink !== 1) {
		return { ok: false, code: 'HARDLINK_REJECTED', error: `hardlink rejected (nlink=${st.nlink}): ${abs}` };
	}
	return { ok: true, missing: false, size: st.size };
}

/**
 * Intake #99 T2: read owner-only rollback configuration strictly from committed base kit.config.json via
 * --no-replace-objects. Agent-writable latch files and local env overrides are never honored.
 */
export function readOwnerSweepRollbackConfig(root, refs = []) {
	if (!root) return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha: null };
	const readGit = (...a) => safeSpawn.gitRead(root, ['--no-replace-objects', ...a], { encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
	const candidates = Array.isArray(refs) && refs.length ? [...refs, ...TRUSTED_SWEEP_BASE_REFS] : TRUSTED_SWEEP_BASE_REFS;
	let baseSha = null;
	for (const ref of candidates) {
		if (typeof ref !== 'string' || !SAFE_SWEEP_REF.test(ref)) continue;
		const r = readGit('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`);
		if (r.status === 0 && COMMIT_ID.test(r.stdout.trim())) { baseSha = r.stdout.trim(); break; }
	}
	if (!baseSha) {
		return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha: null };
	}
	if (readGit('cat-file', '-e', `${baseSha}:kit.config.json`).status !== 0) {
		return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha };
	}
	const shown = readGit('show', '--end-of-options', `${baseSha}:kit.config.json`);
	if (shown.status !== 0) {
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error: `unreadable kit.config.json at trusted base ${baseSha.slice(0, 12)}`, baseSha };
	}
	let parsed;
	try { parsed = JSON.parse(shown.stdout); } catch {
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error: `corrupt JSON in kit.config.json at trusted base ${baseSha.slice(0, 12)}`, baseSha };
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error: `invalid kit.config.json at trusted base ${baseSha.slice(0, 12)}`, baseSha };
	}
	const badLatch = (Object.hasOwn(parsed, 'rollbackLatchPath') && parsed.rollbackLatchPath !== null)
		|| ['sweepApproval', 'evt0404', 'mergeGate', 'ciFixGates'].some((k) => parsed[k] && typeof parsed[k] === 'object' && !Array.isArray(parsed[k]) && Object.hasOwn(parsed[k], 'rollbackLatchPath') && parsed[k].rollbackLatchPath !== null);
	if (badLatch) {
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error: `non-null rollbackLatchPath rejected in ${baseSha.slice(0, 12)}:kit.config.json (owner-only config rollback required)`, baseSha };
	}
	return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: `${baseSha.slice(0, 12)}:kit.config.json`, baseSha };
}

/**
 * Intake #99 T2: validate sweep approval log state fail-closed against symlink/hardlink tampering,
 * malformed JSON, broken hash chains, invalid owner-yes heads, and replayed tap IDs.
 */
export function validateApprovalState({ logPath, guardLogPath = null, resumeStore = null } = {}) {
	const faults = [];
	const logSafe = checkApprovalFileSafety(logPath, { allowMissing: true });
	if (!logSafe.ok) faults.push(`approval log unsafe: ${logSafe.error}`);
	if (guardLogPath) {
		const gSafe = checkApprovalFileSafety(guardLogPath, { allowMissing: true });
		if (!gSafe.ok) faults.push(`guard log unsafe: ${gSafe.error}`);
	}
	if (resumeStore) {
		const rSafe = checkApprovalFileSafety(resumeStore, { allowMissing: true });
		if (!rSafe.ok) faults.push(`resume store unsafe: ${rSafe.error}`);
	}
	if (faults.length || logSafe.missing) {
		return { ok: faults.length === 0, faults, lineCount: 0, rollbackLatchPath: null, envBypassAllowed: false };
	}
	const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
	const spentTaps = new Set();
	if (guardLogPath) {
		try {
			for (const l of fs.readFileSync(guardLogPath, 'utf8').split('\n').filter(Boolean)) {
				const row = JSON.parse(l);
				if (row && row.hook === 'approve' && row.kind === 'resume' && typeof row.tap === 'string' && row.tap) {
					spentTaps.add(tapId(row.tap));
				}
			}
		} catch { /* guard log absent or partial */ }
	}
	const logTaps = new Set();
	const decisions = [];
	for (let i = 0; i < lines.length; i++) {
		let e;
		try { e = JSON.parse(lines[i]); } catch { e = null; }
		if (!e || typeof e !== 'object' || Array.isArray(e)) {
			faults.push(`tampered approval log at line ${i + 1}: not a valid JSON object`);
			continue;
		}
		const wantPrev = i ? sha(lines[i - 1]) : '';
		if (e.prev !== wantPrev) {
			faults.push(`tampered approval log at line ${i + 1}: broken hash chain`);
		}
		if (e.kind === 'decision') {
			decisions.push(e);
		}
		if (e.kind === 'owner-yes') {
			if (!headOk(e.head)) {
				faults.push(`tampered approval log at line ${i + 1}: owner-yes has unreadable head`);
			} else if (!decisions.some((d) => d.contract === e.contract && d.hash === e.hash && d.head === e.head)) {
				faults.push(`tampered approval log at line ${i + 1}: owner-yes does not match any prior decision`);
			}
		}
		if ((e.kind === 'owner-yes' || e.kind === 'resume') && typeof e.tap === 'string' && e.tap) {
			const tid = tapId(e.tap);
			if (logTaps.has(tid) || (e.kind === 'owner-yes' && spentTaps.has(tid))) {
				faults.push(`replayed approval tap "${tid}" at line ${i + 1}`);
			}
			logTaps.add(tid);
		}
	}
	return { ok: faults.length === 0, faults, lineCount: lines.length, rollbackLatchPath: null, envBypassAllowed: false };
}

const rawLines = () => {
	if (!LOG) return [];
	const safe = checkApprovalFileSafety(LOG, { allowMissing: true });
	if (!safe.ok || safe.missing) return [];
	return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean);
};
function write(entry) {
	const safe = checkApprovalFileSafety(LOG, { allowMissing: true });
	if (!safe.ok) throw new Error(`refusing to write approval log: ${safe.error}`);
	const lines = rawLines();
	fs.appendFileSync(LOG, JSON.stringify({ time: new Date().toISOString(), ...entry, prev: lines.length ? sha(lines[lines.length - 1]) : '' }) + '\n');
}

// The log's state. A line whose link to the one before is wrong was written by hand; everything after it is
// distrusted until the owner resumes. A resume line is only a claim: it lifts a break or a pause when the guard log and
// the owner's own pop-up record bear it out.
const brokenCause = (i) => `the log was changed by hand at line ${i + 1}`;
function state() {
	if (LOG) {
		const safe = checkApprovalFileSafety(LOG, { allowMissing: true });
		if (!safe.ok) {
			logOpen(`approval log unsafe: ${safe.error}`);
			return { log: [], lastResume: -1, paused: `approval log unsafe (${safe.error})`, pausedAt: new Date().toISOString(), tampered: true };
		}
	}
	const lines = rawLines();
	// Valid JSON that is no object (null, a number, a list) is a hand edit, as a broken line is.
	const log = lines.map((l) => { try { const v = JSON.parse(l); return v && typeof v === 'object' && !Array.isArray(v) ? v : { kind: 'broken' }; } catch { return { kind: 'broken' }; } });
	const breaks = log.map((e, i) => (e.kind === 'broken' || e.prev !== (i ? sha(lines[i - 1]) : '') ? i : -1)).filter((i) => i >= 0);
	let lastResume = -1;
	log.forEach((e, r) => { if (e.kind === 'resume' && !breaks.includes(r) && resumeHolds(log, lines, breaks, r, lastResume)) lastResume = r; });
	const after = breaks.filter((b) => b > lastResume);
	if (after.length) {
		for (const b of after) guardRow(brokenCause(b), { line: b + 1, lineHash: fullSha256(lines[b]) });
		const broken = after[after.length - 1];
		// The pause point is the newest of the guard-log rows written for these breaks at their first sighting: no log
		// line's time counts, before a break or after it, so a Yes stamped before the row cannot resume the pause.
		const at = after.map((b) => guardAt(brokenCause(b), fullSha256(lines[b])));
		const pausedAt = at.includes(undefined) ? undefined : at.sort((a, b) => Date.parse(a) - Date.parse(b)).pop();
		return { log, broken, lastResume, paused: brokenCause(broken), pausedAt };
	}
	// Intake #99 T2: detect replayed tap IDs in owner-yes/resume lines after the last valid resume.
	const seenTaps = new Set();
	for (let i = 0; i < log.length; i++) {
		const e = log[i];
		if ((e.kind === 'owner-yes' || e.kind === 'resume') && typeof e.tap === 'string' && e.tap) {
			const tid = tapId(e.tap);
			if (seenTaps.has(tid) && i > lastResume) {
				const cause = `replayed approval tap "${tid}" at line ${i + 1}`;
				guardRow(cause, { line: i + 1, lineHash: fullSha256(lines[i]) });
				return { log, broken: i, lastResume, paused: cause, pausedAt: guardAt(cause, fullSha256(lines[i])) || new Date().toISOString() };
			}
			seenTaps.add(tid);
		}
	}
	const lastPause = log.map((e, i) => (e.kind === 'pause' ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
	const paused = lastPause > lastResume ? log[lastPause].reason : null;
	const pausedAt = paused ? log[lastPause].time : null;
	return { log, lastResume, paused, pausedAt };
}

// The last pause line after the line `from` and before the line `to`, or -1.
const pauseBetween = (log, from, to) => log.reduce((a, e, i) => (i > from && i < to && e.kind === 'pause' ? i : a), -1);

// The resume store, in the owner's Claude folder: one file per repo, named by the real common git folder, so every
// worktree and the main checkout read the same one. It keeps the folder keys a resume's Yes was read under, so removing
// that worktree later does not put the record out of reach.
const resumeStorePath = () => {
	const real = fs.realpathSync.native(path.dirname(LOG));
	return path.join(ownerHome(), 'kit-yes-spent', `sweep-resume-${fullSha256(process.platform === 'win32' ? real.toLowerCase() : real)}.jsonl`);
};
// The keys saved for one resume. A store that is there but is a link, cannot be read or is not JSON is a fault.
function savedKeys(tap, act, at, rowOwnKeys, trustOwn) {
	const own = [];
	const wide = [];
	const clean = (list) => (Array.isArray(list) ? list.filter((k) => typeof k === 'string' && /^[a-z0-9-]+$/i.test(k)).map((k) => k.toLowerCase()) : []);
	// A filesystem root's key is never a repo's own, so it can only revoke.
	const nonRoot = (list) => clean(list).filter((k) => !/^(?:-|[a-z]--)$/i.test(k));
	if (trustOwn && Array.isArray(rowOwnKeys)) own.push(...nonRoot(rowOwnKeys));
	try {
		const file = resumeStorePath();
		// Read before the missing-store return: a linked folder with no store in it, a dangling link, or a hardlink is not "no store".
		if (hasLink(file)) throw new Error('it is a link');
		if (!fs.existsSync(file)) return { own, wide };
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw new Error('it is not a plain unlinked file');
		for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
			const row = JSON.parse(line);
			if (row.tap !== tap || row.act !== act || row.at !== at) continue;
			if (trustOwn) own.push(...nonRoot(row.ownKeys));
			wide.push(...clean(row.wideKeys));
		}
	} catch (e) { scopeFaults.push(`the resume store cannot be read (${e.code || e.message})`); }
	return { own, wide };
}
// The session ids of every record kept under any of the keys.
function sessionIdsUnder(keys) {
	const root = path.join(ownerHome(), 'projects');
	const ids = new Set();
	const failed = (what, e) => { if (e.code !== 'ENOENT') scopeFaults.push(`${what} cannot be read (${e.code || 'error'})`); };
	let dirs = [];
	try { dirs = fs.readdirSync(root).filter((d) => keys.includes(d.toLowerCase())); } catch (e) { failed('the session records folder', e); }
	for (const d of dirs) {
		try { for (const f of fs.readdirSync(path.join(root, d))) if (f.endsWith('.jsonl') && SESSION_ID.test(f.slice(0, -6))) ids.add(f.slice(0, -6)); } catch (e) { failed('a session record folder', e); }
	}
	return [...ids];
}
const keysOf = (roots, wide) => [...new Set(roots.flatMap((r) => folderKeys(r, wide)))];

// Whether the resume line at r is the owner's: each break since the resume before it was already in the guard log when
// the owner answered, and the pop-up record of the session its tap names holds that Yes, to this pause's act, given
// after them. The Yes must still stand: a later answer in any record in scope takes it back.
function resumeHolds(log, lines, breaks, r, prevResume) {
	const e = log[r];
	const at = Date.parse(e.at);
	if (e.proof !== 'popup' || typeof e.tap !== 'string' || !Number.isFinite(at)) return false;
	const epoch = breaks.filter((x) => x > prevResume && x < r);
	const rows = guardRows();
	// The guard rows that can date this resume's breaks: those between its own resume row and the one before it. A
	// resume with no row of its own reads only the rows since the last one.
	const gIdx = rows.findIndex((x) => isResumeRow(x) && x.tap === e.tap && x.yesAt === e.at);
	const prevG = rows.reduce((a, x, i) => (i < gIdx && isResumeRow(x) ? i : a), -1);
	const windowRows = gIdx >= 0 ? rows.slice(prevG + 1, gIdx) : sinceResume(rows);
	let since = 0;
	for (const b of epoch) {
		const hash = fullSha256(lines[b]);
		// A row with no line hash never vouches: it cannot say which text was seen.
		const matched = windowRows.filter((x) => x.hook === 'approve' && x.cause === brokenCause(b) && typeof x.lineHash === 'string' && x.lineHash === hash).map((x) => Date.parse(x.at)).filter(Number.isFinite);
		if (!matched.length || !matched.every((t) => t <= at)) return false;
		since = Math.max(since, ...matched);
	}
	const pause = pauseBetween(log, prevResume, r);
	if (pause >= 0) since = Math.max(since, Date.parse(log[pause].time));
	if (!Number.isFinite(since) || at < since) return false;
	const code = pause >= 0 ? sha(lines[pause]).slice(0, 6) : epoch.length ? sha(lines[epoch[epoch.length - 1]]).slice(0, 6) : '';
	const sid = e.tap.split(':')[0];
	if (!code || !SESSION_ID.test(sid)) return false;
	const act = `sweep resume ${code}`;
	scopeFaults.length = 0;
	const liveRoots = [...new Set([...repoRoots(), ...worktreeRoots()])];
	const saved = savedKeys(e.tap, act, e.at, gIdx >= 0 ? rows[gIdx].ownKeys : null, gIdx >= 0);
	const allWideKeys = [...new Set([...keysOf(liveRoots, true), ...saved.wide])];
	const allOwnKeys = [...new Set([...keysOf(liveRoots, false), ...saved.own])];
	const allSessionIds = sessionIdsUnder(allWideKeys);
	if (scopeFaults.length) return false;
	const readFaults = [];
	const latest = newest(allSessionIds.map((sId) => sessionLatest(act, { since, sessionId: sId, keys: allWideKeys, faults: readFaults })));
	const inOwn = sessionLatest(act, { since, sessionId: sid, keys: allOwnKeys, faults: readFaults });
	const stands = (x) => Boolean(x && x.yes && x.single && x.tap === e.tap);
	return !readFaults.length && stands(latest) && stands(inOwn);
}

// The lower of the branch's caps and the base's, so a branch cannot drop a limit the project set.
function caps(tier, base) {
	const top = git('rev-parse', '--show-toplevel').stdout.trim();
	const f = top && path.join(top, '.kit', 'sweep-approval.json');
	const out = { maxAgents: Infinity, maxRoleBudget: Infinity, maxTotalBudget: Infinity, ...CAPS[tier] };
	const lower = (text) => {
		let own = {};
		try { own = (JSON.parse(text).caps || {})[tier] || {}; } catch { /* no project caps */ }
		for (const k of Object.keys(out)) if (Number.isFinite(own[k]) && (own[k] > 0 || (k === 'maxExtras' && own[k] === 0))) out[k] = Math.min(out[k], own[k]);
	};
	try { lower(fs.readFileSync(f, 'utf8')); } catch { /* no project caps */ }
	if (base) lower(git('show', `${base}:.kit/sweep-approval.json`).stdout);
	return out;
}

// A package.json change counts as a dependency change only when a dependency field changed: a version bump is not a
// new dependency. Lockfiles and other package files count on any change; an unreadable file counts as a change.
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'overrides', 'resolutions', 'pnpm'];
function depsChanged(base, file) {
	if (!/(^|\/)package\.json$/.test(file)) return true;
	const at = (ref) => { const r = git('show', `${ref}:${file}`); return r.status === 0 ? r.stdout : null; };
	try {
		const [a, b] = [at(base), at('HEAD')].map((t) => (t === null ? {} : JSON.parse(t)));
		return DEP_FIELDS.some((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null));
	} catch { return true; }
}

// A file beside the contract counts as the sweep's own only when it parses as a contract.
const isContract = (f) => { try { const j = JSON.parse(git('show', `HEAD:${f}`).stdout); return typeof j.tier === 'string' && Array.isArray(j.roles); } catch { return false; } };
// What a sweep itself writes beside its contract: reports and contracts, never the work under review. Directly in
// the contract's folder only, and a .json only when it reads as a contract, so work kept there still counts.
function sweepPaper(f) {
	const own = git('rev-parse', '--show-prefix').stdout.trim();
	if (!own || !f.startsWith(own) || f.slice(own.length).includes('/')) return false;
	if (/\.md$/i.test(f)) return true;
	if (!/\.json$/i.test(f)) return false;
	try { const j = JSON.parse(fs.readFileSync(path.join(path.dirname(contractFile), f.slice(own.length)), 'utf8')); return typeof j.tier === 'string' && Array.isArray(j.roles); } catch { return false; }
}

function sweepOwned(f) {
	if (DEP_FILE.test(f)) return false;
	const own = git('rev-parse', '--show-prefix').stdout.trim();
	return KIT_JSON.test(f) || Boolean(own && f.startsWith(own) && !f.slice(own.length).includes('/') && /\.json$/i.test(f) && isContract(f));
}

// The script files a CI workflow names, at one commit: a gate runs them, so a change to one is gate code.
function ciRuns(ref) {
	const out = new Set();
	for (const f of git('ls-tree', '-r', '--name-only', '--full-name', ref, '--', ':(top).github/workflows').stdout.split('\n').filter(Boolean)) {
		for (const m of git('show', `${ref}:${f}`).stdout.matchAll(/(?:^|[\s"'=(])(?:\.\/)?([\w.-]+(?:\/[\w.-]+)*\.(?:mjs|cjs|js|ts|py|sh|ps1))\b/g)) out.add(m[1]);
	}
	return out;
}

// What the branch's diff against its base says, or null when it cannot be read.
function diffFacts() {
	const want = opt('--base');
	const known = (b) => git('rev-parse', '-q', '--verify', `${b}^{commit}`).status === 0;
	// The default branch by its full ref: git reads a plain "origin/main" as a tag of that name first, and a tag
	// could pick the base the diff is read from (1.21.0 handoff item 34). Messages keep the short name.
	const DEFAULTS = ['refs/remotes/origin/main', 'refs/heads/main', 'refs/remotes/origin/master', 'refs/heads/master'];
	const short = (b) => b.replace(/^refs\/(remotes|heads)\//, '');
	const base = (want ? [want] : DEFAULTS).find(known);
	if (!base) return null;
	// A base the lead names must sit on the default branch, or it could shrink the diff the tier is read from.
	const home = want && DEFAULTS.find(known);
	const offBase = home && git('merge-base', '--is-ancestor', base, home).status !== 0 ? short(home) : null;
	// An older commit of the default branch is on it, yet hides what the branch took from it: its caps and its hooks.
	const left = home ? git('merge-base', home, 'HEAD').stdout.trim() : '';
	const staleBase = !offBase && left && git('merge-base', '--is-ancestor', left, base).status !== 0 ? short(home) : null;
	// Renames off: a gate file moved out of its folder must still read as the gate file it was.
	const names = (filter) => git('diff', '--name-only', '-z', '--no-renames', `--diff-filter=${filter}`, `${base}...HEAD`).stdout.split('\0').filter(Boolean);
	const all = names('ACDMRT');
	const added = names('A').filter((f) => !sweepOwned(f));
	const lines = git('diff', '--numstat', '--text', '--no-renames', `${base}...HEAD`).stdout.split('\n').filter(Boolean).filter((l) => !sweepOwned(l.split('\t')[2])).reduce((t, l) => t + (Number(l.split('\t')[0]) || 0) + (Number(l.split('\t')[1]) || 0), 0);
	// Work not yet committed would not be in the diff the floor reads; the sweep's own files are left out.
	const dirty = git('status', '--porcelain', '--untracked-files=all', '--', ':(top)').stdout.split('\n').filter(Boolean).filter((l) => !sweepPaper(l.slice(3)));
	return {
		base,
		// The merge base the branch's diff is read from, as a commit: the log records it, so the same branch in another
		// checkout reads the same base.
		mergeBase: git('merge-base', base, 'HEAD').stdout.trim() || null,
		baseName: short(base),
		offBase,
		staleBase,
		noHome: Boolean(want) && !home,
		head: git('rev-parse', 'HEAD').stdout.trim(),
		dirty,
		all,
		changed: all.length,
		deps: all.filter((f) => DEP_FILE.test(f)).some((f) => depsChanged(base, f)),
		tests: all.some((f) => TEST_FILE.test(f)),
		addedSource: added.filter((f) => !TEST_FILE.test(f) && !DOC_FILE.test(f) && !DATA_FILE.test(f)),
		// CM6 (c): shipped code and skills are fix work at any size (the build 18 plan, section 4).
		shipped: all.filter((f) => !sweepOwned(f) && !TEST_FILE.test(f) && (SHIPPED_CODE.test(f) || SKILL_FILE.test(f))),
		added,
		lines,
		// A workflow may run a script from another folder (working-directory, cd), so a file whose name a workflow names
		// counts by its name alone: reading too much as gate code costs a heavier sweep, too little a lighter one.
		gate: (() => { const ci = new Set([...ciRuns(base), ...ciRuns('HEAD')].map((f) => f.split('/').pop())); return all.filter((f) => GATE_FILE.test(f) || ci.has(f.split('/').pop())); })(),
		// Triage reads the lines that can change behaviour: not docs, records or maps, and not a test line the same
		// change removed from another test file (a split or a move).
		triageLines: triageLines(base),
	};
}

const words = (s) => new Set(String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []);
const overlap = (a, b) => { const x = words(a), y = words(b); const both = [...x].filter((w) => y.has(w)).length; return both / (new Set([...x, ...y]).size || 1); };
// A context entry is a repo path, maybe with a line; anything else (a rule name) has no size on the branch.
const readsLarge = (r) => (Array.isArray(r.context) ? r.context : []).some((x) => { const t = git('cat-file', '-s', `HEAD:${String(x).replace(/:\d+.*$/, '')}`); return t.status === 0 && Number(t.stdout) > LARGE_FILE; });
const filled = (s, min) => typeof s === 'string' && s.replace(/[^A-Za-z0-9]/g, '').length >= min;

const rel = (f) => toPosix(path.relative(process.cwd(), f) || f);
// An owner yes clears a decision only on the decision's own commit: both heads must be commit ids, and equal. A head
// that is missing or unreadable clears nothing.
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const headOk = (h) => typeof h === 'string' && COMMIT_ID.test(h);
const isCleared = (log, i) => log[i].decision === 'approved' || log.some((y, j) => j > i && y.kind === 'owner-yes' && y.contract === log[i].contract && y.hash === log[i].hash && headOk(y.head) && headOk(log[i].head) && y.head === log[i].head);

// A decision the owner's yes could not clear for an unreadable head gets one row in the kit's guard log, so the
// refusal to clear it is visible. A decision with no owner yes has nothing to clear and gets no row.
const GUARD_LOG = LOG && path.join(path.dirname(LOG), 'kit-guard-open.log');
// The guard log's rows that can be read.
function guardRows() {
	if (!GUARD_LOG) return [];
	let text = '';
	try { text = fs.readFileSync(GUARD_LOG, 'utf8'); } catch { return []; }
	return text.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && typeof e === 'object');
}
const isResumeRow = (e) => e.hook === 'approve' && e.kind === 'resume';
// A break row stands only until the owner's next resume: the same line broken again after it is a new break.
const sinceResume = (rows) => rows.slice(rows.reduce((a, e, i) => (isResumeRow(e) ? i : a), -1) + 1);
const sameCause = (e, cause, lineHash) => e.hook === 'approve' && e.cause === cause && (!lineHash || e.lineHash === lineHash);
// One row in the kit's hook log for an outcome the approver could not read (K377 S5). A cause is written once: the same
// cause read again by a later run adds no row.
function guardRow(cause, extra = {}) {
	if (!GUARD_LOG) return;
	const rows = extra.lineHash ? sinceResume(guardRows()) : guardRows();
	if (!rows.some((e) => sameCause(e, cause, extra.lineHash))) fs.appendFileSync(GUARD_LOG, JSON.stringify({ at: new Date().toISOString(), hook: 'approve', cause, ...extra }) + '\n');
}
// The time of the first row approve.mjs wrote for this break since the last resume, or undefined when there is none.
function guardAt(cause, lineHash) {
	const row = sinceResume(guardRows()).find((e) => sameCause(e, cause, lineHash) && typeof e.at === 'string' && Number.isFinite(Date.parse(e.at)));
	return row && row.at;
}
function logUnreadableHeads(log) {
	if (!GUARD_LOG) return;
	// One row per uncleared line ever: a row already written for this contract and hash is kept, not repeated by each run.
	const written = new Set();
	try { for (const l of fs.readFileSync(GUARD_LOG, 'utf8').split('\n')) { try { const e = JSON.parse(l); if (e && e.cause === 'no readable head') written.add(`${e.contract}\n${e.hash}`); } catch { /* not a row */ } } } catch { /* no log yet */ }
	log.forEach((d, i) => {
		if (d.kind !== 'decision' || isCleared(log, i)) return;
		const yes = log.filter((y, j) => j > i && y.kind === 'owner-yes' && y.contract === d.contract && y.hash === d.hash);
		if (!yes.length || (headOk(d.head) && yes.every((y) => headOk(y.head)))) return;
		const key = `${d.contract}\n${d.hash}`;
		if (written.has(key)) return;
		written.add(key);
		fs.appendFileSync(GUARD_LOG, JSON.stringify({ at: new Date().toISOString(), hook: 'approve.mjs', cause: 'no readable head', contract: d.contract, hash: d.hash }) + '\n');
	});
}

// The branch this checkout is on, recorded with each decision: a rebase rewrites the heads, not the name.
const currentBranch = () => git('symbolic-ref', '--short', '-q', 'HEAD').stdout.trim();

// The patch ids of the branch's own commits (base..HEAD), at most PATCH_MAX: the same change after a rebase.
const PATCH_MAX = 200;
// Null when git cannot say: the caller treats that as unknown, never as "no earlier sweep".
function branchPatches(base) {
	if (!base) return [];
	const big = { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, timeout: 600000 };
	const diff = safeSpawn.gitRead(path.dirname(contractFile), ['log', '-p', '--no-merges', `-${PATCH_MAX}`, '--format=commit %H', `${base}..HEAD`], big);
	if (diff.status !== 0 || diff.error) return null;
	if (!diff.stdout) return [];
	const ids = safeSpawn.tool('git', ['patch-id', '--stable'], { ...big, input: diff.stdout });
	return ids.status === 0 && !ids.error ? ids.stdout.split('\n').map((l) => l.split(' ')[0]).filter(Boolean) : null;
}

// The one-sweep loop (the owner, 2026-11-07): a sweep that ran on this branch, found by its HEAD on the branch (not on
// the base) or by the branch name it was cleared on, or null. A sweep closed with --none-ran ran nothing.
function secondPass(log, base) {
	const on = new Map();
	const onBranch = (h) => { if (!on.has(h)) on.set(h, git('merge-base', '--is-ancestor', h, 'HEAD').status === 0 && git('merge-base', '--is-ancestor', h, base).status !== 0); return on.get(h); };
	const branch = currentBranch();
	// A rebase gives the commits new ids and a rename a new name, but each commit keeps its patch (S22-S3).
	const read = branchPatches(base);
	const mine = new Set(read || []);
	// Patches unread here, or unread at an earlier sweep, cannot rule that sweep out: it counts.
	// A row with no readable patch list (none written, or null) cannot rule its sweep out either (K478, as the agent-model lock reads it).
	const samePatches = (e) => read === null || !Array.isArray(e.patches) || e.patches.some((p) => mine.has(p));
	const ran = (k) => log.some((e, j) => j > k && e.kind === 'outcome' && !e.noneRan && e.contract === log[k].contract);
	const i = log.findIndex((e, k) => e.kind === 'decision' && e.head && isCleared(log, k) && ran(k) && ((branch && e.branch === branch) || onBranch(e.head) || samePatches(e)));
	return i >= 0 ? log[i].contract : null;
}

// Each role's budget from its call cap. Over the 2x bound is the owner's; a missing cap or reason is a mistake.
function callBudgets(roles, cap, why, fix) {
	const budgets = [];
	let total = 0;
	roles.forEach((r, i) => {
		const name = `role ${i + 1} (${r.role || r.kind})`;
		const n = r.calls;
		if (!Number.isInteger(n) || n < MIN_CALLS) { fix.push(`${name}: no call cap ("calls": a whole number of ${MIN_CALLS} or more; its budget is computed from that)`); return; }
		if (n > SPECIAL * STANDARD_CALLS) why.push(`${name}: ${n} calls, over ${SPECIAL}x the standard of ${STANDARD_CALLS}`);
		else if (n > STANDARD_CALLS && !(filled(r.callsReason, 15) && words(r.callsReason).size >= 3)) fix.push(`${name}: ${n} calls, over the standard of ${STANDARD_CALLS}, needs a callsReason (why this role needs more)`);
		budgets[i] = budgetFor(n, readsLarge(r) ? GROWTH_LARGE : GROWTH);
		if (budgets[i] > cap.maxRoleBudget) why.push(`${name}: budget ${budgets[i]} over the project's per-role cap of ${cap.maxRoleBudget}`);
		total += budgets[i];
	});
	return { budgets, total };
}

// The cap's hook and the sweep guard sit in the project's settings, and install skips a settings file the project
// changed. disableAllHooks in any layer Claude Code reads (project, local, user) turns both off.
function hookState(base) {
	const top = git('rev-parse', '--show-toplevel').stdout.trim();
	const read = (f) => { try { return fs.readFileSync(path.join(top, '.claude', f), 'utf8'); } catch { return null; } };
	const json = (text) => { try { return JSON.parse(text) || {}; } catch { return {}; } };
	const wired = (text) => { const h = JSON.stringify(json(text).hooks ?? ''); return !json(text).disableAllHooks && h.includes('kit-hooks/call-cap.cjs') && h.includes('kit-hooks/sweep-guard.cjs') && !/{{[A-Z_]+}}/.test(h); };
	const own = read('settings.json');
	const local = read('settings.local.json');
	let user = null;
	if (process.env.CLAUDE_CONFIG_DIR) {
		try { user = fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'); } catch { /* no env user settings */ }
	}
	let userDefault = null;
	try { userDefault = fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'); } catch { /* no default user settings */ }
	if ([own, local, user, userDefault].some((t) => json(t).disableAllHooks)) return 'missing';
	if (wired(own) || wired(local)) return 'wired';
	// Since V3 (1.25.1) the guard launcher the user settings run loads guard.cjs, which runs the call cap and the sweep
	// guard from the Claude config folder's kit-hooks: wired when that entry is whole and both hooks are there.
	// In mirror mode, an overridden CLAUDE_CONFIG_DIR may only stand in for the user's canonical ~/.claude folder
	// when it resolves to that same folder, so no fake launcher can answer for it (the review of fa37f84).
	if (!(IS_MIRROR && process.env.CLAUDE_CONFIG_DIR && fold(KIT_ROOT) !== fold(USER_CLAUDE_REAL))) {
		try {
			const launcher = kitPath('kit-tools', 'kit-launch.cjs');
			const { launcherWired } = req(launcher);
			const node = json(fs.readFileSync(kitPath('kit-install.json'), 'utf8')).node;
			const userSettings = fs.readFileSync(kitPath('settings.json'), 'utf8');
			if (!json(userSettings).disableAllHooks && launcherWired(json(userSettings), launcher, node) && ['call-cap.cjs', 'sweep-guard.cjs'].every((f) => fs.existsSync(kitPath('kit-hooks', f)))) return 'wired';
		} catch { /* no launcher: the project's own settings decide */ }
	}
	// A branch that deletes the settings does not get out of the hook.
	return own === null && !(base && wired(git('show', `${base}:.claude/settings.json`).stdout)) ? 'none' : 'missing';
}
const HOOK_MISSING = 'the call-cap hook is not wired in .claude/settings.json, or the sweep guard is not, or a settings layer sets disableAllHooks: merge both PreToolUse entries from the kit\'s project/.claude/settings.json, with the installed path, and keep hooks on';
const HOOK_NONE = '    No project settings here, so no call-cap hook: each cap rests on the reviewer\'s own count, and only the top model held one in the probe.';

// Every reason this contract is not cleared, and the role kinds it needed. `why` is out of bounds, the owner's call;
// `fix` is a mistake Claude corrects and reruns. A reason is the owner's unless it is written to `fix` here.
function check(c, facts, log = []) {
	const tier = String(c.tier || '').toLowerCase();
	if (OWNER_TIERS.includes(tier)) {
		const why = [`the ${tier} tier is always the owner's call`];
		const fix = hookState(facts && facts.base) === 'missing' ? [HOOK_MISSING] : [];
		return { why, fix, need: {}, ...callBudgets(Array.isArray(c.roles) ? c.roles : [], { maxRoleBudget: Infinity }, why, fix) };
	}
	// Own keys only: "constructor" or "__proto__" would otherwise find an object's built-ins and pass with no floor.
	if (!Object.hasOwn(CAPS, tier)) return { why: [], fix: [`unknown tier "${c.tier}"`], need: {} };
	const why = [];
	const fix = [];
	if (!facts) why.push('cannot read the branch diff against its base (pass --base <ref>)');
	else if (facts.dirty.length) fix.push(`work not committed (${facts.dirty[0].slice(3)}): commit it, so the diff shows the whole change`);
	else if (!facts.changed) fix.push(`no changes against ${facts.baseName}: run it from the branch's own checkout, or pass the right --base`);
	else {
		if (facts.offBase) why.push(`--base ${facts.baseName} is not on ${facts.offBase}: a base off the default branch can shrink the diff the tier is read from`);
		if (facts.staleBase) why.push(`--base ${facts.baseName} is older than where this branch left ${facts.staleBase}: it hides the caps and hooks the branch took from there`);
		if (facts.noHome) why.push(`--base ${facts.baseName} cannot be checked: this repo has no default branch the script knows (main or master)`);
		if (facts.gate.length && TIER_RANK[tier] < TIER_RANK.feature) why.push(`${facts.gate[0]} is gate code (CI, a git hook, a guard, the kit's hooks, tools or install): feature work with the security-sensitive modifier, not ${tier}`);
		if (tier !== 'feature' && facts.addedSource.length) why.push(`an added source file (${facts.addedSource[0]}) is feature work, not ${tier}`);
		const addedCode = facts.added.filter((f) => !DOC_FILE.test(f) && !DATA_FILE.test(f) && !TEST_FILE.test(f));
		if (tier === 'triage' && facts.shipped.length) why.push(`shipped code or a skill (${facts.shipped[0]}) is fix work, not triage`);
		if (tier === 'triage' && (addedCode.length || facts.triageLines > TRIAGE_MAX_LINES)) why.push(`${facts.triageLines} changed lines that are not docs, records or moved tests, ${addedCode.length} added files: more than a triage change`);
	}
	const roles = Array.isArray(c.roles) ? c.roles : [];
	const cap = caps(tier, facts && facts.base);
	if (hookState(facts && facts.base) === 'missing') fix.push(HOOK_MISSING);
	if (!roles.length) fix.push('no roles');
	if (roles.length > cap.maxAgents) why.push(`${roles.length} agents, over the project's ${tier} cap of ${cap.maxAgents}`);
	// A2 (D-3): a refusal is the rule working, so it neither pauses nor writes a triage report.
	if (c.resweepOf !== undefined) return { why: [], fix: [], need: {}, refused: 'there is no re-sweep: one sweep per branch (the owner, 2026-11-17); each fix after it carries a failing-first test, and CI is the gate', first: null };
	const need = { ...NEEDS[tier] };
	const first = null;
	{
		// One sweep per branch: a plain contract after a sweep that ran here is a second pass, the owner's (rule:finding-pipeline).
		logUnreadableHeads(log);
		const done = facts && secondPass(log, facts.base);
		if (done) why.push(`a second sweep on this branch is the owner's under the one-sweep loop (rule:finding-pipeline): ${rel(done)} already ran`);
		if (c.modifiers !== undefined && !(Array.isArray(c.modifiers) && c.modifiers.every((m) => typeof m === 'string'))) fix.push('modifiers must be a list of names, like ["security-sensitive"]');
		const modifiers = new Set(Array.isArray(c.modifiers) ? c.modifiers : []);
		if (facts && facts.deps) modifiers.add('new-dependency');
		if (facts && facts.gate.length) modifiers.add('security-sensitive');
		if (tier === 'fix' && (c.testsChanged || (facts && facts.tests))) need['test-value'] = 1;
		for (const m of modifiers) {
			if (!Object.hasOwn(MODIFIER_NEEDS, m)) { fix.push(`unknown modifier "${m}"`); continue; }
			for (const [k, n] of Object.entries(MODIFIER_NEEDS[m])) need[k] = Math.max(need[k] || 0, n);
		}
	}
	const count = (k) => roles.filter((r) => r.kind === k).length;
	for (const [k, n] of Object.entries(need)) if (count(k) < n) fix.push(`needs ${n} ${k} role(s), has ${count(k)}${facts && facts.deps && k === 'supply-chain' ? ' (the diff changes a package file)' : ''}`);
	// The floor's roles are always allowed; the cap limits what a sweep adds beyond them.
	const extras = roles.length - Object.entries(need).reduce((t, [k, n]) => t + Math.min(count(k), n), 0);
	if (extras > cap.maxExtras) why.push(`${extras} roles beyond the ${tier} floor, over its cap of ${cap.maxExtras}`);
	roles.forEach((r, i) => {
		const name = `role ${i + 1} (${r.role || r.kind})`;
		if (!KINDS.includes(r.kind)) fix.push(`${name}: unknown kind "${r.kind}" (one of: ${KINDS.join(', ')})`);
		if (!filled(r.question, 15)) fix.push(`${name}: no real question`);
		if (!Array.isArray(r.context) || !r.context.length || !r.context.every((x) => filled(x, 2))) fix.push(`${name}: no context (the files, rule and spec its lens needs)`);
		else if (r.context.length > MAX_CONTEXT) why.push(`${name}: ${r.context.length} context entries, over ${MAX_CONTEXT}: a role's context is what its lens needs`);
		if (!filled(r.finding, 8)) fix.push(`${name}: no finding shape`);
		// The reviewer model rule (rule:ci-gate): security and the novel lens stay on the top model.
		// Read from the model catalog's rank (rule E36), so a reviewer from any provider the catalog names counts by its rank.
		if (r.model !== undefined) {
			const got = catalogRank(r.model, r.effort);
			if (TOP_ONLY.includes(r.kind) && got < TOP_RANK) fix.push(`${name}: a ${r.kind} role stays on the top model (rank ${TOP_RANK} or higher), not "${r.model}" (rank ${got})`);
			else if (got === 0) why.push(`${name}: model "${r.model}" is outside the reviewer model rule (it is not in the model catalog)`);
			else if (got < REVIEWER_MIN_RANK) why.push(`${name}: model "${r.model}" is outside the reviewer model rule (rank ${got}, under rank ${REVIEWER_MIN_RANK})`);
		}
	});
	const { budgets, total } = callBudgets(roles, cap, why, fix);
	if (total > cap.maxTotalBudget) why.push(`total budget ${total} over the project's ${tier} cap of ${cap.maxTotalBudget}`);
	for (let i = 0; i < roles.length; i++) for (let j = i + 1; j < roles.length; j++) {
		if (overlap(roles[i].question, roles[j].question) >= CLONE) fix.push(`roles ${i + 1} and ${j + 1} ask the same question (a clone)`);
	}
	return { why, fix, need, extras, cap, first, budgets, total };
}

// Findings carried from an earlier sweep, still open until a later outcome closes them.
const openCarries = (log) => log.filter((e) => e.kind === 'outcome').reduce((t, e) => t + (Number(e.carried) || 0) - (Number(e.closedCarries) || 0), 0);

// What the owner reads at a stop: what tripped, the numbers, the log lines and the ways forward.
const FIXES = [
	[/paused/,'The owner reviews the log first (`approve.mjs --summary`), then resumes with a Yes in the pop-up; until then every sweep goes to the owner.'],
	[/not committed|no changes|cannot read the branch diff/, 'Commit the work and run approve.mjs from the branch\'s own checkout (pass `--base <ref>` if it cannot find the base).'],
	[/needs \d+ \S+ role/, 'Add the missing floor role(s) and run approve.mjs again.'],
	[/beyond the \S+ floor|agents, over/, 'Drop the extra roles, or split the change into smaller PRs.'],
	[/call cap \(|\d calls, over/, `Set each role's "calls" at ${STANDARD_CALLS} or under, or up to ${SPECIAL}x with a callsReason; the budget is computed from it.`],
	[/per-role cap|total budget/, 'Lower the roles\' "calls" until the computed budget fits the project\'s cap, or the owner decides.'],
	[/went lighter/, 'Put back what the stop named and run approve.mjs again, or the owner agrees the lighter sweep.'],
	[/outside the reviewer model rule/, 'Name opus or sonnet for the role, or the owner agrees the model.'],
	[/was cut short/, 'The owner\'s yes on this contract closes that sweep unmeasured; list any findings left unfixed in the handoff by hand.'],
	[/call-cap hook/, 'Merge the PreToolUse entry for kit-hooks/call-cap.cjs into the project\'s .claude/settings.json.'],
	[/question|context|finding shape|unknown|no roles|top model/, 'Fix the named role in the contract and run approve.mjs again.'],
	[/log the outcome of the last approved sweep/, 'Log that sweep\'s outcome with --agents; if no reviewer started under it, close it with `--outcome --none-ran`.'],
	[/over the budget|repeated between roles|escaped|ran on .*; the contract named/, 'The owner reads the sweep\'s report and the per-role numbers above, decides whether the trip was a real failure, and resumes or adjusts.'],
	[/kit-red-runs/, 'The owner reads kit-red-runs.jsonl in the git common folder: only flow-check red writes a row there, signed with the project\'s proof key.'],
];
const fixOptions = (reasons) => [...new Set(reasons.flatMap((w) => FIXES.filter(([re]) => re.test(w)).map(([, how]) => how)))];
function triage(title, reasons, numbers) {
	const f = contractFile.replace(/\.json$/i, '') + '.triage.md';
	const options = fixOptions(reasons);
	const text = [
		`# Triage: ${title}`, '',
		`Written by approve.mjs at ${new Date().toISOString()} for ${rel(contractFile)} at HEAD ${git('rev-parse', '--short', 'HEAD').stdout.trim() || 'unknown'}.`, '',
		'## What tripped', '', ...reasons.map((w) => `- ${w}`), '',
		'## The numbers', '', ...numbers.map((n) => `- ${n}`), '',
		// The report sits in the working tree, so its log lines carry relative paths and leave out the owner's words.
		'## The log lines', '', '```json', ...rawLines().slice(-5).map((l) => { try { const { words: _w, note: _n, ...e } = JSON.parse(l); return JSON.stringify({ ...e, ...(e.contract ? { contract: rel(e.contract) } : {}), ...(e.resweepOf ? { resweepOf: rel(e.resweepOf) } : {}) }); } catch { return '(unreadable line)'; } }), '```', '',
		'## Fix options', '', ...options.map((o) => `- ${o}`),
		'- Or the owner decides. After an ask: they tap Yes in a pop-up quoting the act the ask printed (`sweep yes <code>`), and the lead logs it with `approve.mjs <contract.json> --owner-yes`. After a pause: the same, with `sweep resume <code>` (`--summary` prints it) and `approve.mjs --resume`.', '',
	].join('\n');
	fs.writeFileSync(f, text);
	return toPosix(f);
}

// K182 (build 22; Max's pick 2026-11-21, "All of it, run the trial"): a reviewer's cost grows with the square of what it
// reads (each call re-reads it all), and builds grew about 4x while the roles stayed fixed. A role that reads the diff
// for its own lens gets one reviewer per slice of the diff, so each reviewer stays the size of a small build and the
// sweep grows in a line with the change. The cross-file lenses keep what they were given: blast radius and the
// security angles. The changed files a role's context names (every changed file when it names none) are what it
// slices. SLICE_LINES is a start value, not a measured
// one: the control-vs-split trial and the outcome log set it.
const WHOLE_DIFF = ['security', 'blast-radius', 'privacy', 'supply-chain', 'data-loss', 'triage'];
const SLICE_LINES = 600;
// A path as a brief's git line names it. An allow-list of characters, so a symbol neither bash nor PowerShell was
// checked for is never let through (PowerShell reads the Unicode quotes U+2018 to U+201F as quote marks, which a
// deny-list of ASCII quotes would miss): printable ASCII and Unicode letters and digits only, with no leading colon
// (git reads it as pathspec magic). Double quotes when nothing in the path is special inside them, else single quotes
// when it holds no single quote; null otherwise, which decide() sends back.
const NAMEABLE = /^(?!:)[\x20-\x7e\p{L}\p{N}]+$/u;
const shellName = (f) => (!NAMEABLE.test(f) ? null : !/["`$\\!]/.test(f) ? `"${f}"` : !f.includes("'") ? `'${f}'` : null);
// What a split decided, as one hash: each run role's slice files in order, for the owner's yes to match against the ask.
const sliceHash = (runRoles) => sha(JSON.stringify(runRoles.map((r) => r.sliceFiles || [])));
function splitRoles(roles, facts) {
	// -z: git prints a path with a non-ASCII byte C-quoted, so the name the numstat gives would match no changed file.
	const files = facts ? git('diff', '--numstat', '-z', '--text', '--no-renames', `${facts.base}...HEAD`).stdout.split('\0').filter(Boolean).map((r) => { const [a, d, ...p] = r.split('\t'); return [a, d, p.join('\t')]; })
		.filter((p) => p[2] && !sweepOwned(p[2])).map(([a, d, file]) => ({ file, n: (Number(a) || 0) + (Number(d) || 0) })).sort((x, y) => x.file.localeCompare(y.file)) : [];
	const lines = new Map(files.map((x) => [x.file, x.n]));
	// Files in path order, a group closed when the next file would take it past SLICE_LINES; a larger file is a group alone.
	const slices = (names) => {
		const groups = [];
		let cur = [];
		let size = 0;
		for (const f of names) { const n = lines.get(f); if (cur.length && size + n > SLICE_LINES) { groups.push(cur); cur = []; size = 0; } cur.push(f); size += n; }
		if (cur.length) groups.push(cur);
		return groups;
	};
	const out = [];
	const roleOf = [];
	const unnameable = new Set();
	roles.forEach((r, i) => {
		// A role reads the changed files its context names (the whole diff when it names none); its other context entries
		// (a rule, an unchanged file) go with every slice.
		const context = Array.isArray(r.context) ? r.context.map(String) : [];
		const own = context.length ? context.filter((x) => lines.has(x)).sort() : [...lines.keys()];
		const rest = context.filter((x) => !lines.has(x));
		// The outside seat is one reviewer with one cap: slicing it would give the cap to each slice.
		const groups = WHOLE_DIFF.includes(r.kind) || isOutside(r) ? [] : slices(own);
		if (groups.length < 2) { out.push(r); roleOf.push(i); return; }
		// sliceFiles are the exact changed paths: writeBriefs names them as they are, not as a context entry with a line range.
		groups.forEach((g, k) => { g.filter((f) => !shellName(f)).forEach((f) => unnameable.add(f)); out.push({ ...r, context: [...g, ...rest], sliceFiles: g, part: `${k + 1} of ${groups.length}` }); roleOf.push(i); });
	});
	return { roles: out, roleOf: out.length > roles.length ? roleOf : null, unnameable: [...unnameable] };
}

// NEW-9: the finding taxonomy. A finding is Important (critical, high, medium), a Nit (low, nit) or Pre-existing (flagged
// so, or class Pre-existing). The check below sends back a sweep that files a real finding as a Nit, leaves an Important
// open at the end of round 2, files a Pre-existing finding nobody can check, or runs past five Nits.
const NIT_CAP = 5;
const IMPORTANT = ['critical', 'high', 'medium'];
const sevOf = (f) => String((f && f.severity) ?? '').trim().toLowerCase();
const named = (v) => typeof v === 'string' && v.trim() !== '';

export function classifyFinding(f) {
	if (f && (f.preExisting === true || /^pre-existing$/i.test(String(f.class ?? '').trim()))) return 'Pre-existing';
	// An unknown severity is read as Important: a finding is never a Nit by a word nobody can read.
	return ['low', 'nit'].includes(sevOf(f)) ? 'Nit' : 'Important';
}

// null when a finding can be checked (it names its file and a command that reproduces it), else what it lacks.
export function checkableMethodFault(f) {
	const missing = [];
	if (!f || !named(f.file)) missing.push('file');
	if (!f || !named(f.reproCmd)) missing.push('reproCmd');
	return missing.length ? `a checkable finding names its ${missing.join(' and ')}` : null;
}

// One round's findings, in either shape the reports use: class, status and preExisting, or downgradedTo, open and preExisting.
export function validateSweepTaxonomy({ round, findings } = {}) {
	const faults = [];
	const list = Array.isArray(findings) ? findings : null;
	if (!list) return { exit: FIX_EXIT, faults: ['the findings are not a list'] };
	if (Buffer.byteLength(JSON.stringify(list)) > 40960) return { exit: FIX_EXIT, faults: ['the findings list is over 40960 bytes'] };
	// F3.5: the round is a whole number from 1; 'round 2' or none is no round, so the round-2 rule is never skipped by its spelling.
	if (!Number.isInteger(round) || round < 1) return { exit: FIX_EXIT, faults: [`the round ${JSON.stringify(round)} is not a whole number of 1 or more`] };
	let nits = 0;
	// Each label is read trimmed and in any case, so " Nit " or "LOW" files a finding as a Nit the same as "nit".
	const word = (v) => String(v ?? '').trim().toLowerCase();
	list.forEach((f, i) => {
		const id = (f && f.id) || `finding ${i + 1}`;
		const cls = classifyFinding(f);
		const sev = sevOf(f);
		const filedAsNit = ['nit', 'low'].includes(word(f && f.class)) || ['nit', 'low'].includes(word(f && f.downgradedTo));
		if (cls === 'Nit') nits++;
		if (cls === 'Important' && IMPORTANT.includes(sev) && filedAsNit) faults.push(`${id}: a ${sev} finding is filed as a Nit; a critical, high or medium finding stays Important`);
		if (cls === 'Pre-existing') {
			const missing = checkableMethodFault(f);
			if (missing) faults.push(`${id}: a Pre-existing finding must be checkable: ${missing}`);
		}
		// From round 2 an Important finding is closed only when it says so: open false, or a closed status. No status, open,
		// deferred or any other word is still open.
		const status = word(f && f.status);
		const closed = f && f.open !== true && status !== 'open' && status !== 'deferred' && (f.open === false || /^(?:fixed|closed|resolved|accepted)$/.test(status));
		if (round >= 2 && cls === 'Important' && !closed) faults.push(`${id}: an Important finding is still open at the end of round ${round}`);
	});
	if (nits > NIT_CAP) faults.push(`${nits} Nits, over the cap of ${NIT_CAP}`);
	return { exit: faults.length ? FIX_EXIT : 0, faults };
}

// The faults that stop a sweep before it starts: an open item in the parking lot (.kit/parking-lot.jsonl, a line that does
// not read counts as open), or a Value cell of standards/project-adapter.md that is still a placeholder.
export function preSweepGateFaults(root) {
	const faults = [];
	let lot = null;
	// A .kit folder or a lot file that is a link or hardlink, or a lot that cannot be read, is a fault: only a missing file is no lot.
	const plain = (p, want) => { try { const st = fs.lstatSync(p); return st.isSymbolicLink() ? 'is a link' : (want === 'dir' ? st.isDirectory() : st.isFile() && st.nlink === 1) ? null : (want === 'file' && st.isFile() && st.nlink !== 1 ? 'is a hardlink' : 'is not a plain file or folder'); } catch (e) { return e.code === 'ENOENT' ? 'missing' : `cannot be read (${e.code || e.message})`; } };
	const kitProblem = plain(path.join(root, '.kit'), 'dir');
	const lotFile = path.join(root, '.kit', 'parking-lot.jsonl');
	const lotProblem = kitProblem === 'missing' ? 'missing' : kitProblem ? null : plain(lotFile, 'file');
	if (kitProblem && kitProblem !== 'missing') faults.push(`the parking lot cannot be read: .kit ${kitProblem}`);
	else if (lotProblem && lotProblem !== 'missing') faults.push(`the parking lot cannot be read: .kit/parking-lot.jsonl ${lotProblem}`);
	else if (lotProblem === null) {
		try { lot = fs.readFileSync(lotFile, 'utf8'); } catch (e) { faults.push(`the parking lot cannot be read: .kit/parking-lot.jsonl (${e.code || e.message})`); }
	}
	if (lot !== null) {
		lot.split(/\r?\n/).forEach((line, i) => {
			if (line.trim() === '') return;
			let r = null;
			try { r = JSON.parse(line); } catch { /* reported below */ }
			if (!r || typeof r !== 'object' || !/^P-[1-9]\d{0,8}$/.test(String(r.id)) || !named(r.text) || !['open', 'triaged'].includes(r.status) || (r.status === 'triaged' && !(['now', 'next', 'drop'].includes(r.disp) && typeof r.why === 'string' && r.why.trim() !== '' && typeof r.triagedAt === 'string' && r.triagedAt !== ''))) faults.push(`the parking lot (.kit/parking-lot.jsonl) has an unreadable line ${i + 1}: fix or remove it`);
			else if (r.status === 'open') faults.push(`the parking lot still holds ${r.id} open ("${String(r.text).slice(0, 60)}"): triage it now, next or drop before the sweep`);
		});
	}
	let adapter = null;
	// F3.7: the adapter is read as the lot is: only a missing standards folder or adapter is no adapter; a link, a folder in
	// its place or a read error is a fault, so a placeholder is never hidden behind a file nobody can read.
	const stdProblem = plain(path.join(root, 'standards'), 'dir');
	const adapterFile = path.join(root, 'standards', 'project-adapter.md');
	const adapterProblem = stdProblem === 'missing' ? 'missing' : stdProblem ? null : plain(adapterFile, 'file');
	if (stdProblem && stdProblem !== 'missing') faults.push(`the project adapter cannot be read: standards ${stdProblem}`);
	else if (adapterProblem && adapterProblem !== 'missing') faults.push(`the project adapter cannot be read: standards/project-adapter.md ${adapterProblem}`);
	else if (adapterProblem === null) {
		try { adapter = fs.readFileSync(adapterFile, 'utf8'); } catch (e) { faults.push(`the project adapter cannot be read: standards/project-adapter.md (${e.code || e.message})`); }
	}
	if (adapter !== null) {
		const slots = adapterValueSlots(adapter);
		if (slots.length) faults.push(`standards/project-adapter.md still holds ${[...new Set(slots)].join(' and ')} in a Value cell: fill it in before the sweep`);
	}
	return faults;
}

// E40 with "degradedDeliberation": true: allowed only while the repo's kit.config.json (models.measured) names fewer than
// FAMILIES_FULL active families. A link, a non-file, text that does not read as JSON or a config with no models.measured list
// fails closed, so the flag is never taken on a config nobody can read. F3.1: a checkout with the file deleted is read from
// the commits (HEAD, then the base), so deleting it is no way round the family count; only a repo whose working tree and
// commits all lack it has no active models.
const FAMILIES_FULL = 3;
const LIVE_SENIOR_MIN = 2;

/**
 * SPOF-05: the Ladder step a live pool reaches (contracts.mjs seniorLadderOf): L0 two tier-4 families, L1 one tier-4 family
 * and a senior model of another, L2 one tier-4 family and a second senior model of it, L3 senior models of two families and
 * no tier-4 one, and 'refuse' under 2 live senior models.
 *
 * Args:
 *     livePool: { tier4ModelsByFamily, tier3ModelsByFamily }
 *
 * Returns:
 *     { level, t4Families, seniorFamilies, seniorCount }
 */
export function seniorLadder(livePool) {
	if (!proof || typeof proof.seniorLadderOf !== 'function') return { level: 'refuse', t4Families: [], seniorFamilies: [], seniorCount: 0 };
	return proof.seniorLadderOf(livePool);
}

// SPOF-05 rollback latch in <common>/spof05-degraded-seats-rollback.json: absent or { active: false } is off; active,
// corrupt, non-ASCII or >4KB is on; symlink or non-file is a fault.
function spof05LatchState(common) {
	if (typeof common !== 'string' || common === '') return { on: false };
	const file = path.join(common, 'spof05-degraded-seats-rollback.json');
	let st;
	try { st = fs.lstatSync(file); } catch (e) { return e && e.code === 'ENOENT' ? { on: false } : { fault: `spof05 rollback latch unreadable (${e.code || e.message})` }; }
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return { fault: 'spof05-degraded-seats-rollback.json is a link, hardlink, or not a plain file' };
	if (st.size > 4096) return { on: true };
	try {
		const buf = fs.readFileSync(file);
		if (!buf.every((b) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d)) return { on: true };
		const doc = JSON.parse(buf.toString('ascii'));
		return { on: !(doc && typeof doc === 'object' && !Array.isArray(doc) && doc.active === false) };
	} catch { return { on: true }; }
}

// Load <common>/kit-outage-receipt.json, proof key, live planSha256 and real livePool for decide()'s degradedFaults check.
function loadDecideOutage(root) {
	if (!root) return undefined;
	const common = path.dirname(LOG);
	const latch = spof05LatchState(common);
	if (latch.fault) return { commonDir: common };
	if (latch.on) return undefined;
	const receiptFile = path.join(common, 'kit-outage-receipt.json');
	let st;
	try { st = fs.lstatSync(receiptFile); } catch (e) { return e && e.code === 'ENOENT' ? undefined : { commonDir: common, receipt: null }; }
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return { commonDir: common, receipt: null };
	let receipt;
	try { receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')); } catch { return { commonDir: common, receipt: null }; }
	const key = proof && typeof proof.readRedRunKey === 'function' ? proof.readRedRunKey([root, ...repoRoots()]) : null;
	const readPlainJson = (p) => {
		try {
			const s = fs.lstatSync(p);
			if (s.isSymbolicLink() || !s.isFile() || s.nlink !== 1) return null;
			return JSON.parse(fs.readFileSync(p, 'utf8'));
		} catch { return null; }
	};
	// R2-F5: the live pool is <common>/kit-live-pool.json only, never the working tree's kit.config.json, which a branch writes.
	let livePool = null;
	const pool = readPlainJson(path.join(common, 'kit-live-pool.json'));
	if (pool && Array.isArray(pool.providers)) livePool = resolvePool(pool);
	else if (pool && pool.tier4ModelsByFamily && pool.tier3ModelsByFamily) livePool = pool;
	let planSha256;
	const gateLock = readPlainJson(path.join(common, 'kit-gate-lock.json'));
	if (gateLock && typeof gateLock.plan === 'string' && gateLock.plan !== '' && gateLock.plan !== 'none') {
		try { planSha256 = fullSha256(fs.readFileSync(path.resolve(root, gateLock.plan), 'utf8').replace(/\r\n/g, '\n')); } catch { /* fall through */ }
	}
	if (!planSha256) {
		// R2-F6: a plan lock's planSha256 is read only from a lock that validates against the live pool.
		const planLock = readPlainJson(path.join(common, 'kit-plan-lock.json'));
		const valid = planLock && proof && typeof proof.validatePlanLockReceipt === 'function' && proof.validatePlanLockReceipt(planLock, { livePool }).ok;
		if (valid && typeof planLock.planSha256 === 'string') planSha256 = planLock.planSha256;
	}
	return { commonDir: common, receipt, key, planSha256, livePool, now: Date.now() };
}

// SPOF-05 (G3-1): on a repo whose measured models name FAMILIES_FULL or more families, degradedDeliberation stands only on a
// kit-outage-receipt/v1 that verifies for this repo and the live plan, with fewer than FAMILIES_FULL senior families live and at
// least LIVE_SENIOR_MIN live senior models on the Ladder. Without it a real outage would deadlock every sweep.
function outageFaults(root, outage) {
	const no = (why) => [`E40: "degradedDeliberation": true is refused on a ${FAMILIES_FULL}+ family repo: ${why}`];
	if (outage.commonDir) {
		const latch = spof05LatchState(outage.commonDir);
		if (latch.fault) return no(latch.fault);
		if (latch.on) return no('spof05-degraded-seats-rollback.json latch is active');
	}
	if (!proof || typeof proof.verifyOutageReceipt !== 'function') return no('contracts.mjs cannot verify a kit-outage-receipt/v1');
	const v = proof.verifyOutageReceipt(outage.receipt, { key: outage.key, repoRoot: root, planSha256: outage.planSha256, now: typeof outage.now === 'number' ? outage.now : Date.now(), livePool: outage.livePool });
	if (!v.ok) return no(`the kit-outage-receipt/v1 does not verify (${v.errors.join('; ')})`);
	const ladder = seniorLadder(outage.livePool);
	if (ladder.level === 'refuse') return no(`under ${LIVE_SENIOR_MIN} live senior models (${ladder.seniorCount} live), so no Ladder step L0..L3 seats a plan`);
	if (ladder.seniorFamilies.length >= FAMILIES_FULL) return no(`${ladder.seniorFamilies.length} senior families are live (${ladder.seniorFamilies.join(', ')}), so full deliberation is available`);
	return [];
}

/**
 * R2-F6: a degraded sweep taken on an outage receipt runs on the live pool: its deliberator is a live senior model, each
 * reviewer is of a family with a live senior model, and while 2 or more senior families are live the deliberator and the
 * reviewers span 2 of them.
 *
 * Args:
 *     c: the Swarm Contract (deliberator, roles)
 *     outage: { livePool } as loadDecideOutage reads it
 *
 * Returns:
 *     the faults, empty when the seats stand
 */
export function degradedSeatFaults(c, outage) {
	if (!c || !c.deliberator || !outage || typeof outage !== 'object') return [];
	const no = (why) => `E40: "degradedDeliberation": true is refused: ${why}`;
	const ladder = seniorLadder(outage.livePool);
	const faults = [];
	const live = proof && typeof proof.isLiveSeniorModel === 'function' && proof.isLiveSeniorModel(c.deliberator.model, c.deliberator.effort, outage.livePool);
	if (!live) faults.push(no(`the deliberator's model "${c.deliberator.model}" is not a live senior model in kit-live-pool.json`));
	const reviewers = (Array.isArray(c.roles) ? c.roles : []).map((r, i) => ({ i, model: roleModel(r), family: modelFamilyOf(roleModel(r)) }));
	for (const r of reviewers) if (!ladder.seniorFamilies.includes(r.family)) faults.push(no(`role ${r.i + 1}'s reviewer model "${r.model}" is of no family live in kit-live-pool.json`));
	if (ladder.seniorFamilies.length >= 2) {
		const used = new Set([modelFamilyOf(c.deliberator.model), ...reviewers.map((r) => r.family)].filter(Boolean));
		if (used.size < 2) faults.push(no(`${ladder.seniorFamilies.length} senior families are live (${ladder.seniorFamilies.join(', ')}), but the deliberator and reviewers are of one family`));
	}
	return faults;
}

/**
 * E40 with "degradedDeliberation": true. The working tree's kit.config.json and each ref's (HEAD, then the base) are read; one
 * that cannot be read fails closed, and one whose models.measured names FAMILIES_FULL or more families refuses the flag unless
 * outage carries a verified outage receipt (SPOF-05), so shrinking the working tree never gets round HEAD's count.
 *
 * Args:
 *     root: the checkout's top folder
 *     refs: the commits read after the working tree
 *     outage: optional { receipt, key, livePool, planSha256, now }
 *
 * Returns:
 *     the faults, empty when the flag stands
 */
export function degradedFaults(root, refs = ['HEAD'], outage) {
	if (!root) return [];
	const file = path.join(root, 'kit.config.json');
	// Each source's answer: { closed } when it cannot be read as a measured list, { full } when it names FAMILIES_FULL+ families.
	const checkSource = (text, from) => {
		const closed = (why) => ({ closed: [`E40: "degradedDeliberation": true is refused: ${from} ${why}, so the active model families are unknown`] });
		let measured;
		try { measured = JSON.parse(text)?.models?.measured; } catch { return closed('is not valid JSON'); }
		if (!Array.isArray(measured)) return closed('has no models.measured list');
		const models = measured.filter((m) => typeof m === 'string');
		const pool = resolvePool({ providers: [{ models }] });
		return pool.activeFamilies.length >= FAMILIES_FULL ? { full: [`E40: "degradedDeliberation": true is refused: ${from} names ${pool.activeFamilies.length} active model families (${pool.activeFamilies.join(', ')}), so full deliberation is available`] } : {};
	};
	const answers = [];
	let st = null;
	try { st = fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') return [`E40: "degradedDeliberation": true is refused: ${file} cannot be read (${e.code || e.message}), so the active model families are unknown`]; }
	if (st) {
		if (st.isSymbolicLink() || !st.isFile()) return [`E40: "degradedDeliberation": true is refused: ${file} is a link or not a plain file, so the active model families are unknown`];
		let text;
		try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return [`E40: "degradedDeliberation": true is refused: ${file} cannot be read (${e.code || e.message}), so the active model families are unknown`]; }
		answers.push(checkSource(text, file));
	}
	for (const ref of refs) {
		const shown = git('show', `${ref}:kit.config.json`);
		if (shown.status === 0) answers.push(checkSource(shown.stdout, `${ref}:kit.config.json`));
	}
	const closed = answers.find((a) => a.closed);
	if (closed) return closed.closed;
	const full = answers.find((a) => a.full);
	if (!full) return [];
	return outage && typeof outage === 'object' ? outageFaults(root, outage) : full.full;
}

// E40: the faults of the outside seat. It adds a view only when it is one seat, senior, and of a family no other
// reviewer shares; a reviewer in no known family could share it, so that fails closed.
function outsideFaults(roles) {
	const seats = roles.map((r, i) => ({ r, i })).filter((x) => isOutside(x.r));
	if (!seats.length) return [];
	if (seats.length > 1) return [`E40: ${seats.length} roles are marked outside: a sweep has at most one outside seat`];
	const [{ r, i }] = seats;
	const model = roleModel(r);
	const family = modelFamilyOf(model);
	const name = `E40: the outside seat (role ${i + 1}, ${model})`;
	if (!family) return [`${name} is of no family the catalog knows`];
	const faults = [];
	if (catalogRank(model, r.effort) !== TOP_RANK) faults.push(`${name} is rank ${catalogRank(model, r.effort)}, and the outside seat is a rank ${TOP_RANK} (tier-3) model`);
	const others = roles.filter((_, k) => k !== i).map((x) => modelFamilyOf(roleModel(x)));
	if (others.some((f) => !f || f === family)) faults.push(`${name} is not shown to be outside: another role runs on the ${family} family, or on no known family`);
	return faults;
}

const SHA64 = /^[0-9a-f]{64}$/;
const claudeHome = () => (IS_MIRROR ? KIT_ROOT : process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
const installRecord = (home) => { try { return JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')) || {}; } catch { return {}; } };

// SPOF-04 (NG #115): the runtime bundle's verify.mjs, <home>/kit-tools/verify.mjs, when the install record hashes it under
// files["kit-tools/verify.mjs"] and every kit-tools/runtime/* entry on disk still has its recorded hash. A moved or edited
// kit folder then never decides a sweep. A changed copy, a link (including home), a copy under .agents or .codex, or a
// Claude folder inside the reviewed repo is none.
function bundledVerify(record, home, repoRoot) {
	try {
		const files = record.files && typeof record.files === 'object' ? record.files : null;
		if (!files) return null;
		const resolvedHome = path.resolve(home);
		const homeSt = fs.lstatSync(resolvedHome);
		if (homeSt.isSymbolicLink() || !homeSt.isDirectory()) return null;
		const runtimeKeys = Object.keys(files).filter((k) => k.startsWith('kit-tools/runtime/'));
		const must = ['kit-tools/verify.mjs', ...runtimeKeys];
		const repo = repoRoot ? realOf(repoRoot) : null;
		if (repo && insideDir(realOf(resolvedHome), repo)) return null;
		let verifyReal = null;
		for (const key of must) {
			const want = files[key];
			if (!SHA64.test(String(want))) return null;
			const parts = key.split('/');
			if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
			let cur = resolvedHome;
			for (let i = 0; i < parts.length - 1; i++) {
				cur = path.join(cur, parts[i]);
				const dSt = fs.lstatSync(cur);
				if (dSt.isSymbolicLink() || !dSt.isDirectory()) return null;
			}
			const file = path.join(cur, parts[parts.length - 1]);
			const st = fs.lstatSync(file);
			if (st.isSymbolicLink() || !st.isFile()) return null;
			const real = fs.realpathSync.native(file);
			if (AGENTS_DIR_RE.test(toPosix(file)) || AGENTS_DIR_RE.test(toPosix(real))) return null;
			if (repo && insideDir(real, repo)) return null;
			if (fullSha256(fs.readFileSync(real)) !== want) return null;
			if (key === 'kit-tools/verify.mjs') verifyReal = real;
		}
		return verifyReal;
	} catch {
		return null;
	}
}

/**
 * The installed kit's verify script. First the hashed runtime bundle copy, <home>/kit-tools/verify.mjs (SPOF-04); else
 * <kitRoot>/scripts/verify.mjs as the install record in the Claude folder names it, with the SHA-256 the record holds. A file
 * the reviewed repo chooses is never one: not under .agents or .codex, not inside the repo (unless the record names that repo
 * as the kit), and not from a record kept inside the repo.
 *
 * Args:
 *     repoRoot: the checkout under review
 *     home: the Claude folder holding kit-install.json
 *
 * Returns:
 *     the script's real path, or null
 */
export function resolveTrustedVerify({ repoRoot, home = claudeHome() } = {}) {
	const bundled = bundledVerify(installRecord(home), home, repoRoot);
	if (bundled) return bundled;
	try {
		const record = installRecord(home);
		const want = record.kitScripts && record.kitScripts['scripts/verify.mjs'];
		if (typeof record.kitRoot !== 'string' || !path.isAbsolute(record.kitRoot) || !SHA64.test(String(want))) return null;
		const file = path.join(path.resolve(record.kitRoot), 'scripts', 'verify.mjs');
		if (fs.lstatSync(path.dirname(file)).isSymbolicLink() || !fs.lstatSync(file).isFile()) return null;
		const real = fs.realpathSync.native(file);
		if (AGENTS_DIR_RE.test(toPosix(file)) || AGENTS_DIR_RE.test(toPosix(real))) return null;
		if (repoRoot) {
			const repo = realOf(repoRoot);
			if (insideDir(realOf(home), repo)) return null;
			if (insideDir(real, repo) && fold(realOf(record.kitRoot)) !== fold(repo)) return null;
		}
		return fullSha256(fs.readFileSync(real)) === want ? real : null;
	} catch {
		return null;
	}
}

const VERIFY_DETAIL_PREFIX = '[untrusted verify output]: ';
const VERIFY_DETAIL_MAX = 200;

/**
 * Pick one diagnostic line from verify.mjs output: first /^FAIL\b/ line across stdout+stderr, else first non-empty line,
 * stripped to printable ASCII, capped to 200 bytes including the untrusted-output prefix.
 */
export function pickVerifyDetail(stdout, stderr) {
	const lines = `${stdout || ''}\n${stderr || ''}`
		.split(/\r?\n/)
		.map((l) => l.replace(/[^\x20-\x7e]+/g, ' ').trim())
		.filter(Boolean);
	const picked = lines.find((l) => /^FAIL\b/.test(l)) || lines[0] || '';
	if (!picked) return '';
	return `${VERIFY_DETAIL_PREFIX}${picked.slice(0, VERIFY_DETAIL_MAX - VERIFY_DETAIL_PREFIX.length)}`;
}

const booted = new Map();
/**
 * Run the trusted verify script's quick mode in a checkout, once per checkout in this process. With no trusted script
 * nothing is run and the answer is not ok; each miss and failure gets a row in the git folder's kit-guard-open.log.
 *
 * Args:
 *     repoRoot: the checkout
 *     home: the Claude folder holding kit-install.json
 *
 * Returns:
 *     { ok, ran, detail }
 */
export function bootVerifyQuick(repoRoot, { home = claudeHome() } = {}) {
	const key = fold(realOf(repoRoot));
	if (booted.has(key)) return booted.get(key);
	const script = resolveTrustedVerify({ repoRoot, home });
	const done = script ? spawnSync(process.execPath, [script, '--quick'], { cwd: repoRoot, encoding: 'utf8', timeout: 120000, windowsHide: true }) : null;
	const out = {
		ok: Boolean(done) && done.status === 0,
		ran: Boolean(done),
		detail: done && done.status !== 0 ? pickVerifyDetail(done.stdout, done.stderr) : '',
	};
	if (!out.ok) {
		const dir = safeSpawn.gitRead(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
		const cause = out.ran ? 'verify.mjs --quick failed' : 'no trusted verify.mjs: the install record names none that matches, so nothing was run';
		try { if (dir.status === 0) fs.appendFileSync(path.join(dir.stdout.trim(), 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'approve.mjs', cause })}\n`); } catch { /* the answer stands */ }
	}
	booted.set(key, out);
	return out;
}

// An install that ships a verify script (bundled or in kitRoot) runs it before a sweep is cleared; an older install has none to run.
function verifyFaults(root) {
	const record = installRecord(claudeHome());
	const hasBundle = Boolean(record.files && typeof record.files === 'object' && record.files['kit-tools/verify.mjs']);
	const hasScript = Boolean(record.kitScripts && record.kitScripts['scripts/verify.mjs']);
	if (!hasBundle && !hasScript) return [];
	const got = bootVerifyQuick(root);
	if (got.ok) return [];
	const scriptHint = typeof record.kitRoot === 'string' && record.kitRoot
		? toPosix(path.join(record.kitRoot, 'scripts', 'verify.mjs'))
		: toPosix(path.join(claudeHome(), 'kit-tools', 'verify.mjs'));
	const tail = got.detail ? ` (${got.detail})` : '';
	return [got.ran
		? `the kit's quick verify fails here: run node ${scriptHint} --quick from the checkout and fix what it names${tail}`
		: 'the installed verify script does not match its install record, so it was not run: run install user again from a released kit'];
}

// Every row of the git folder's kit-red-runs.jsonl must keep the signed row shape, and every row for a commit on
// this branch (base..head) must verify under a proof key of an active checkout (historical rows from removed worktrees
// sit outside base..head). No file is no red run; a file that cannot be checked is a fault.
function redLogFaults(facts) {
	const file = path.join(path.dirname(LOG), 'kit-red-runs.jsonl');
	const fault = (why) => [`kit-red-runs.jsonl ${why}`];
	let text = '';
	try {
		if (hasLink(file)) return fault('is a link');
		const st = fs.lstatSync(file);
		if (!st.isFile() || st.nlink !== 1) return fault('is not a plain unlinked file');
		text = fs.readFileSync(file, 'utf8');
	} catch (e) { return e.code === 'ENOENT' ? [] : fault(`cannot be read (${e.code || e.message})`); }
	if (!proof || typeof proof.validateRedLogRow !== 'function') return fault('cannot be verified: contracts.mjs is not in the installed kit-tools folder (run install user)');
	let branchCommits = null;
	if (facts && facts.base && facts.head) {
		const rev = git('rev-list', `${facts.base}..${facts.head}`);
		if (rev.status !== 0) return fault(`cannot be verified: git could not list commits in ${facts.base}..${facts.head}`);
		branchCommits = new Set(rev.stdout.split('\n').map((s) => s.trim()).filter(Boolean));
	}
	const listed = git('worktree', 'list', '--porcelain').stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9).trim());
	const keys = [...new Set([...repoRoots(), ...listed])].map((d) => proof.readRedRunKey([d])).filter(Boolean);
	const bad = text.split('\n').map((l, i) => {
		if (!l.trim()) return 0;
		let row = null;
		try { row = JSON.parse(l); } catch { /* a line that is not JSON is not a signed row */ }
		if (!proof.validateRedLogRow(row).ok) return i + 1;
		if (branchCommits !== null && !branchCommits.has(row.commit)) return 0;
		return keys.some((k) => proof.verifyProofRow(row, k)) ? 0 : i + 1;
	}).filter(Boolean);
	return bad.length ? fault(`line ${bad.slice(0, 5).join(', ')} is not a red run signed with this repo's proof key${keys.length ? '' : ' (no proof key can be read)'}`) : [];
}

function decide() {
	const contractSafe = checkApprovalFileSafety(path.join(realOf(path.dirname(contractFile)), path.basename(contractFile)), { allowMissing: false });
	if (!contractSafe.ok) {
		logOpen(`contract file unsafe: ${contractSafe.error}`);
		console.log(`ASK THE OWNER - contract file failed safety check: ${contractSafe.error}. Nothing logged.`);
		return 1;
	}
	const logSafe = checkApprovalFileSafety(LOG, { allowMissing: true });
	if (!logSafe.ok) {
		logOpen(`approval log unsafe: ${logSafe.error}`);
		console.log(`ASK THE OWNER - approval log failed safety check: ${logSafe.error}. Nothing logged.`);
		return 1;
	}
	const raw = fs.readFileSync(contractFile, 'utf8');
	const c = JSON.parse(raw);
	const s = state();
	const facts = diffFacts();
	const { why, fix, need, extras, cap, first, refused, budgets = [], total = 0 } = check(c, facts, s.log);
	// Intake #99 T2: owner-only config rollback check (rollbackLatchPath: null, committed base only).
	const sweepCfg = readOwnerSweepRollbackConfig(toplevel(), facts ? [facts.base] : []);
	if (!sweepCfg.ok) {
		logOpen(`sweep rollback config fault: ${sweepCfg.error}`);
		why.push(sweepCfg.error);
	}
	// K357 S6: a folder git finds but gives no work tree for (a worktree's own folder) cannot show its rule files or its
	// session, so it is a fix, logged, never an approval read from another checkout.
	if (!toplevel()) fix.unshift(`the contract's folder (${rel(path.dirname(contractFile))}) is a worktree git cannot read: git gives no work tree there, so its untracked rule files and session cannot be read; run approve.mjs on the contract from the branch's own checkout`);
	// The build 11 sweep: a contract's text goes into its briefs, so one that carries the confirmation phrase would
	// hand a reviewer what it must find by reading. Read as the canary reads it: letters and digits, any case.
	const words = (t) => ` ${String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
	const block = rulesBlock(facts);
	if (block && block.phrase && words(block.phrase).trim()) (c.roles || []).forEach((r, i) => { if (words(JSON.stringify(r)).includes(words(block.phrase))) fix.push(`role ${i + 1}'s text carries the confirmation phrase: take it out, the reviewer finds it by reading`); });
	// K315: a rules block that still holds a template slot writes no brief; the slot is named, and the sweep stops as a fix.
	if (block && block.slots && block.slots.length) fix.push(`the rules block in ${block.file} still holds ${block.slots.join(' and ')}: fill it in, then run approve.mjs again`);
	// E40: a deliberator that reads the reviewers' findings comes from a family none of them run on, or the run says it is
	// a single-family run (degradedDeliberation: true), so the owner knows the cross-check is missing.
	// The flag is no self-service: the repo's own active models must name fewer than three families (the rule plan-check
	// --lock-rows applies), and a deliberator in no known family is a fault with or without it.
	if (c.deliberator) {
		const family = modelFamilyOf(c.deliberator.model);
		// F3.1: a reviewer whose model is in no known family could share the deliberator's, so the family check fails closed
		// on it rather than dropping it; and the deliberator itself sits at the top rank, at the effort it names.
		const reviewers = (Array.isArray(c.roles) ? c.roles : []).map((r, i) => ({ i, model: roleModel(r), family: modelFamilyOf(roleModel(r)) }));
		for (const r of reviewers.filter((x) => !x.family)) fix.push(`E40: role ${r.i + 1}'s reviewer model "${r.model}" is in no family the catalog knows, so the deliberator cannot be shown to be of another family`);
		const used = new Set(reviewers.map((r) => r.family).filter(Boolean));
		if (!family) fix.push(`E40: the deliberator's model "${c.deliberator.model}" is in no family the catalog knows`);
		else if (catalogRank(c.deliberator.model, c.deliberator.effort) < TOP_RANK) fix.push(`E40: the deliberator's model "${c.deliberator.model}"${c.deliberator.effort ? ` at effort ${c.deliberator.effort}` : ''} is rank ${catalogRank(c.deliberator.model, c.deliberator.effort)}, under the top rank ${TOP_RANK}`);
		if (c.degradedDeliberation === true) {
			const refs = ['HEAD', facts && facts.base].filter(Boolean);
			const plain = degradedFaults(toplevel(), refs);
			const outage = plain.length ? loadDecideOutage(toplevel()) : undefined;
			// R2-F6: the outage path also holds the deliberator and the reviewers to the live pool.
			fix.push(...(outage ? [...degradedFaults(toplevel(), refs, outage), ...degradedSeatFaults(c, outage)] : plain));
		}
		else if (family && used.has(family)) fix.push(`E40: the deliberator (${c.deliberator.model}) is of the ${family} family, which a reviewer also runs on: name a model of another family, or set "degradedDeliberation": true on a single-family run`);
	}
	fix.push(...outsideFaults(Array.isArray(c.roles) ? c.roles : []));
	// The pre-sweep gate: nothing parked is left open, and the project adapter holds no placeholder in a Value cell.
	if (toplevel()) fix.push(...preSweepGateFaults(toplevel()), ...verifyFaults(toplevel()));
	// A red run nobody signed is the owner's to read: no rewrite of the contract fixes it.
	why.push(...redLogFaults(facts));
	const head = git('rev-parse', 'HEAD').stdout.trim() || null;
	// A stop is cured by adding what it named, not by asking for less: a lighter contract at the HEAD of a stop is the
	// owner's, whatever its file is called, however often it is rerun and whatever outcome came between. A new commit
	// starts clean: the guard stops slips, not a determined workaround.
	const stops = s.log.filter((e) => e.kind === 'decision' && e.head === head && (e.decision === 'fix' || e.decision === 'owner'));
	const mods = Array.isArray(c.modifiers) ? c.modifiers : [];
	const dropped = [...new Set(stops.flatMap((e) => (Array.isArray(e.modifiers) ? e.modifiers : [])))].filter((m) => Object.hasOwn(MODIFIER_NEEDS, m) && !mods.includes(m));
	const rank = (t) => TIER_RANK[String(t || '').toLowerCase()] ?? -1;
	const heaviest = stops.reduce((t, e) => (rank(e.tier) > rank(t) ? e.tier : t), c.tier);
	if (rank(heaviest) > rank(c.tier) || dropped.length) why.push(`the contract went lighter after a stop at this HEAD (${dropped.length ? `dropped ${dropped.join(', ')}` : `tier ${heaviest} to ${c.tier}`}): a lighter sweep is the owner's call`);
	const carries = openCarries(s.log);
	const carryLine = carries > 0 ? [`Open carry-overs: ${carries} carried finding(s) open from an earlier sweep, in ${CARRY_HOME}; the outcome of the sweep that fixes them closes them with --closed-carries <n>.`] : [];
	if (refused) {
		write({ kind: 'decision', contract: contractFile, hash: sha(raw), tier: c.tier, agents: (c.roles || []).length, budget: 0, decision: 'refused', reasons: [refused], resweepOf: first, head });
		console.log(`REFUSED - one sweep per branch (rule:finding-pipeline): ${refused}. No reviewer runs on this contract.`);
		return 1;
	}
	const { open, reported, stuck } = openSweep(s.log);
	if (stuck) why.push(`the last approved sweep was cut short (${rel(open.contract)}): ${starts(s.log, open.contract).started} of ${open.agents} reviewers started by the guard's count, and its spend is unmeasured; the owner's yes here closes it so`);
	if (s.paused) why.unshift(`auto-approval is paused: ${s.paused}`);
	// Ahead of any pause: a yes here would open a second set of slots over a round whose spend was never read.
	if (open && !reported && !stuck) fix.unshift(`log the outcome of the last approved sweep first (${rel(open.contract)}): --agents, or --none-ran if no reviewer started under it`);
	const split = splitRoles(c.roles || [], facts);
	// A slice's brief names its files in a git line; a file it cannot name would be in no reviewer's slice.
	if (split.unnameable.length) fix.push(`changed file ${split.unnameable.slice(0, 3).map((f) => JSON.stringify(f)).join(', ')} cannot be named safely in a reviewer's brief (its name holds a Unicode quote or symbol, a control character, a leading colon, or a single quote beside another shell character): rename it, then run approve.mjs again`);
	const runRoles = split.roles;
	const runBudgets = split.roleOf ? split.roleOf.map((i) => budgets[i]) : budgets;
	const runTotal = runBudgets.reduce((t, b) => t + (Number(b) || 0), 0);
	if (split.roleOf && cap && runRoles.length > cap.maxAgents) why.push(`${runRoles.length} reviewers once the diff is split, over the project's ${c.tier} cap of ${cap.maxAgents}`);
	if (split.roleOf && cap && runTotal > cap.maxTotalBudget) why.push(`total budget ${runTotal} once the diff is split, over the project's ${c.tier} cap of ${cap.maxTotalBudget}`);
	const run = { ...c, roles: runRoles };
	const { ceilings, from: ceilingFrom, unit: ceilingUnit = 'tokens', expected } = ceilingsFor(s.log, runBudgets, runRoles);
	// K182: the reviewer count and the dollars, said before the owner's yes and in the start notice.
	const spendLine = ceilingUnit === 'dollars' ? `${runRoles.length} reviewers; about $${expected.toFixed(2)} at the median past pace, at most $${ceilings.reduce((t, x) => t + x, 0).toFixed(2)} (their dollar ceilings)` : null;
	const entry = { kind: 'decision', contract: contractFile, branch: currentBranch(), hash: sha(raw), tier: c.tier, agents: runRoles.length, budget: runTotal, modifiers: Array.isArray(c.modifiers) ? c.modifiers : [], calls: runRoles.map((r) => r.calls), budgets: runBudgets, ceilings, ceilingFrom, ceilingUnit, ...(split.roleOf ? { roleOf: split.roleOf } : {}), sliceHash: sliceHash(split.roles), patches: facts ? branchPatches(facts.base) : [], models: runRoles.map(roleModel), decision: fix.length ? 'fix' : why.length ? 'owner' : 'approved', reasons: [...fix, ...why], base: facts && facts.mergeBase, lines: facts && facts.lines, roles: runRoles.map((r) => r.role || r.kind), head };
	// The memory cards are read before the approval is logged: a tampered shelf refuses the sweep with no APPROVED row behind it.
	let mem = null;
	if (entry.decision === 'approved') {
		try {
			mem = deliverSweepMemory({
				root: toplevel(),
				commonDir: LOG ? path.dirname(LOG) : null,
				baseSha: facts && facts.mergeBase,
				files: facts && Array.isArray(facts.all) ? facts.all : [],
			});
		} catch (e) {
			if (e && e.exitCode === 2 && e.hookFault) {
				logOpen(`memory security fault: ${e.message}`);
				console.log(`REFUSED - memory security fault: ${e.message}`);
				return 2;
			}
			throw e;
		}
	}
	write(entry);
	if (fix.length) {
		console.log('FIX THE CONTRACT - Claude\'s to fix and rerun; nothing here goes to the owner (rule:swarm-contract):');
		for (const w of fix) console.log(`    ${w}`);
		for (const o of fixOptions(fix)) console.log(`    How: ${o}`);
		for (const w of why) console.log(`    Then the owner decides: ${w}`);
		return FIX_EXIT;
	}
	if (why.length) {
		if (hookState(facts && facts.base) === 'none') console.log(HOOK_NONE);
		console.log('ASK THE OWNER - this Swarm Contract is outside the approved rules (rule:swarm-contract):');
		for (const w of why) console.log(`    ${w}`);
		if (spendLine) console.log(`    Spend: ${spendLine}`);
		console.log(`    The owner answers in the pop-up: ${popUpHow(`sweep yes ${askCode(state().log, state().log.length - 1)}`)}; after their Yes, log it with --owner-yes.`);
		const now = state();
		if (now.paused) for (const l of resumeHelp(now)) console.log(l);
		const f = triage(`${c.tier} sweep sent to the owner`, why, [
			`${entry.agents} roles, budget ${entry.budget.toLocaleString('en-US')}${extras === undefined ? ', no floor counted (this tier always goes to the owner)' : `, ${extras} beyond the floor (cap ${cap.maxExtras})`}`,
			...runRoles.map((r, i) => `role ${i + 1}: ${r.role || r.kind}${r.part ? ` (part ${r.part} of the diff)` : ''} (${r.kind}, ${roleModel(r)})${runBudgets[i] === undefined ? '' : `, ${r.calls} calls, budget ${runBudgets[i]}`}${r.callsReason ? ` (${r.callsReason})` : ''}`),
			...(spendLine ? [`spend: ${spendLine}`] : []),
			...(now.paused ? [`paused since ${String(now.pausedAt || '').slice(0, 10)}: ${now.paused}`] : []),
		]);
		console.log(`    Triage report for the owner: ${f}`);
		for (const l of carryLine) console.log(l);
		return 1;
	}
	console.log(`APPROVED - ${c.tier} sweep, ${entry.agents} agents, budget ${entry.budget}, inside the rules. Logged to ${LOG}.`);
	console.log(notice(run, need, extras, cap, first, runBudgets, runTotal, facts, entry.hash, ceilings, ceilingFrom, ceilingUnit, spendLine));
	console.log(`Briefs, one per role; pass each as that reviewer's prompt, as written: ${writeBriefs(run, entry.hash, ceilings, facts, ceilingUnit).join(', ')}`);
	for (const l of carryLine) console.log(l);
	if (mem && mem.bytes > 0) console.log(`Memory cards:\n${mem.text}`);
	return 0;
}

// The owner's start notice, written from the checked contract so it carries no hand count. Post it as is.
function notice(c, need, extras, cap, first, budgets, total, facts, hash, ceilings, ceilingFrom, unit = 'tokens', spendLine = null) {
	const roles = c.roles || [];
	const n = (x) => x.toLocaleString('en-US');
	const kinds = {};
	for (const r of roles) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
	return [
		'Start notice for the owner (checked by approve.mjs; post it as is):',
		`    ${c.tier} sweep, ${roles.length} roles: ${Object.entries(kinds).map(([k, v]) => `${k} x${v}`).join(', ')}`,
		`    Modifiers: ${(Array.isArray(c.modifiers) && c.modifiers.join(', ')) || 'none'}; diff against ${facts.baseName}`,
		...(hookState(facts.base) === 'none' ? [HOOK_NONE] : []),
		...roles.map((r, i) => `    ${i + 1}. ${r.role || r.kind} (${r.kind}, ${roleModel(r)}), ${r.calls} calls, budget ${n(budgets[i])}${r.callsReason ? ` (over standard: ${r.callsReason})` : ''}; brief: "Call cap: ${r.calls}. ${ceilingLine(unit, ceilings[i])}."`),
		`    Budget: ${n(total)} processed tokens, computed from each role's call cap (standard ${STANDARD_CALLS} calls, up to ${SPECIAL}x with a reason); expected, not a trip once the log has a baseline`,
		`    ${unit === 'dollars' ? 'Dollar' : 'Token'} ceiling per role: ${ceilingFrom}; the call-cap hook stops a reviewer there`,
		...(spendLine ? [`    Spend: ${spendLine}`] : []),
		`    Floor met: ${Object.entries(need).map(([k, v]) => `${k} ${kinds[k] || 0} of ${v} needed`).join(', ') || 'none for this tier'}`,
		`    Extras: ${extras} of ${cap.maxExtras} allowed beyond the floor`,
		`    ${sweepLine(hash)}`,
		'    Findings come when the sweep finishes.',
	].join('\n');
}

// T6 (build 11): each role's brief is written from the cleared contract, so the lines the guards and the hand-back
// check read cannot drift (the 1.36.1 briefs told reviewers no hook could run, and sent them to a 25 KB file for a
// 2 KB rules block). The lead passes each file as the reviewer's prompt, as written.
const FINDING_CAP = 8;
// Every line break a field could carry, written as escapes so this file stays ASCII.
const LINE_BREAKS = new RegExp('[\r\n\u2028\u2029]+', 'g');
// The rules block every brief points at, by file and line range, so the reviewer reads the block and not the module
// around it: the file the rule index names for rule:swarm-contract, else the module where the kit puts it.
// K218: a file git tracks is read as the merge base has it (the K128 pattern), so a branch cannot edit the rules its
// own reviewers work under; with a sweep hash the base copy is written to the sweep's scratch folder and the brief
// points there. A file git does not track (a project's untracked notes) is not part of the change under review, so it is
// read from the contract's own checkout (the build 11 sweep; K357: its linked worktree, not the main checkout). A file
// the branch adds has no base copy and gives no block. A file the index names outside the repo is not read.
function rulesBlock(facts, hash) {
	const commonDir = path.resolve((common.status === 0 ? common.stdout.trim() : '') || '.git');
	const top = toplevel();
	if (!top) return null;
	const mainTop = path.dirname(commonDir);
	const mb = facts && facts.base ? baseGit('merge-base', facts.base, 'HEAD').stdout.trim() : '';
	const tracked = (f) => baseGit('ls-files', '--error-unmatch', '--', `:(top)${f}`).status === 0 || Boolean(mb && baseGit('cat-file', '-e', `${mb}:${f}`).status === 0);
	// The build 23a commit security review: where the base holds any of the rule files, only base copies count, so an
	// untracked index or rules file in the checkout cannot name the block either.
	const atBase = (f) => Boolean(mb) && baseGit('cat-file', '-e', `${mb}:${f}`).status === 0;
	const baseRules = ['standards/INDEX.md', 'standards/agent-teams.md', 'rules/agent-teams.md'].some(atBase);
	const readRule = (f) => {
		if (baseRules && !atBase(f)) return null;
		if (tracked(f)) {
			if (!mb) return null;
			const r = baseGit('show', `${mb}:${f}`);
			return r.status === 0 ? { text: r.stdout, base: true } : null;
		}
		// K357 C1: a worktree with no copy of its own untracked file reads the main checkout's, as the build 11 sweep did.
		for (const root of [top, mainTop]) { try { return { text: fs.readFileSync(path.join(root, f), 'utf8'), base: false, root }; } catch { /* next root */ } }
		return null;
	};
	let file = null;
	const index = readRule('standards/INDEX.md');
	// An older index holds both rows, and a custom adapter file is named on its own row, so that row wins.
	const row = index && (index.text.match(/^\|\s*agent-team-adapter\s*\|[^|\n]*\|\s*`([^`]+)`/m) || index.text.match(/^\|\s*swarm-contract\s*\|[^|\n]*\|\s*`([^`]+)`/m));
	if (row) file = row[1];
	const inside = (f) => { const r = path.relative(top, path.resolve(top, f)); return r && !r.startsWith('..') && !path.isAbsolute(r); };
	for (const f of [file, 'standards/agent-teams.md', 'rules/agent-teams.md'].filter((f) => f && inside(f))) {
		const got = readRule(f);
		if (!got) continue;
		let where = toPosix(path.join(got.root || top, f));
		// The base copy sits in the git folder, which no tool writes, so it cannot be rewritten before a reviewer reads it.
		if (got.base && hash) {
			const dir = path.join(commonDir, `kit-sweep-${hash.slice(0, 8)}`);
			fs.mkdirSync(dir, { recursive: true });
			const copy = path.join(dir, `rules-base-${path.basename(f)}`);
			fs.writeFileSync(copy, got.text);
			where = toPosix(copy);
		}
		const lines = got.text.split(/\r?\n/);
		const start = lines.findIndex((l) => /\*\*Rules every brief carries\*\*/.test(l));
		// The line the canary reads the phrase from, as it reads it.
		const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && /^\s*Confirmation phrase: .* with: \S/.test(l));
		if (end > start) return { file: where, offset: start + 1, limit: end - start + 1, phrase: lines[end].replace(/^\s*Confirmation phrase: .* with: /, '').trim(), slots: slotsIn(lines.slice(start, end + 1).join('\n')) };
		return { file: where };
	}
	return null;
}
// K218: the canary checks a reviewer's first line against the file its brief names, so the file is recorded in the git
// folder with the commit it was written for; the canary reads it only while HEAD is that commit.
function recordRules(block) {
	if (common.status !== 0) return;
	const f = path.join(common.stdout.trim(), 'kit-sweep-rules.json');
	try {
		if (block && block.phrase) fs.writeFileSync(f, JSON.stringify({ head: git('rev-parse', 'HEAD').stdout.trim(), file: block.file, phrase: block.phrase }) + '\n');
		else fs.rmSync(f, { force: true });
	} catch { /* the canary then reads the main checkout, as before */ }
}
function writeBriefs(c, hash, ceilings, facts, unit = 'tokens') {
	const top = git('rev-parse', '--show-toplevel').stdout.trim();
	const block = rulesBlock(facts, hash);
	recordRules(block);
	const head = git('rev-parse', '--short', 'HEAD').stdout.trim();
	const base = git('rev-parse', '--short', facts.base).stdout.trim() || facts.baseName;
	const hooked = hookState(facts.base) !== 'none';
	const stem = contractFile.replace(/\.json$/i, '');
	const out = [];
	(c.roles || []).forEach((r, i) => {
		const n = i + 1;
		const scratch = toPosix(path.join(os.tmpdir(), `kit-sweep-${hash.slice(0, 8)}`, `role-${n}`));
		// Contract text goes in on one line, so a field cannot add a line of its own (a phrase, a second Role or Call cap
		// line; the build 11 sweep). A context entry is a path, quoted for the shell; a line range or rule after it
		// (file.md:10-20) is not part of the path git reads.
		const one = (s) => String(s ?? '').replace(LINE_BREAKS, ' ').trim();
		// A split role's slice files are exact paths; they and the context entries are quoted by shellName, and an entry
		// no quoting carries (a contract's, never a slice's: approve refuses those) is left out.
		const exact = new Set(Array.isArray(r.sliceFiles) ? r.sliceFiles : []);
		const files = (Array.isArray(r.context) ? r.context : []).map((f) => (exact.has(f) ? f : one(f).replace(/:[\w.-]*$/, ''))).filter(Boolean).map(shellName).filter(Boolean).join(' ');
		r = { ...r, role: one(r.role), kind: one(r.kind), question: one(r.question), finding: one(r.finding) };
		const text = [
			block && block.limit
				? `Project rules: read ${block.file} with the Read tool at offset ${block.offset} and limit ${block.limit} (the "Rules every brief carries" block, to its last line), and work under them; you are read-only.`
				: `Project rules: read the "Rules every brief carries" block in ${block ? block.file : 'standards/agent-teams.md'} with the Read tool, to its last line, and work under them; you are read-only.`,
			'',
			`Sweep: ${hash} role ${n}`,
			`Call cap: ${r.calls}. A call is one message from you, however many tools it runs, so run independent reads together in one message. ${hooked ? 'A hook counts your calls and refuses tools at the end of the cap; when it does, hand in your report at once, with what you did not get to as \'not checked\'.' : 'No hook counts them here, so count your own calls.'} The cap's last two calls are for the report.`,
			ceilingLine(unit, ceilings[i]),
			'',
			`Role: ${r.role || r.kind} (${r.kind})${r.part ? `, part ${r.part} of the diff: read the files named below; other reviewers of this role have the rest` : ''}`,
			`Question: ${r.question || ''}`,
			`Repository: ${toPosix(top)}, at ${head} (base ${facts.baseName}). Read the change with: git -C "${toPosix(top)}" diff ${base}...${head}${files ? ` -- ${files}` : ''}`,
			'Read more by line range as you need; never a whole file over 40 KB.',
			`Scratch: ${scratch} is yours alone for any probe that writes; write nowhere else, never in the repository or another role's folder.`,
			'',
			`Finding format: ${r.finding || 'a RECORD: line, then one JSON line per finding with the keys id, severity (critical, high, medium or low), status (confirmed or plausible), where (file:line), claim, proof (the input that breaks it, or the rule it breaks and the evidence) and fix'}. At most ${Number.isInteger(r.findingCap) ? r.findingCap : FINDING_CAP} findings, ranked by severity.`,
			'Report: hand it back with SubagentHandback. After the opening your rules require, the report is:',
			`ROLE: ${r.role || r.kind}`,
			'Not checked: <what you did not get to, or "nothing">',
			'Then a RECORD: line, its role line, one JSON line per finding and a notChecked line, as in this example (replace every <...>):',
			'RECORD:',
			`{"role":${JSON.stringify(r.role || r.kind)},"commit":"${head}"}`,
			'{"id":"<F1>","severity":"<high>","status":"<confirmed or plausible>","where":"<file:line>","claim":"<one line>","proof":"<the evidence>","fix":"<the fix>"}',
			'{"notChecked":"<what you did not get to, or nothing>"}',
			'Change no file in the repository.',
			'',
		].join('\n');
		const f = `${stem}-brief-${n}.md`;
		fs.writeFileSync(f, text);
		out.push(rel(f));
	});
	return out;
}

// T6 (build 11): the findings in a reviewer's report, read from its last hand-back in the shape its brief gives (the
// canary checks it): [{ severity, verdict, claim, where, evidence }], or null when no report in that shape is there.
// The build 11 sweep: only the hand-back that was delivered counts (a refused one never reached the lead), a run the
// canary voided counts none, and rows stop where the out-of-role notes begin.
const VERDICTS = ['confirmed', 'plausible'];
function reportRows(parsed, want = {}) {
	const refused = new Set();
	let voided = false;
	for (const e of parsed) {
		const content = e && e.message && e.message.role === 'user' && Array.isArray(e.message.content) ? e.message.content : [];
		for (const b of content) {
			if (!b || b.type !== 'tool_result' || b.is_error !== true) continue;
			refused.add(b.tool_use_id);
			if (/this run is void/i.test(typeof b.content === 'string' ? b.content : JSON.stringify(b.content))) voided = true;
		}
	}
	if (voided) return { void: true };
	let message = null;
	for (const e of parsed) {
		const content = e && e.message && e.message.role === 'assistant' && Array.isArray(e.message.content) ? e.message.content : [];
		const h = content.find((b) => b && b.type === 'tool_use' && b.name === 'SubagentHandback' && b.input && typeof b.input.message === 'string' && !refused.has(b.id));
		if (h) message = h.input.message;
	}
	if (message === null) return null;
	const lines = message.split(/\r?\n/);
	// A RECORD: block is read by the record check: a record that fails it, or a finding that is neither confirmed nor
	// plausible, is unreadable, the same as a report in no shape.
	if (lines.some((l) => l.trim() === 'RECORD:')) {
		if (!checkRecord) return null;
		// A finding in another shape above the record is a second report: refused, not tallied beside the record.
		const last = lines.findLastIndex((l) => l.trim() === 'RECORD:');
		if (findingAbove(lines.slice(0, last).join('\n'))) return null;
		const rec = checkRecord(message);
		// A record line that is not JSON at all hides what the reviewer found: refused, never tallied as no findings.
		if (!rec.ok && rec.errors.some((e) => /: not valid JSON$/.test(e))) return { unparsable: true };
		// Another role's or commit's record is not this round's.
		if (!rec.ok || (want.role !== undefined && !namedBy(rec.roleLine, want))) return null;
		const rows = [];
		for (const f of rec.findings) {
			if (!/^(confirmed|plausible)$/i.test(f.status)) return null;
			rows.push({ ...f, severity: f.severity, verdict: f.status.toUpperCase(), claim: f.claim, where: f.where, evidence: f.proof });
		}
		return rows;
	}
	if (!lines.some((l) => /^\s*ROLE:\s*\S/.test(l))) return null;
	const rows = [];
	for (const l of lines) {
		if (/^\W*out[- ]of[- ]role/i.test(l)) break;
		if (!/^\s*(critical|high|medium|low)\s*\|/i.test(l)) continue;
		const f = l.split('|').map((x) => x.trim());
		if (f.length < 5) return null;
		// The verdict set is closed: a word outside it is refused by name, not read as a report out of shape.
		if (!VERDICTS.includes(f[1].toLowerCase())) return { badVerdict: f[1] };
		rows.push({ severity: f[0].toLowerCase(), verdict: f[1].toUpperCase(), claim: f[2], where: f[3], evidence: f.slice(4).join(' | ') });
	}
	return rows;
}
// Each role's finding cap, as its brief gave it.
function roleCaps() {
	try { return (JSON.parse(fs.readFileSync(contractFile, 'utf8')).roles || []).map((r) => (Number.isInteger(r.findingCap) ? r.findingCap : FINDING_CAP)); } catch { return []; }
}
// The ledger beside the contract, one row per finding, so a count the outcome logs can be read back to its reports.
function writeLedger(rows) {
	const f = `${contractFile.replace(/\.json$/i, '')}-ledger.md`;
	const cell = (s) => String(s).replace(/\|/g, '/').replace(/\s+/g, ' ');
	fs.writeFileSync(f, [`# Findings ledger: ${path.basename(contractFile)}`, '', 'Written by approve.mjs --outcome from the reviewers\' hand-backs.', '', '| Role | Severity | Verdict | Claim | Where |', '|---|---|---|---|---|',
		...rows.map((x) => `| ${x.role} | ${x.severity} | ${x.verdict} | ${cell(x.claim)} | ${cell(x.where)} |`), ''].join('\n'));
	return rel(f);
}

// The last approved sweep is reported once any outcome for its contract follows it, even one logged after a later
// ask on the same contract. It is stuck once the lead says it was cut short: only the owner gets past that.
// A round's clearings and the reviewers the guard started under them; a reviewer run with no guard counts none.
function starts(log, contract) {
	const lines = rawLines();
	const lastOut = log.map((e, i) => (e.kind === 'outcome' && e.contract === contract ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
	const clearings = log.map((e, i) => (i > lastOut && e.contract === contract && ((e.kind === 'decision' && e.decision === 'approved') || e.kind === 'owner-yes') ? i : -1)).filter((i) => i >= 0);
	return { clearings, started: clearings.reduce((t, i) => { try { return t + fs.readdirSync(path.join(path.dirname(LOG), 'kit-sweep-starts', sha(lines[i]))).filter((f) => !f.endsWith('.retry')).length; } catch { return t; } }, 0) };
}

// The starts of this round that ran. A slot counts as never ran only on proof that its start was refused: a session
// transcript holds a refused result (is_error) for its tool id, and no agent's meta file names that id. Anything
// else counts as ran: no id to look up, no transcript found (another Claude folder, transcripts cleaned up), or a
// meta file (the 1.31.0 sweep: reading only for a meta file failed open when the folder was moved or emptied).
function ranStarts(log, contract) {
	const lines = rawLines();
	const slots = [];
	for (const i of starts(log, contract).clearings) {
		const dir = path.join(path.dirname(LOG), 'kit-sweep-starts', sha(lines[i]));
		let names = [];
		try { names = fs.readdirSync(dir); } catch { continue; }
		for (const name of names) {
			let id = '';
			try { id = fs.readFileSync(path.join(dir, name), 'utf8'); } catch { /* unreadable: counts as ran */ }
			slots.push(id);
		}
	}
	const wanted = new Set(slots.filter(Boolean));
	const metaIds = new Set();
	const refusedIds = new Set();
	if (wanted.size) for (const project of folders(transcriptRoot())) {
		let files = [];
		try { files = fs.readdirSync(project).filter((n) => n.endsWith('.jsonl')).map((n) => path.join(project, n)); } catch { /* none */ }
		for (const f of files) {
			let text = '';
			try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
			if (![...wanted].some((id) => text.includes(id))) continue;
			for (const line of text.split('\n')) {
				if (![...wanted].some((id) => line.includes(id))) continue;
				let e;
				try { e = JSON.parse(line); } catch { continue; }
				const c = e && e.type === 'user' && e.message && Array.isArray(e.message.content) ? e.message.content : [];
				for (const b of c) if (b && b.type === 'tool_result' && b.is_error === true && wanted.has(String(b.tool_use_id))) refusedIds.add(String(b.tool_use_id));
			}
		}
		for (const session of folders(project)) {
			let names = [];
			try { names = fs.readdirSync(path.join(session, 'subagents')).filter((n) => n.endsWith('.meta.json')); } catch { continue; }
			for (const n of names) { try { const id = JSON.parse(fs.readFileSync(path.join(session, 'subagents', n), 'utf8')).toolUseId; if (id) metaIds.add(String(id)); } catch { /* unreadable: not a start this can match */ } }
		}
	}
	return slots.filter((id) => !id || !refusedIds.has(id) || metaIds.has(id)).length;
}

// An owner's yes clears a sweep as an approval does, so its outcome is owed too; it stands for the decision it answered.
const clears = (e) => (e.kind === 'decision' && e.decision === 'approved') || e.kind === 'owner-yes';
const answered = (log, i) => (log[i].kind === 'owner-yes' ? log.slice(0, i).filter((e) => e.kind === 'decision' && e.contract === log[i].contract && e.hash === log[i].hash).pop() || log[i] : log[i]);
function openSweep(log) {
	const openAt = log.map((e, i) => (clears(e) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
	const open = openAt >= 0 ? answered(log, openAt) : null;
	const reported = open && log.some((e, i) => i > openAt && e.kind === 'outcome' && e.contract === open.contract);
	return { open, reported, stuck: Boolean(open && !reported && log.some((e, i) => i > openAt && e.kind === 'unread' && e.contract === open.contract)) };
}

// The owner's yes and resume (T2, the owner 2026-11-10: "Pop-up record"). An ask or a pause prints an act with its
// short code ("sweep yes <code>", "sweep resume <code>"), so one answer is for that ask alone; the lead asks the owner
// in Claude Code's choice pop-up, quoting the act in a code span, with a Yes and a No. The owner's tap, in this
// session's own transcript (in this repo's folder of them), is the proof: no code is typed and no message id copied,
// so the typed codes of 1.23 are retired. A subagent's transcript is never read. Limits: the transcript is a file of
// the same user, so a program set on forging can write it, as it can the log (its links are not keyed).
// The code covers the contract's hash and the ask's own question id: how many times that contract's sweep has been opened
// or closed (a yes or an outcome) before the ask. It holds while the ask is open and changes once the sweep closes, so a
// yes to an earlier ask clears no later one. It also covers the repo (its git common dir), so one contract asked in two repos has two codes.
const askCode = (log, at) => {
	const d = log[at] || {};
	const repo = path.dirname(LOG);
	const n = log.slice(0, at).filter((e) => e.contract === d.contract && (e.kind === 'owner-yes' || e.kind === 'outcome')).length;
	return sha(`${d.hash}:${n}:${repo}`).slice(0, 6);
};
// The same line resumeHolds reads: the last pause after the last resume that held, else the broken line.
const pauseCode = (s) => { const lines = rawLines(); const pause = pauseBetween(s.log, s.lastResume, s.log.length); const at = pause >= 0 ? pause : s.broken ?? -1; return at >= 0 ? sha(lines[at]).slice(0, 6) : ''; };
const popUpHow = (act) => `ask with the AskUserQuestion pop-up, the question quoting \`${act}\`, one option labelled "Yes" and one starting "No"`;
// One tap answers one ask or one pause.
// A tap is "<session>:<pop-up tool id>"; the id alone spends it, so the same pop-up read through another session record
// is the same tap, and taps logged before this keep matching by their id.
const tapId = (tap) => String(tap).slice(String(tap).indexOf(':') + 1);
// A resume's tap is kept in the guard log too, so a sweep log put back to an earlier copy cannot spend that Yes again.
const tapUsed = (log, tap) => [...log, ...guardRows().filter(isResumeRow)].some((e) => e.tap && tapId(e.tap) === tapId(tap));
// Why a Yes is missing: a Yes whose question names the act without backticks counts for nothing, and the refusal says
// so, or the lead reads it as no answer and asks the owner the same wrong way again (build 11's resume).
const unquotedNote = (act, since) => {
	// New 2 (build 12): with no session to read, say which part is missing, not that the owner did not answer.
	const gap = sessionGapAny();
	if (gap) return ` No pop-up was read: ${gap}.`;
	const u = unquotedYesAny(act, { since });
	return u ? ` The owner's Yes at ${new Date(u.at).toISOString()} answered a question that names ${act} without backticks around it, so it counts for nothing: ask again with the act in backticks.` : '';
};
// K357 S1, C2: a session's pop-ups are kept under the folder it ran in: the contract's own checkout, or the main checkout's
// key (pushGrant reads both too). Each lookup reads every key and takes the newest.
const repoRoots = () => {
	const top = toplevel();
	if (!top) return [path.dirname(path.dirname(LOG))];
	const cd = common.status === 0 ? common.stdout.trim() : '';
	return [...new Set([top, cd ? path.dirname(path.resolve(cd)) : top])];
};
const newest = (found) => found.filter(Boolean).sort((a, b) => b.at - a.at)[0] || null;
// K377 S1: with no session id in the shell, the sessions read are the records kept in this repo's own folders (the
// folder, and each folder above it, as owner-yes.cjs reads): never another repo's, and a folder that only starts with
// this one's name is not this one's.
const SESSION_ID = /^[0-9a-f-]{36}$/i;
// wide: the folder scope owner-yes.cjs keys on (the folder and each one above it), read only to see an answer that revokes.
// The folder keys of a repo root, lowercase: its own, and with wide each folder above it. The filesystem root's key is never
// the repo's own, so it is left out unless wide (where it can only revoke).
const folderKeys = (repo, wide = false) => {
	const key = (p) => path.resolve(p).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
	let real = repo;
	try { real = fs.realpathSync.native(repo); } catch { /* as given */ }
	const keys = [key(real)];
	if (wide) for (let d = path.resolve(real); path.dirname(d) !== d;) { d = path.dirname(d); keys.push(key(d)); }
	return keys.filter((k) => wide || k !== key(path.parse(path.resolve(real)).root));
};
const recordIds = (repo, wide = false) => {
	const root = path.join(ownerHome(), 'projects');
	const keys = folderKeys(repo, wide);
	let dirs = [];
	// A folder that is not there holds no record; any other read failure is a fault the caller refuses on (fail-closed).
	try { dirs = fs.readdirSync(root).filter((d) => keys.includes(d.toLowerCase())); } catch (e) { if (e.code !== 'ENOENT') scopeFaults.push(`the session records folder cannot be read (${e.code || 'error'})`); return []; }
	const ids = new Set();
	for (const d of dirs) { try { for (const f of fs.readdirSync(path.join(root, d))) if (f.endsWith('.jsonl') && SESSION_ID.test(f.slice(0, -6))) ids.add(f.slice(0, -6)); } catch (e) { if (e.code !== 'ENOENT') scopeFaults.push(`a session record folder cannot be read (${e.code || 'error'})`); } }
	return [...ids];
};
const scopeFaults = [];
// Each (session, repo) pair to read: every session record under each repo root. The shell's session id does not narrow
// this read; the own-key and session checks on the Yes (inOwnKey, sessionYesAny) decide who may supply it.
const readers = () => repoRoots().flatMap((repo) => recordIds(repo).map((sessionId) => ({ repo, sessionId })));
// The newest answer to the act across every record decides, and it must be a Yes to this act alone: a later No, or a
// pop-up quoting several acts, takes the earlier Yes back. With a session id set, that session alone may supply the
// Yes, but the newest answer of every record of this repo still decides.
// A No revokes from any record in owner-yes.cjs's folder scope (the folders above each root, and every worktree of this
// repo); a Yes is supplied only by a record under this checkout's or the main checkout's own key, and by the named session.
// Fail-closed: a worktree list that fails, or a record folder in scope that cannot be read, refuses (scopeFaults). Limit,
// stated: a No in the record of a worktree that has since been removed is out of reach, so it cannot revoke.
const worktreeRoots = () => {
	const w = git('worktree', 'list', '--porcelain');
	if (w.status !== 0) { scopeFaults.push('git worktree list failed'); return []; }
	return w.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9).trim()).filter(Boolean);
};
// The Yes is bound to the folder it was read from: its pop-up must also stand in a record under one of this repo's own
// keys (this checkout's or the main checkout's), whatever the session id, so a record above or beside the repo never counts.
// The record is parsed by owner-yes.cjs's own reader (sessionLatest) with the own keys exactly (keys, no walk above, the
// filesystem root's key never one of them): the entry must be an accepted Yes to this act with the same pop-up id.
const inOwnKey = (act, l, faults) => {
	const sid = l.tap.split(':')[0];
	return repoRoots().some((repo) => {
		const e = sessionLatest(act, { sessionId: sid, repo, keys: folderKeys(repo), faults });
		return Boolean(e && e.yes && e.single && e.tap === l.tap);
	});
};
// M7 (additive): the owner's passkey tap for this very command line, asked of the hash-checked kit-approve.cjs through
// owner-yes.cjs. It needs no session record, so a lane that keeps none (Antigravity, Codex, Gemini) can hold the owner's
// yes too. The owner taps the command as it is run, the script path relative to the folder it runs in; any fault (an older
// owner-yes.cjs, a path that cannot be written relative, a word the tool will not read, a refusal) is a no, and the
// transcript Yes below stays the fallback until V2.1. One answer is for one ask: the tap is the approval's challenge id,
// and approvedAt must be at or after opts.since so tapUsed spends each tap once and pre-ask taps never count.
let passkeyMemo;
const passkeyNow = () => {
	if (passkeyMemo !== undefined) return passkeyMemo;
	passkeyMemo = null;
	try {
		if (typeof passkeyApproval !== 'function') return null;
		const cwd = process.cwd();
		const script = path.relative(cwd, SELF).split(path.sep).join('/');
		if (!script || path.isAbsolute(script)) return null;
		const words = ['node', script, ...args];
		if (words.some((w) => /["\r\n\0`$]/.test(w))) return null;
		const command = words.map((w) => (w === '' || /[\s;&|<>(){}']/.test(w) ? `"${w}"` : w)).join(' ');
		const got = passkeyApproval({ tool_name: 'Bash', tool_input: { command }, cwd }, 'run-script');
		if (got && typeof got.challenge === 'string' && got.challenge && typeof got.approvedAt === 'number' && Number.isFinite(got.approvedAt)) {
			passkeyMemo = { challenge: got.challenge, approvedAt: got.approvedAt };
		}
	} catch { passkeyMemo = null; }
	return passkeyMemo;
};
const sessionYesAny = (act, opts = {}) => {
	const pk = passkeyNow();
	if (pk && (!(typeof opts.since === 'number' && Number.isFinite(opts.since)) || pk.approvedAt >= opts.since)) {
		return { at: pk.approvedAt, yes: true, single: true, tap: `m7:${pk.challenge}` };
	}
	scopeFaults.length = 0;
	const scope = [...new Set([...repoRoots(), ...worktreeRoots()])].flatMap((repo) => recordIds(repo, true).map((sessionId) => ({ repo, sessionId })));
	if (scopeFaults.length) return null;
	// Every record read reports its read errors (faults): the decision's own reads, not a separate probe.
	const read = [];
	const l = newest(scope.map((r) => sessionLatest(act, { ...opts, ...r, keys: folderKeys(r.repo, true), faults: read })));
	const own = l && inOwnKey(act, l, read) && (!process.env.CLAUDE_CODE_SESSION_ID || l.tap.startsWith(`${process.env.CLAUDE_CODE_SESSION_ID}:`));
	if (read.length) { scopeFaults.push(`a session record cannot be read (${read[0]})`); return null; }
	return l && l.yes && l.single && own ? l : null;
};
const unquotedYesAny = (act, opts = {}) => newest(readers().map((r) => unquotedYes(act, { ...opts, ...r })));
const sessionGapAny = () => {
	if (passkeyNow()) return '';
	if (!process.env.CLAUDE_CODE_SESSION_ID) return readers().length ? '' : 'no session record of this repository can be read';
	const gaps = repoRoots().map((repo) => sessionGap({ repo })); return gaps.includes('') ? '' : gaps[0];
};
// Fail-closed (S4): with no accepted pop-up readable at all, the refusal is logged as one row {at, hook, cause} in the git
// common folder's kit-guard-open.log, and the owner is told the pop-up step.
const nothingReadable = () => !readers().some((r) => sessionAnswers(null, r).length);
const logOpen = (cause) => { try { fs.appendFileSync(path.join(path.dirname(LOG), 'kit-guard-open.log'), JSON.stringify({ at: new Date().toISOString(), hook: 'approve.mjs', cause }) + '\n'); } catch { /* the refusal stands */ } };
const refusedBlind = (what) => { if (scopeFaults.length) logOpen(`${what}: ${scopeFaults[0]}, so a taken-back Yes cannot be ruled out`); else if (nothingReadable()) logOpen(`${what}: no readable session record of this repository holds an accepted pop-up`); };

// The owner said yes to a contract the script sent to them. Logged only for the contract and HEAD the script asked
// about, so the reviewers' guard (sweep-guard) sees the owner's call and the order: script first, then the owner.
function ownerYes() {
	const contractSafe = checkApprovalFileSafety(path.join(realOf(path.dirname(contractFile)), path.basename(contractFile)), { allowMissing: false });
	if (!contractSafe.ok) {
		logOpen(`--owner-yes contract unsafe: ${contractSafe.error}`);
		console.log(`Refused: contract file failed safety check (${contractSafe.error}). Nothing logged.`);
		return 1;
	}
	const logSafe = checkApprovalFileSafety(LOG, { allowMissing: true });
	if (!logSafe.ok) {
		logOpen(`--owner-yes approval log unsafe: ${logSafe.error}`);
		console.log(`Refused: approval log failed safety check (${logSafe.error}). Nothing logged.`);
		return 1;
	}
	const raw = fs.readFileSync(contractFile, 'utf8');
	const s = state();
	const last = s.log.filter((e) => e.kind === 'decision' && e.contract === contractFile).pop();
	const head = git('rev-parse', 'HEAD').stdout.trim();
	if (!last || last.decision !== 'owner') { console.log('The script did not send this contract to the owner, so there is no ask to answer. Run approve.mjs on it first.'); return 1; }
	if (last.hash !== sha(raw) || last.head !== head) { console.log('The contract or HEAD changed since the script asked. Run approve.mjs again, then ask the owner.'); return 1; }
	// One yes answers one ask: a second would open a second set of start slots.
	const askedAt = s.log.lastIndexOf(last);
	if (s.log.some((e, j) => j > askedAt && e.kind === 'owner-yes' && e.contract === contractFile && e.hash === last.hash && e.head === head)) { console.log("The owner's yes for this ask is already logged; its reviewers may start. A new ask needs approve.mjs again. Nothing logged."); return 1; }
	// The briefs are written from a fresh diff. A base that moved since the ask splits the roles differently, and a brief
	// past the ask's ceilings would carry none: only the ask's own split gets its yes.
	const facts = diffFacts();
	const now = splitRoles(JSON.parse(raw).roles || [], facts);
	if (JSON.stringify(now.roleOf || null) !== JSON.stringify(last.roleOf || null) || now.roles.length !== last.agents) { console.log(`Refused: the diff now splits differently (${now.roles.length} reviewers) than at the ask (${last.agents}): the base or the changed files moved since the script asked. Run approve.mjs again, then ask the owner. Nothing logged.`); return 1; }
	// The same count and role map can hold other files, and a file no brief can name is in no slice.
	if (now.unnameable.length || (last.sliceHash !== undefined && sliceHash(now.roles) !== last.sliceHash)) { console.log(`Refused: the slices hold different slice files than at the ask${now.unnameable.length ? ' (a changed file cannot be named safely in a brief)' : ''}: the base or the changed files moved since the script asked. Run approve.mjs again, then ask the owner. Nothing logged.`); return 1; }
	const { open, reported, stuck } = openSweep(s.log);
	// A yes on an older ask must not open a new set of starts over a sweep whose spend is still unread.
	if (open && !reported && !stuck && open.contract !== contractFile) { console.log(`Log the outcome of the last approved sweep first (${rel(open.contract)}), then run approve.mjs on this contract again. Nothing logged.`); return 1; }
	// The owner's tap on this ask's act, after the ask. Read before anything is written, so a refusal logs nothing.
	const act = `sweep yes ${askCode(s.log, askedAt)}`;
	const yes = sessionYesAny(act, { since: Date.parse(last.time) });
	if (!yes) { refusedBlind('--owner-yes'); console.log(`Refused: this session holds no Yes from the owner to \`${act}\` since the ask.${unquotedNote(act, Date.parse(last.time))} ${popUpHow(act)[0].toUpperCase()}${popUpHow(act).slice(1)}; after their Yes, run this again. Nothing logged.`); return 1; }
	if (tapUsed(s.log, yes.tap)) { console.log('Refused: that Yes already answered an ask; one answer is for one ask. Nothing logged.'); return 1; }
	const proof = { proof: 'popup', tap: yes.tap, at: new Date(yes.at).toISOString() };
	if (stuck) { const { started } = starts(s.log, open.contract); write({ kind: 'outcome', contract: open.contract, decisionAt: open.time, budget: open.budget, tokens: 0, findings: 0, real: 0, duplicates: 0, closedByOwner: true, started, ...(started ? {} : { noneRan: true }) }); }
	// The ask's ceilings travel with the yes: the reviewers' guard reads the clearing line, and a yes without them
	// started reviewers with no ceiling at all (the 1.23.0 sweep).
	write({ kind: 'owner-yes', contract: contractFile, hash: last.hash, head, agents: last.agents, calls: last.calls, ...(Array.isArray(last.ceilings) ? { ceilings: last.ceilings, ...(last.ceilingUnit ? { ceilingUnit: last.ceilingUnit } : {}) } : {}), ...(Array.isArray(last.roleOf) ? { roleOf: last.roleOf } : {}), ...proof });
	console.log(`The owner's yes is logged; the reviewers may start. ${sweepLine(last.hash)}`);
	if (facts && Array.isArray(last.ceilings)) console.log(`Briefs, one per role; pass each as that reviewer's prompt, as written: ${writeBriefs({ ...JSON.parse(raw), roles: now.roles }, last.hash, last.ceilings, facts, last.ceilingUnit).join(', ')}`);
	return 0;
}

// A pause is the owner's to clear, so every ask while paused says how, and what to review first.
function resumeHelp(s) {
	// K357 S2: the resume reads the owner's Yes from the session that asked, so the line names that session's id. Unset,
	// it names the variable and leaves the id to the one who runs it.
	const sid = process.env.CLAUDE_CODE_SESSION_ID || '';
	const resume = /^[0-9a-f-]{36}$/i.test(sid) ? `CLAUDE_CODE_SESSION_ID=${sid} node ${toPosix(SELF)} --resume` : `node ${toPosix(SELF)} --resume (it reads this repo's own session records)`;
	return [
		`Auto-approval is paused since ${String(s.pausedAt || '').slice(0, 10) || 'an unknown date'}: ${s.paused}.`,
		`    The owner reviews the log first (node ${toPosix(SELF)} --summary), then resumes in the pop-up:`,
		`    ${popUpHow(`sweep resume ${pauseCode(s)}`)}; after their Yes, run ${resume}.`,
		'    Until then every sweep goes to the owner. Carry this into the closeout handoff.',
	];
}

// Each reviewer's spend, read from its own transcript (<config>/projects/<project>/<session>/subagents/agent-<id>.jsonl):
// every call's input + cache read + cache write + output. Streaming writes one line per content block under one
// message id, so each id counts once, at its last line. The Agent result's own number is the final context size,
// not the spend (results/m11-meter in the workbench), so it is never used. Only this sweep's own reviewers count:
// Claude Code's meta file beside the transcript says a reviewer that finished, and its first line is no older than
// the clearance. Anything else asks the owner, so a slip cannot count the wrong one; a hand-written transcript still
// passes, as a forged log line does. An id in `crashed` may be unfinished: --retry reads what it spent all the same.
const transcriptRoot = () => path.join(ownerHome(), 'projects');
const folders = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch { return []; } };
const briefText = (asked) => (asked ? (typeof asked.content === 'string' ? asked.content : Array.isArray(asked.content) ? asked.content.map((x) => (x && x.text) || '').join('\n') : '') : '');

// A compaction can lose the ids from the lead's context; the briefs keep the sweep's tag. --agents auto reads them
// back: the reviewers written to since the clearance whose brief names this contract, in role order. spend() still
// checks each one, and a count that does not match the contract stops the outcome.
function reviewersOf(hash, since, skip) {
	const out = [];
	const after = Date.parse(since) || 0;
	for (const project of folders(transcriptRoot())) for (const session of folders(project)) {
		const dir = path.join(session, 'subagents');
		let names = [];
		try { names = fs.readdirSync(dir); } catch { continue; }
		for (const name of names) {
			const id = (name.match(/^agent-(.+)\.jsonl$/) || [])[1];
			if (!id || !AGENT_ID.test(id) || skip(id)) continue;
			const f = path.join(dir, name);
			try {
				if (fs.statSync(f).mtimeMs < after) continue;
				if (!/(^|:)reviewer$/i.test(String(JSON.parse(fs.readFileSync(f.replace(/\.jsonl$/, '.meta.json'), 'utf8')).agentType || ''))) continue;
				const fd = fs.openSync(f, 'r');
				const head = Buffer.alloc(1 << 20);
				const size = fs.readSync(fd, head, 0, head.length, 0);
				fs.closeSync(fd);
				const first = head.toString('utf8', 0, size).split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e && e.message && e.message.role === 'user');
				const tag = first && briefText(first.message).match(SWEEP_TAG);
				if (tag && tag[1] === hash) out.push({ id, role: Number(tag[2]) });
			} catch { /* no meta file or unreadable: not a reviewer this can count */ }
		}
	}
	return out.sort((a, b) => a.role - b.role).map((x) => x.id);
}

// The tool id of each start the guard let in, per role (1-based), across a round's clearings: the first start and a
// retry's. Claude Code writes the same id into the reviewer's meta file.
function startIds(clearings) {
	const lines = rawLines();
	const ids = new Map();
	for (const i of clearings) {
		const dir = path.join(path.dirname(LOG), 'kit-sweep-starts', sha(lines[i]));
		let names = [];
		try { names = fs.readdirSync(dir); } catch { continue; }
		for (const name of names) {
			const m = name.match(/^(\d+)(\.retry)?$/);
			let id = '';
			try { id = fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch { /* unreadable: no start */ }
			if (!m || !id) continue;
			const role = Number(m[1]) + 1;
			if (!ids.has(role)) ids.set(role, new Set());
			ids.get(role).add(id);
		}
	}
	return ids;
}

function spend(ids, since, hash, team, crashed = new Set(), guardStarts = null, want = {}) {
	const root = transcriptRoot();
	const found = new Map(ids.map((id) => [id, []]));
	for (const project of folders(root)) for (const session of folders(project)) {
		for (const id of ids) { const f = path.join(session, 'subagents', `agent-${id}.jsonl`); if (fs.existsSync(f)) found.get(id).push(f); }
	}
	const bad = [];
	const toolIds = new Map();
	const metaFallbacks = new Set();
	const roles = ids.map((id) => {
		const files = found.get(id);
		if (files.length !== 1) { bad.push(`${id} (${files.length ? `${files.length} transcripts` : 'no transcript'})`); return null; }
		let meta = {};
		let metaCorrupt = false;
		try {
			const rawMeta = fs.readFileSync(files[0].replace(/\.jsonl$/, '.meta.json'), 'utf8').replace(/\0/g, '').trim();
			if (!rawMeta) metaCorrupt = true;
			else meta = JSON.parse(rawMeta);
		} catch { metaCorrupt = true; }
		if (!meta || typeof meta !== 'object' || Array.isArray(meta)) { meta = {}; metaCorrupt = true; }
		if (meta.agentType ? !/(^|:)reviewer$/i.test(String(meta.agentType)) : !(crashed.has(id) && metaCorrupt)) {
			bad.push(`${id} (not a reviewer: ${meta.agentType || 'no meta file'})`);
			return null;
		}
		const parsed = fs.readFileSync(files[0], 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });
		const finished = meta.finished === true && parsed.length > 0 && parsed[parsed.length - 1] !== null;
		if (!finished && !crashed.has(id)) { bad.push(`${id} (not finished: log the outcome once every reviewer has handed back; one that crashed: --retry <n> --crashed <id>)`); return null; }
		// The log is per repo and transcripts are per machine, so a reviewer of another repo must not count here.
		// A removed worktree is read from its nearest folder still there, and the shell's GIT_DIR must not answer for it.
		let ran = (parsed.find((e) => e && e.cwd) || {}).cwd;
		while (ran && !fs.existsSync(ran) && path.dirname(ran) !== ran) ran = path.dirname(ran);
		const { GIT_DIR: _d, GIT_COMMON_DIR: _c, ...env } = process.env;
		const at = ran && safeSpawn.gitRead(ran, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', env });
		if (at && at.status === 0 && path.resolve(at.stdout.trim()).toLowerCase() !== path.dirname(LOG).toLowerCase()) { bad.push(`${id} (ran in another repo)`); return null; }
		// The brief names its sweep and role, so a transcript counts only for this contract and in its role's place.
		const asked = (parsed.find((e) => e && e.message && e.message.role === 'user') || {}).message;
		const tag = briefText(asked).match(SWEEP_TAG);
		if (!tag) { bad.push(`${id} (its brief has no "Sweep: <hash> role <n>" line)`); return null; }
		if (tag[1] !== hash) { bad.push(`${id} (brief is for another contract)`); return null; }
		const index = Number(tag[2]);
		if (!(index >= 1 && index <= team)) { bad.push(`${id} (brief names role ${index}; the contract has ${team})`); return null; }
		const started = (parsed.find((e) => e && e.timestamp) || {}).timestamp;
		if (!started || !(started >= since)) { bad.push(`${id} (started ${started || 'at no recorded time'}, before this sweep was cleared at ${since})`); return null; }
		const seen = new Map();
		// When each call began (its first line) and ended (its last), for the gap the cache outlives.
		const began = new Map();
		const ended = new Map();
		for (const e of parsed) {
			const m = e && e.message;
			if (!(m && m.role === 'assistant' && m.usage)) continue;
			const key = m.id || e.uuid;
			seen.set(key, m);
			const at = Date.parse(e && e.timestamp);
			if (!began.has(key)) began.set(key, at);
			ended.set(key, at);
		}
		const keys = [...seen.keys()];
		const u = (m, k) => Number(m.usage[k]) || 0;
		const calls = [...seen.values()];
		const per = (m) => u(m, 'input_tokens') + u(m, 'cache_read_input_tokens') + u(m, 'cache_creation_input_tokens') + u(m, 'output_tokens');
		const tokens = calls.reduce((t, m) => t + per(m), 0);
		// The split by kind (for a dollar ceiling later: cache reads are most of the meter and few of the dollars), the
		// starting context, the largest and last call (the ceiling's margin), and the cache re-writes after the first
		// call: a call that read back under half of the context the call before it held, so the cache had expired. A call
		// that reads the whole cache and writes a large batch of new results is no re-write (build 11: every role of the
		// 1.36.1 sweep had one, and the sweep paused on 7 re-writes that were none).
		const split = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
		let cacheWrite1h = 0;
		for (const m of calls) {
			split.input += u(m, 'input_tokens'); split.cacheRead += u(m, 'cache_read_input_tokens'); split.cacheWrite += u(m, 'cache_creation_input_tokens'); split.output += u(m, 'output_tokens');
			// The one-hour share of a call's cache write (billed at a higher rate), never more than the call wrote in all.
			const oneHour = Number(m.usage.cache_creation && m.usage.cache_creation.ephemeral_1h_input_tokens) || 0;
			cacheWrite1h += Math.min(Math.max(oneHour, 0), u(m, 'cache_creation_input_tokens'));
		}
		// Kept out of the split when there is none, so a sweep with no one-hour write logs the four keys it always did.
		if (cacheWrite1h > 0) split.cacheWrite1h = cacheWrite1h;
		const shape = {
			split,
			firstCall: calls.length ? per(calls[0]) - u(calls[0], 'output_tokens') : 0,
			maxCall: Math.max(0, ...calls.map(per)),
			// K182: the role's list-price dollars and its dearest call, each call at its own model's price.
			dollars: Math.round(calls.reduce((t, m) => t + dollars(m.usage, m.model), 0) * 1e4) / 1e4,
			maxCallDollars: Math.round(Math.max(0, ...calls.map((m) => dollars(m.usage, m.model))) * 1e4) / 1e4,
			lastCall: calls.length ? per(calls[calls.length - 1]) : 0,
			// Only after a gap the cache can expire in (5 minutes): a call soon after the last that reads back less is a
			// context the model trimmed, not an expired cache. After such a gap any read short of the last context is one;
			// the old under-half bar missed a miss that read back 51% (the build 11 sweep). With no times it counts.
			rewrites: calls.slice(1).filter((m, i) => {
				const gap = began.get(keys[i + 1]) - ended.get(keys[i]);
				return u(m, 'cache_read_input_tokens') < per(calls[i]) - u(calls[i], 'output_tokens') && !(gap < REWRITE_GAP_MS);
			}).length,
			// Stopped: the call-cap hook refused a tool at the ceiling. Its own words in the transcript say so; the spend
			// alone cannot tell a role that was stopped from one that was done.
			// Only a refusal counts, with the hook's numbers in it: a reviewer that read the hook's source or this script
			// sees the words too (the 1.23.0 sweep).
			stopped: parsed.some((e) => e && e.message && e.message.role === 'user' && Array.isArray(e.message.content) && e.message.content.some((x) => x && x.type === 'tool_result' && x.is_error === true && /Token ceiling reached \(\d[\d,]* of \d|Dollar ceiling reached \(\$\d/.test(typeof x.content === 'string' ? x.content : JSON.stringify(x.content)))),
		};
		// Claude Code writes some closing messages under a <synthetic> model; the real model is the last other one.
		const stamp = Date.parse(([...parsed].reverse().find((e) => e && e.timestamp) || {}).timestamp) || 0;
		let toolId = String(meta.toolUseId || '');
		if (!toolId && crashed.has(id) && metaCorrupt) {
			metaFallbacks.add(id);
			try {
				const parentLog = path.join(path.dirname(path.dirname(files[0])) + '.jsonl');
				if (fs.existsSync(parentLog)) {
					for (const line of fs.readFileSync(parentLog, 'utf8').split('\n')) {
						if (!line.trim()) continue;
						try {
							const ev = JSON.parse(line);
							if (ev && ev.toolUseResult && ev.toolUseResult.agentId === id && ev.message && Array.isArray(ev.message.content)) {
								const tr = ev.message.content.find((b) => b && b.type === 'tool_result' && b.tool_use_id);
								if (tr) { toolId = String(tr.tool_use_id); break; }
							}
						} catch { /* ignore malformed parent line */ }
					}
				}
			} catch { /* ignore unreadable parent log */ }
		}
		toolIds.set(id, toolId);
		return { index, agent: id, model: [...seen.values()].map((m) => m.model).filter((m) => m && !/synthetic/i.test(m)).pop() || null, tokens, calls: seen.size, ...shape, finished, lastWrite: Math.max(fs.statSync(files[0]).mtimeMs, stamp), ledger: reportRows(parsed, { role: (want.roles || [])[index - 1], commit: want.head }) };
	});
	// A crash and its retry name one role by design.
	const own = roles.filter((x) => x && !crashed.has(x.agent));
	if (!bad.length) for (const x of own) if (own.filter((y) => y.index === x.index).length > 1) bad.push(`${x.agent} (role ${x.index} is named by more than one brief)`);
	// A brief anyone can copy; the start is the guard's. Only the transcript of a start it recorded for its role counts.
	// A sweep the owner decided outside the script had no clearing, so the guard started nothing to match.
	if (!bad.length && guardStarts) for (const x of roles) {
		const starts = guardStarts.get(x.index) || new Set();
		const tid = toolIds.get(x.agent);
		if (tid ? !starts.has(tid) : !(metaFallbacks.has(x.agent) && starts.size > 0)) bad.push(`${x.agent} (not the reviewer the guard started for role ${x.index})`);
	}
	return bad.length ? { root, bad } : { root, roles: roles.sort((a, b) => a.index - b.index) };
}

// Every id an outcome has counted, a crash's included, so none can stand for a later sweep.
const usedAgents = (log) => new Set(log.filter((e) => e.kind === 'outcome').flatMap((e) => (Array.isArray(e.roles) ? e.roles : []).flatMap((r) => [r.agent, r.crashed])).filter(Boolean).map((x) => String(x).toLowerCase()));
const retriesSince = (log, contract, from) => log.filter((e, i) => i > from && e.kind === 'retry' && e.contract === contract);

// A reviewer that crashed left its role with no report, and its slot is spent. The owner's decision 2 (1.21.0): one
// more start for that role under the clearance the guard reads, on the crashed transcript's own evidence. Its spend
// joins the role at --outcome. A second crash says the role itself is the trouble, so it is the owner's: --cut-short.
// A reviewer still running has no `finished` either, so a crash is read only once its transcript has gone quiet.
function retry() {
	const s = state();
	const { clearings } = starts(s.log, contractFile);
	const at = clearings[clearings.length - 1];
	if (at === undefined || s.log.some((e, i) => i > at && e.kind === 'unread' && e.contract === contractFile)) { console.log('--retry needs an open sweep: no cleared sweep is open for this contract. Nothing logged.'); return 1; }
	const clearing = s.log[at];
	const team = Number(clearing.agents) || 0;
	const asked = String(opt('--retry'));
	const n = /^\d+$/.test(asked) ? Number(asked) : 0;
	if (!(n >= 1 && n <= team)) { console.log(`--retry needs a role from 1 to ${team}, its place in the contract. Nothing logged.`); return 1; }
	const id = opt('--crashed');
	if (!id || !AGENT_ID.test(id)) { console.log('--retry needs --crashed <id>, the crashed reviewer\'s agent id. Nothing logged.'); return 1; }
	const before = retriesSince(s.log, contractFile, clearings[0]).find((e) => e.role === n);
	if (before) { console.log(`Role ${n} already had its retry (${before.crashed} crashed): a further crash is the owner's. Mark it with --outcome --cut-short, and the next contract asks them. Nothing logged.`); return 1; }
	const read = usedAgents(s.log).has(id.toLowerCase()) ? { bad: [`${id} (already logged for an earlier outcome)`] } : spend([id], clearing.time, clearing.hash, team, new Set([id]), startIds(clearings));
	if (read.bad) { console.log(`--retry needs a crashed reviewer of this sweep: ${read.bad.join(', ')}. Nothing logged.`); return 1; }
	const [x] = read.roles;
	if (x.finished) { console.log(`${id} finished, so its report stands and its role needs no retry. Nothing logged.`); return 1; }
	if (x.index !== n) { console.log(`${id}'s brief names role ${x.index}, not role ${n}. Nothing logged.`); return 1; }
	const quiet = (Date.now() - x.lastWrite) / 60000;
	if (quiet < CRASH_QUIET_MINUTES) { console.log(`${id} last wrote ${Math.max(0, Math.floor(quiet))} minute(s) ago, so it may still be running. A crash is read only after ${CRASH_QUIET_MINUTES} quiet minutes: wait, then run --retry again. Nothing logged.`); return 1; }
	write({ kind: 'retry', contract: contractFile, hash: clearing.hash, role: n, crashed: id, clearing: sha(rawLines()[at]) });
	console.log(`Retry logged: role ${n} may start once more under this clearance, with the same brief. List the new reviewer's id in --agents; the spend of ${id} joins the role at the outcome.`);
	return 0;
}

// The role each reviewer's brief named: the decision's copy, else the contract's.
function briefNames(decision) {
	let roles = [];
	try { roles = JSON.parse(fs.readFileSync(contractFile, 'utf8')).roles || []; } catch { /* none */ }
	if (Array.isArray(decision.roleOf)) roles = decision.roleOf.map((i) => roles[i]);
	return decision.roles || roles.map((r) => r && (r.role || r.kind));
}
// A sweep whose reviewers were T3 delegate_task runs: no subagent transcript exists, so each role is closed by its
// task's receipt. Every role has exactly one, from a review task, for this decision, and no task counts twice. The
// receipts are the lead's word, not a harness record, so such an outcome never counts toward the clean-sweep run.
function t3Outcome(s, decision, nums) {
	const refuse = (why) => { console.log(`--t3-receipts ${why}. Nothing logged.`); return 1; };
	if (has('--agents')) return refuse('and --agents are two ways to close a sweep: pass one');
	if (ranStarts(s.log, contractFile)) return refuse('is for delegated reviewers, and the sweep guard started reviewers under this clearance: log those with --agents');
	let list = null;
	try { list = JSON.parse(fs.readFileSync(path.resolve(String(opt('--t3-receipts'))), 'utf8')).reviews; } catch { /* refused below */ }
	if (!Array.isArray(list)) return refuse('needs a JSON file holding {"reviews": [...]}');
	const team = Number(decision.agents) || 0;
	if (list.length !== team) return refuse(`holds ${list.length} receipt(s); the sweep had ${team} role(s), one receipt each`);
	const used = usedAgents(s.log);
	const tasks = new Set();
	const roles = new Set();
	for (const x of list) {
		if (!x || typeof x !== 'object' || !named(x.taskId)) return refuse('has a receipt with no taskId');
		const id = x.taskId.trim().toLowerCase();
		if (tasks.has(id) || used.has(id)) return refuse(`counts task ${x.taskId} twice`);
		tasks.add(id);
		if (x.role !== T3_ROLE) return refuse(`task ${x.taskId} ran as ${JSON.stringify(x.role)}, not as ${T3_ROLE}`);
		if (x.sweep !== decision.hash) return refuse(`task ${x.taskId} is for another sweep (this one is ${decision.hash})`);
		if (!(Number.isInteger(x.sweepRole) && x.sweepRole >= 1 && x.sweepRole <= team) || roles.has(x.sweepRole)) return refuse(`task ${x.taskId} needs a sweepRole from 1 to ${team} that no other receipt names`);
		roles.add(x.sweepRole);
		if (!named(x.model) || !(Number.isInteger(x.tokens) && x.tokens > 0)) return refuse(`task ${x.taskId} needs its model and the tokens it spent`);
	}
	const labels = briefNames(decision);
	const per = [...list].sort((a, b) => a.sweepRole - b.sweepRole).map((x) => ({ agent: x.taskId.trim(), model: x.model, tokens: x.tokens, role: labels[x.sweepRole - 1] || `role ${x.sweepRole}` }));
	const tokens = per.reduce((t, x) => t + x.tokens, 0);
	write({ kind: 'outcome', contract: contractFile, decisionAt: decision.time, budget: decision.budget, ...nums, tokens, t3: true, findingsChecked: false, roles: per });
	per.forEach((x, i) => {
		const wanted = (decision.models || [])[i];
		if (wanted && modelKey(wanted) !== modelKey(x.model)) write({ kind: 'warning', contract: contractFile, hash: decision.hash, reason: `${x.role} ran on ${x.model}, not the model the contract named (${wanted}); the lead reruns it`, mismatch: true });
	});
	console.log(`Outcome logged from T3 receipts: ${tokens.toLocaleString('en-US')} tokens over ${per.length} role(s).`);
	if (decision.budget && tokens >= OVERRUN * decision.budget) {
		const reason = `tokens ${tokens} ran ${Math.round((tokens / decision.budget - 1) * 100)}% over the budget of ${decision.budget}`;
		write({ kind: 'pause', reason });
		console.log(`    Auto-approval paused: ${reason}`);
		console.log(`    Triage report for the owner: ${triage('auto-approval paused after a sweep\'s outcome', [reason], per.map((x) => `${x.role} (${x.model}): ${x.tokens} tokens`))}`);
	}
	return 0;
}

function outcome() {
	if (has('--tokens')) { console.log('--tokens is not taken: the script reads each role\'s spend from its own transcript. Pass --agents <id,...>, one agent id per role. Nothing logged.'); return 1; }
	const s = state();
	// The decision is found by the contract's path, so an edit after approval still finds it.
	// An owner-decided sweep logs its outcome too, so the log counts every sweep.
	// A FIX THE CONTRACT line cleared nothing, so it never stands for the sweep that ran.
	const last = s.log.filter((e) => e.kind === 'decision' && e.contract === contractFile && e.decision !== 'fix').pop();
	if (!last) { console.log(`No decision for ${contractFile}; run approve.mjs on it first. Nothing logged.`); return 1; }
	if (last.decision === 'refused') { console.log('The script refused this contract, so no reviewer ran on it. Nothing logged.'); return 1; }
	// A sweep that can be neither measured nor closed as unused (a reviewer never finished, the ids were lost) is the
	// owner's: this marks it, and the next contract's ask carries it.
	if (has('--cut-short')) {
		const { open, reported } = openSweep(s.log);
		if (!open || reported || open.contract !== contractFile) { console.log('--cut-short marks the last approved sweep while its outcome is open; this contract is not that. Nothing logged.'); return 1; }
		write({ kind: 'unread', contract: contractFile });
		console.log('Marked as cut short. Run approve.mjs on the next contract: it asks the owner, and their yes closes this sweep unmeasured. List any findings left unfixed in the handoff by hand.');
		return 0;
	}
	// An approval no reviewer used (a new commit or an edited contract came first) is closed without a measure, but
	// only while the sweep guard shows no reviewer started under it.
	if (has('--none-ran')) {
		// Every clearing of this round (an approval or the owner's yes since the contract's last outcome) has its own
		// start slots in the guard's folder; any one taken means a reviewer ran.
		const { clearings } = starts(s.log, contractFile);
		// A recorded start counts as never ran only on proof it was refused (K50, ranStarts).
		const started = ranStarts(s.log, contractFile);
		const at = s.log.map((e, i) => (e.contract === contractFile && clears(e) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
		if (!clearings.length || at < 0) { console.log('--none-ran closes a cleared sweep; this contract has none. Nothing logged.'); return 1; }
		if (started) { console.log(`${started} reviewer(s) started under this round's clearances, so its spend is measured: log the outcome with --agents. Nothing logged.`); return 1; }
		const d = answered(s.log, at);
		// The slots count starts the guard saw; a transcript that names this sweep shows one it did not.
		const used = usedAgents(s.log);
		const seen = reviewersOf(d.hash, d.time, (id) => used.has(id.toLowerCase()));
		if (seen.length) { console.log(`${seen.length} reviewer transcript(s) name this sweep (${seen.join(', ')}), so its spend is measured: log the outcome with --agents. Nothing logged.`); return 1; }
		write({ kind: 'outcome', contract: contractFile, decisionAt: d.time, budget: d.budget, tokens: 0, findings: 0, real: 0, duplicates: 0, noneRan: true });
		console.log('Outcome logged: no reviewer ran under this approval.');
		return 0;
	}
	// This round began at its first clearing after the contract's last outcome: an approval or the owner's yes. The
	// reviewers ran under its latest one, as the guard reads it, so a later ask or edit changes nothing measured here.
	const roundFrom = s.log.map((e, i) => (e.kind === 'outcome' && e.contract === contractFile ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
	const clearAts = s.log.map((e, i) => (i > roundFrom && e.contract === contractFile && ((e.kind === 'decision' && e.decision === 'approved') || e.kind === 'owner-yes') ? i : -1)).filter((i) => i >= 0);
	const clearAt = clearAts.length ? clearAts[clearAts.length - 1] : -1;
	const clearing = clearAt >= 0 ? s.log[clearAt] : null;
	const decision = (clearing && clearing.kind === 'owner-yes' ? s.log.slice(0, clearAt).filter((e) => e.kind === 'decision' && e.contract === contractFile && e.hash === clearing.hash).pop() : clearing) || last;
	const nums = {};
	const count = (k, max = Infinity) => { const v = Number(opt(`--${k}`)); return Number.isFinite(v) && v >= 0 && v <= max && Number.isInteger(v) ? v : null; };
	for (const k of ['findings', 'real', 'duplicates']) {
		const v = count(k);
		if (v === null) { console.log(`--${k} needs a whole number of 0 or more; nothing logged.`); return 1; }
		nums[k] = v;
	}
	// Real findings from roles on the mid model, for the reviewer model rule; optional.
	if (opt('--real-mid') !== undefined) {
		const v = count('real-mid', nums.real);
		if (v === null) { console.log('--real-mid needs a number from 0 to --real; nothing logged.'); return 1; }
		nums.realMid = v;
	}
	// --carried counted what a re-sweep left; the re-sweep is retired (A2), so it is refused.
	if (has('--carried')) { console.log('--carried was a re-sweep\'s count, and there is no re-sweep now: one sweep per branch; nothing logged.'); return 1; }
	if (has('--closed-carries')) {
		const v = count('closed-carries', openCarries(s.log));
		if (v === null) { console.log(`--closed-carries needs a number from 0 to the ${openCarries(s.log)} open; nothing logged.`); return 1; }
		nums.closedCarries = v;
	}
	if (has('--t3-receipts')) return clearing ? t3Outcome(s, decision, nums) : (console.log('--t3-receipts closes a cleared sweep; this contract has none. Nothing logged.'), 1);
	const since =(clearAts.length ? s.log[clearAts[0]] : decision).time;
	const used = usedAgents(s.log);
	// A crash's retry stands for its role; the crashed transcript's spend is added to it below.
	const lost = clearAts.length ? retriesSince(s.log, contractFile, clearAts[0]).map((e) => e.crashed) : [];
	const isLost = (id) => lost.some((x) => x.toLowerCase() === id.toLowerCase());
	const auto = opt('--agents') === 'auto';
	const ids = auto ? reviewersOf(decision.hash, since, (id) => used.has(id.toLowerCase()) || isLost(id)) : String(opt('--agents') || '').split(',').map((x) => x.trim()).filter(Boolean);
	if (auto && ids.length !== Number(decision.agents)) { console.log(`--agents auto found ${ids.length} reviewer(s) for this sweep (${ids.join(', ') || 'none'}); the contract had ${decision.agents} role(s). Name the ids by hand, or a sweep cut short: --outcome --cut-short. Nothing logged.`); return 1; }
	// Windows file names ignore case, so a1 and A1 are one transcript.
	if (!ids.length || ids.some((id) => !AGENT_ID.test(id)) || new Set(ids.map((x) => x.toLowerCase())).size !== ids.length) { console.log('--agents needs the reviewers\' agent ids, comma-separated, each once (letters, digits, - and _). Nothing logged.'); return 1; }
	if (ids.length !== Number(decision.agents)) { console.log(`--agents names ${ids.length} agent(s); the contract had ${decision.agents} role(s): one id per role (each brief's Sweep line names its role). Nothing logged. A sweep cut short: --outcome --cut-short.`); return 1; }
	const refused =[...ids.filter((id) => used.has(id.toLowerCase())).map((id) => `${id} (already logged for an earlier outcome)`), ...ids.filter(isLost).map((id) => `${id} (logged as crashed: name its retry's id)`)];
	const read = refused.length ? { bad: refused } : spend([...ids, ...lost], since, decision.hash, Number(decision.agents), new Set(lost), clearAts.length ? startIds(clearAts) : null, { roles: briefNames(decision), head: decision.head });
	if (read.bad) {
		const why = [`the spend cannot be read, so it is not guessed: ${read.bad.join(', ')}`];
		console.log('ASK THE OWNER - the spend cannot be read, so it is not guessed (rule:swarm-contract):');
		console.log(`    ${read.bad.join(', ')}${read.root ? ` under ${toPosix(read.root)}` : ''}. Check the agent ids, or run it from the install home the session ran under (the folder owner-yes.cjs reads). Nothing logged. A sweep cut short: --outcome --cut-short.`);
		console.log(`    Triage report for the owner: ${triage('a sweep outcome that cannot be measured', why, [`agents given: ${ids.join(', ')}`, `this round began at ${since}`])}`);
		return 1;
	}
	let roles = [];
	try { roles = JSON.parse(fs.readFileSync(contractFile, 'utf8')).roles || []; } catch { /* labels only */ }
	// K182: a split role's reviewers each serve the contract role the decision maps them to.
	if (Array.isArray(decision.roleOf)) roles = decision.roleOf.map((i) => roles[i]);
	// T6 (build 11): when every role handed back a report in its shape, the findings are counted from the reports, and a
	// typed count that differs is refused; the ledger is written either way, so the count can be read back.
	const ledgers = read.roles.filter((x) => !isLost(x.agent)).map((x) => x.ledger);
	const refusedAt = ledgers.findIndex((l) => l && (l.badVerdict !== undefined || l.unparsable));
	if (refusedAt >= 0) {
		const l = ledgers[refusedAt];
		if (l.unparsable) {
			guardRow(`role ${refusedAt + 1}'s RECORD block cannot be parsed as JSON`, { agent: read.roles.filter((x) => !isLost(x.agent))[refusedAt].agent });
			console.log(`Refused: role ${refusedAt + 1}'s RECORD block holds a line that is not JSON, so no verdict can be read from it. Ask the reviewer for the report again in the shape its brief gives. Nothing logged.`);
		} else {
			console.log(`Refused: role ${refusedAt + 1} gave the verdict "${l.badVerdict}", which is neither confirmed nor plausible. Ask the reviewer to rule on it, or drop the finding. Nothing logged.`);
		}
		return 1;
	}
	if (ledgers.length && ledgers.every(Array.isArray)) {
		const rows = ledgers.flatMap((l, i) => l.map((x) => ({ role: i + 1, ...x })));
		const where = writeLedger(rows);
		if (rows.length !== nums.findings) { console.log(`--findings ${nums.findings} does not match the ${rows.length} finding(s) the reviewers' reports hold (ledger: ${where}). Pass --findings ${rows.length}. Nothing logged.`); return 1; }
		// F3.5: the reports' findings pass the taxonomy before the outcome is logged (--round <n>, 1 when not given), so a high
		// finding filed as a Nit or one left open after round 2 is never logged as a measured sweep.
		const roundArg = opt('--round');
		const round = roundArg === undefined ? 1 : /^\d+$/.test(String(roundArg).trim()) ? Number(roundArg) : NaN;
		const taxonomy = validateSweepTaxonomy({ round, findings: rows });
		if (taxonomy.faults.length) {
			console.log(`Refused: the reports' findings break the finding taxonomy (ledger: ${where}). Nothing logged.`);
			for (const f of taxonomy.faults) console.log(`    ${f}`);
			return 1;
		}
		nums.sameLine = rows.filter((x) => x.where && rows.some((y) => y !== x && y.role !== x.role && y.where === x.where)).length;
		nums.findingsChecked = true;
		// A role past its finding cap is named, never cut: its findings were delivered (the build 11 sweep).
		const caps = roleCaps();
		ledgers.forEach((l, i) => { if (caps[i] && l.length > caps[i]) console.log(`    Role ${i + 1} reported ${l.length} findings, over its cap of ${caps[i]}: rank them, and triage all of them.`); });
	} else if (ledgers.length) {
		// The build 11 sweep: one role out of shape used to switch the check off for every role, with no word.
		const off = ledgers.map((l, i) => (Array.isArray(l) ? null : `${i + 1} (${l && l.void ? 'its run was void' : 'no report in its shape'})`)).filter(Boolean);
		console.log(`    --findings is not checked against the reports: role(s) ${off.join(', ')}. Count those by hand.`);
		nums.findingsChecked = false;
	}
	const per = read.roles.filter((x) => !isLost(x.agent)).map(({ index, finished: _f, lastWrite: _w, lastCall: _l, ledger: _g, ...x }, i) => {
		const c = read.roles.find((y) => isLost(y.agent) && y.index === index);
		return { ...x, ...(c ? { tokens: x.tokens + c.tokens, calls: x.calls + c.calls, crashed: c.agent, crashedCalls: c.calls, crashedTokens: c.tokens } : {}), role: (roles[i] && roles[i].role) || `role ${i + 1}`, kind: (roles[i] && roles[i].kind) || null, cap: (decision.calls || [])[i] ?? null, budget: (decision.budgets || [])[i] ?? null, ceiling: (decision.ceilings || [])[i] ?? null };
	});
	nums.tokens = per.reduce((t, x) => t + x.tokens, 0);
	// Ten quiet minutes do not prove a crash: 16 of 303 reviewer transcripts paused that long and went on. A crashed
	// reviewer that wrote after its retry was logged is marked on its role in the log, where the trial reads it.
	const alive = (clearAts.length ? retriesSince(s.log, contractFile, clearAts[0]) : []).filter((e) => { const c = read.roles.find((y) => y.agent === e.crashed); return c && c.lastWrite > Date.parse(e.time); }).map((e) => e.crashed);
	for (const x of per) if (alive.includes(x.crashed)) x.crashedAlive = true;
	write({ kind: 'outcome', contract: contractFile, decisionAt: decision.time, budget: decision.budget, ...nums, roles: per });
	// Trips pause the sweep: a safety net broke. Warnings are logged and reported, and pause nothing (K377 S2).
	const trips = [];
	const warns = [];
	// The baselines are the roles measured before this outcome. Without enough of them the old whole-sweep trip stays.
	const past = measuredRoles(s.log);
	// Bounded only when the decision's own ceilings came from that baseline: ceilings set from the budgets keep the
	// whole-sweep trip, however many roles were measured since (the 1.23.0 sweep).
	const bounded = Array.isArray(decision.ceilings) && past.length >= CEILING_MIN && /^the p90/.test(String(decision.ceilingFrom || ''));
	if (!bounded && decision.budget && nums.tokens >= OVERRUN * decision.budget) trips.push(`tokens ${nums.tokens} ran ${Math.round((nums.tokens / decision.budget - 1) * 100)}% over the budget of ${decision.budget}`);
	const n = (x) => Math.round(x).toLocaleString('en-US');
	// A crash and its retry each had the whole ceiling, so the check reads the retry alone, as the call check does.
	// K182: a dollar ceiling is held to the role's own dollars (the retry's alone, read from its own transcript).
	const inDollars = decision.ceilingUnit === 'dollars';
	const usd = (x) => `$${Number(x).toFixed(2)}`;
	for (const x of per) {
		const own = inDollars ? Number(x.dollars) || 0 : x.tokens - (x.crashedTokens || 0);
		const margin = inDollars ? Number(x.maxCallDollars) || 0 : x.maxCall;
		if (x.ceiling && own > x.ceiling + margin) trips.push(`the ${inDollars ? 'dollar' : 'token'} ceiling did not hold for ${x.role}: ${inDollars ? usd(own) : n(own)} against ${inDollars ? usd(x.ceiling) : n(x.ceiling)} (${x.stopped ? 'the hook stopped it too late' : 'the hook is missing or did not fire'})`);
	}
	// K182: the sweep's whole spend in dollars, against the p95 a role of past sweeps spent x this sweep's roles: the
	// dollar watch the token ceiling claimed to be. A bigger change adds roles, so the bound grows with it in a line.
	const pastDollars = s.log.filter((e) => e.kind === 'outcome' && Array.isArray(e.roles)).flatMap((e) => e.roles).filter((r) => r && r.split && Number(r.calls) > 0).slice(-CEILING_ROLES).map((r) => dollars(r.split, r.model));
	const sweepDollars = per.reduce((t, x) => t + (Number(x.dollars) || 0), 0);
	if (pastDollars.length >= CEILING_MIN && sweepDollars > nearestRank(pastDollars, CONTENT_PCT) * per.length) warns.push(`the sweep spent ${usd(sweepDollars)}, over ${per.length} roles x the p95 a past role spent (${usd(nearestRank(pastDollars, CONTENT_PCT))})`);
	// K151 (build 20): the call-cap meter lets a call through when it cannot read the transcript, and logs why. Each such
	// line for one of this sweep's reviewers keeps auto-approval paused and names the role: a silent meter is a gap.
	let opens = [];
	try { opens = fs.readFileSync(path.join(path.dirname(LOG), 'kit-guard-open.log'), 'utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.hook === 'call-cap'); } catch { /* none */ }
	for (const x of per) {
		const o = opens.filter((e) => String(e.agent).toLowerCase() === String(x.agent).toLowerCase());
		if (o.length) trips.push(`the call-cap meter let ${o.length} call(s) of ${x.role} through unread (${[...new Set(o.map((e) => e.cause))].join(', ')})`);
	}
	// Past the cap's own stop (one call over is the hook's margin): the hook is missing or did not hold. Without a
	// baseline the whole-sweep trip covers it and this is a note; under the bound nothing else would, so it trips (the
	// 1.23.0 sweep).
	for (const x of per) {
		const calls = x.calls - (x.crashedCalls || 0);
		const said = `${x.role} ran ${calls} calls against its cap of ${x.cap}: no call-cap hook held it`;
		if (x.cap && calls > x.cap + 1) { if (bounded) trips.push(said); else console.log(`    ${said}.`); }
	}
	if (bounded) {
		const stopped = per.filter((x) => x.stopped).length;
		if (stopped > STOPPED_SHARE * per.length) warns.push(`${stopped} of ${per.length} roles stopped at their ${inDollars ? 'dollar' : 'token'} ceiling (the work outgrew it)`);
		const firsts = past.filter((r) => Number(r.firstCall) > 0).map((r) => Number(r.firstCall));
		const start = median(per.map((x) => x.firstCall));
		if (firsts.length >= CEILING_MIN && start > START_DRIFT * median(firsts)) warns.push(`the starting context (${n(start)}) is ${Math.round((start / median(firsts) - 1) * 100)}% over its median of ${n(median(firsts))} (rules or tools grew)`);
		const content = median(per.map((x) => x.tokens / x.calls));
		const p95 = nearestRank(past.map((r) => Number(r.tokens) / Number(r.calls)), CONTENT_PCT);
		if (content > p95) warns.push(`content per call (${n(content)}) is over its p95 of ${n(p95)} (a new kind of work)`);
		const rewrites = per.reduce((t, x) => t + (x.rewrites || 0), 0);
		if (rewrites >= REWRITES_TRIP) warns.push(`${rewrites} cache re-writes after the first call (the cache expired between calls)`);
	}
	if (nums.findings > 0 && nums.duplicates * 3 >= nums.findings) warns.push(`${nums.duplicates} of ${nums.findings} findings repeated between roles`);
	// The reviewer model rule rests on the model a role names. A role that recorded no model cannot be read, so it
	// pauses and is logged; a role on another model is the lead's to rerun: printed, never a pause (K377 S4).
	// A mismatch is a warning row that keeps the sweep out of the clean run (S5F1); it is not a pause.
	const mismatches = [];
	per.forEach((x, i) => {
		// The model the decision cleared, so an edit to the contract after it hides nothing.
		const named = (decision.models || [])[i] ?? (roles[i] ? roleModel(roles[i]) : null);
		if (!named) return;
		if (!x.model) {
			trips.push(`${x.role} ran on no recorded model; the contract named ${named}`);
			guardRow(`no recorded model for ${x.role} in sweep ${decision.hash}`);
			return;
		}
		const [wanted, ran] = [modelKey(named), modelKey(x.model)];
		if (!wanted || !ran || wanted !== ran) {
			console.log(`    rerun ${x.role} on ${named}: it ran on ${x.model}, not the model the contract named. The lead reruns it; this is no pause.`);
			mismatches.push(`${x.role} ran on ${x.model}, not the model the contract named (${named}); the lead reruns it`);
		}
	});
	for (const t of trips) write({ kind: 'pause', reason: t });
	for (const w of warns) write({ kind: 'warning', contract: contractFile, hash: decision.hash, reason: w });
	for (const m of mismatches) write({ kind: 'warning', contract: contractFile, hash: decision.hash, reason: m, mismatch: true });
	for (const id of alive) console.log(`    ${id} wrote after its retry was logged: it was not dead, so its role had two reviewers. Its spend so far is counted.`);
	console.log(trips.length ? `Outcome logged; auto-approval paused: ${trips.join('; ')}` : `Outcome logged: ${nums.tokens.toLocaleString('en-US')} processed tokens over ${per.length} role(s).`);
	for (const w of warns) console.log(`    Warning, no pause: ${w}`);
	if (trips.length) {
		const f = triage('auto-approval paused after a sweep\'s outcome', trips, [
			`tokens ${nums.tokens} of the budget ${decision.budget} (the trip is ${OVERRUN}x)`,
			...per.map((x) => `${x.role} (${x.kind}, ${x.model}): ${x.tokens} processed tokens`),
			`findings ${nums.findings}, real ${nums.real}, repeated between roles ${nums.duplicates}`,
		]);
		console.log(`    Triage report for the owner: ${f}`);
	}
	return 0;
}

// K377 S1-S3: the run of clean sweeps at the end of the log. A sweep is clean when no pause came before the next sweep and
// no reviewer stopped under 80% of its ceiling, read in the role's own ceiling unit (its row's, else the decision line's).
// A pause resets the run whatever its chain link says, and so does any warning and any fence expansion; decisions and resumes do not; an outcome with no roles
// (none ran) or closed by the owner is skipped; a line nobody can read ends the run and gets one row in the guard log.
const PROVEN_RUN = 5;
// O3: the times of the fence expansions in the event log (<git common>/kit-events.jsonl), oldest first. Each is a drift in
// how the build was run, so the run of clean sweeps starts again after it. A line that does not read is not an expansion.
function fenceExpansions() {
	if (!LOG) return [];
	let text = '';
	try { text = fs.readFileSync(path.join(path.dirname(LOG), 'kit-events.jsonl'), 'utf8'); } catch { return []; }
	return text.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } })
		.filter((e) => e && typeof e === 'object' && e.kind === 'fence-expand').map((e) => Date.parse(e.at)).filter(Number.isFinite).sort((a, b) => a - b);
}
function cleanRun() {
	let run = 0, unit = 'tokens';
	const lines = rawLines();
	const expansions = fenceExpansions();
	let next = 0;
	lines.forEach((l, i) => {
		let e;
		try { e = JSON.parse(l); } catch { e = null; }
		// The events and the log are two records of one timeline: each expansion that came before this line ends the run first.
		const at = e && typeof e === 'object' ? Date.parse(e.time) : NaN;
		while (next < expansions.length && Number.isFinite(at) && expansions[next] < at) { run = 0; next++; }
		if (!e || typeof e !== 'object' || Array.isArray(e)) {
			run = 0;
			const cause = `log line ${i + 1} is unreadable: the clean-sweep count ends there`;
			if (GUARD_LOG) {
				let known = false;
				try { known = fs.readFileSync(GUARD_LOG, 'utf8').split('\n').some((x) => { try { return JSON.parse(x).cause === cause; } catch { return false; } }); } catch { /* no log yet */ }
				if (!known) { try { fs.appendFileSync(GUARD_LOG, JSON.stringify({ at: new Date().toISOString(), hook: 'approve.mjs', cause }) + '\n'); } catch { /* the count stands */ } }
			}
			return;
		}
		// A line whose chain link is wrong was changed by hand, or a line before it was removed: the run ends at that line,
		// and a decision line that cannot be trusted leaves its ceiling unit unknown until the next intact decision line.
		if (e.prev !== (i ? sha(lines[i - 1]) : '')) { run = 0; if (e.kind === 'decision') unit = 'unknown'; return; }
		if (e.kind === 'decision') unit = e.ceilingUnit === 'dollars' ? 'dollars' : 'tokens';
		else if (e.kind === 'pause') run = 0;
		// Any warning ends the run (O3): a drift warning or a reviewer on another model than the contract named (S5F1) means
		// the sweeps before it were not run the way the next one will be.
		else if (e.kind === 'warning') run = 0;
		else if (e.kind === 'outcome' && Array.isArray(e.roles) && e.roles.length && !e.noneRan && !e.closedByOwner && !e.t3) {
			const low = e.roles.some((r) => {
				if (!r || !r.stopped) return false;
				// Under an unknown unit a role with no unit of its own cannot be read, so it is not clean.
				if (!r.ceilingUnit && unit === 'unknown') return true;
				const spent = (r.ceilingUnit || unit) === 'dollars' ? Number(r.dollars) : Number(r.tokens);
				const ceiling = Number(r.ceiling);
				return !(ceiling > 0 && spent * 5 >= ceiling * 4);
			});
			run = low ? 0 : run + 1;
		}
	});
	// Expansions after the last line end the run too.
	if (next < expansions.length) run = 0;
	return run;
}

function summary() {
	const s = state();
	const d = s.log.filter((e) => e.kind === 'decision');
	const o = s.log.filter((e) => e.kind === 'outcome');
	const sum = (k, list = o) => list.reduce((t, e) => t + (Number(e[k]) || 0), 0);
	// Before the meter a lead typed the tokens, so those outcomes do not compare with the rest.
	const metered = o.filter((e) => Array.isArray(e.roles));
	const typed = o.filter((e) => !Array.isArray(e.roles) && !e.noneRan && !e.closedByOwner).length;
	console.log(`approved: ${d.filter((e) => e.decision === 'approved').length}, sent to the owner: ${d.filter((e) => e.decision === 'owner').length}, sent back to fix: ${d.filter((e) => e.decision === 'fix').length}, refused: ${d.filter((e) => e.decision === 'refused').length}`);
	console.log(`outcomes: ${o.length}; tokens / budget: ${sum('budget', metered) ? (sum('tokens', metered) / sum('budget', metered)).toFixed(2) : 'n/a'}${typed ? ` (${typed} older hand-typed outcome${typed > 1 ? 's' : ''} left out)` : ''}; real findings: ${sum('real')} of ${sum('findings')} (from mid-model roles: ${sum('realMid')}); repeated: ${sum('duplicates')}; carried open: ${openCarries(s.log)}`);
	// Per role kind, the most one role spent and the calls it took: the data the growth figures are adjusted from.
	const kinds = {};
	for (const r of o.flatMap((e) => (Array.isArray(e.roles) ? e.roles : []))) {
		const k = (kinds[r.kind] ||= { n: 0, max: 0, calls: 0 });
		k.n++;
		if (r.tokens >= k.max) { k.max = r.tokens; k.calls = r.calls; }
	}
	const n = (x) => x.toLocaleString('en-US');
	if (Object.keys(kinds).length) console.log(`spend by role kind (processed tokens): ${Object.entries(kinds).map(([k, v]) => `${k} x${v.n}: up to ${n(v.max)}${v.calls ? ` over ${v.calls} calls` : ''}`).join('; ')}`);
	console.log(`escapes: ${s.log.filter((e) => e.kind === 'escape').length}; closed unmeasured by the owner: ${o.filter((e) => e.closedByOwner).length}`);
	console.log(`auto-approval: ${s.paused ? `off (${s.paused})` : 'on'}`);
	const run = cleanRun();
	console.log(`clean sweeps in a row: ${run}`);
	if (run >= PROVEN_RUN) console.log(`proven: ${PROVEN_RUN} clean sweeps in a row`);
	for (const e of s.log.filter((x) => x.kind === 'warning')) console.log(`warning ${path.basename(e.contract)} ${e.hash}: ${e.reason}`);
	if (s.paused) console.log(resumeHelp(s)[2].trim());
	return 0;
}

// K178: the real folder of the plugin this script runs from, when it is a whole, unchanged build and the script is its
// own copy; else null.
function verifiedPlugin() {
	const root = process.env.CLAUDE_PLUGIN_ROOT;
	if (!root) return null;
	try {
		if (fs.realpathSync.native(SELF) !== fs.realpathSync.native(path.join(root, 'skills', 'pre-pr-sweep', 'approve.mjs'))) return null;
		const build = JSON.parse(fs.readFileSync(path.join(root, 'kit-build.json'), 'utf8'));
		if (!build || build.name !== 'kit' || !['version', 'tag', 'commit'].every((k) => typeof build[k] === 'string' && build[k])) return null;
		const checked = createRequire(import.meta.url)(path.resolve(root, 'launch.cjs')).checkManifest(path.resolve(root));
		return checked.changed.length === 0 ? fs.realpathSync.native(root) : null;
	} catch { return null; }
}

// Spends one attestation the plugin's PreToolUse hook wrote for this plugin in one git common folder, by the wx write
// of <id>.spent. The attestation stays in place, so the hook cannot write the same id again.
function spendAttestation(pluginRoot, commonDir = LOG ? path.dirname(LOG) : '') {
	if (!commonDir) return false;
	const dir = path.join(commonDir, 'kit-plugin-attest');
	const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
	let names = [];
	try {
		if (hasLink(dir) || !fs.lstatSync(dir).isDirectory()) return false;
		if (fold(fs.realpathSync.native(dir)) !== fold(path.join(fs.realpathSync.native(path.dirname(dir)), path.basename(dir)))) return false;
		names = fs.readdirSync(dir).sort();
	} catch { return false; }
	for (const name of names) {
		const m = /^([A-Za-z0-9][A-Za-z0-9_-]{3,127})\.json$/.exec(name);
		if (!m) continue;
		const file = path.join(dir, name);
		const spent = path.join(dir, `${m[1]}.spent`);
		try {
			if (hasLink(file) || hasLink(spent) || !fs.lstatSync(file).isFile() || fs.existsSync(spent)) continue;
			const a = JSON.parse(fs.readFileSync(file, 'utf8'));
			if (!a || a.id !== m[1] || a.script !== 'approve.mjs' || typeof a.root !== 'string' || fold(a.root) !== fold(pluginRoot)) continue;
			fs.writeFileSync(spent, '', { flag: 'wx' });
			return true;
		} catch { /* unreadable, or another call spent it first: the next one */ }
	}
	return false;
}

// Why this call may not run in the cloud, or ''. K283: either worker variable marks a cloud worker, whatever the
// remote marker says; a plain CI environment is neither a worker nor a cloud session.
function cloudRefusal(attested) {
	const onPc = 'sweeps run on the owner\'s PC, where the hooks hold each reviewer. A cloud thread runs the worker jobs only (tests, builds, gate checks, research, read-only review). Nothing logged.';
	if (process.env.KIT_WORKER_JOB || process.env.KIT_WORKER_TREE) return `Refused: a cloud worker runs no sweep: ${onPc}`;
	if (process.env.CLAUDE_CODE_REMOTE !== 'true' && !(process.env.CLAUDE_SESSION_INGRESS_TOKEN_FILE || '').trim()) return '';
	// E24 C: a cloud thread loads no repo hooks, so only the verified plugin's hook-attested call runs there.
	if (['--resume', '--owner-yes', '--escape'].some(has)) {
		return `Refused: --resume, --owner-yes and --escape are the owner's acts, and ${onPc}`;
	}
	return attested ? '' : `Refused: in the cloud only a verified kit plugin's approve.mjs runs, once for each call its hook attested; otherwise ${onPc}`;
}

function main() {
	const attestedPlugin = verifiedPlugin();
	// The hook writes under the repo the call runs in, while LOG is the contract's repo. When they differ, or there is no
	// LOG, the cwd's attestation is used up here and its answer dropped: it never attests this call.
	if (attestedPlugin) {
		const here = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
		const cwdCommon = here.status === 0 ? here.stdout.trim() : '';
		if (cwdCommon && (!LOG || path.resolve(cwdCommon) !== path.resolve(path.dirname(LOG)))) spendAttestation(attestedPlugin, cwdCommon);
	}
	if (!LOG) { console.log('ASK THE OWNER - not inside a git repository, so there is no approval log.'); return 1; }
	// Every attested call uses its attestation up first, whatever it goes on to do (a refusal and a read-only call too),
	// so none is left for a later call no hook saw.
	const attested = attestedPlugin ? spendAttestation(attestedPlugin) : false;
	if (has('--summary')) return summary();
	// A read-only check the lead runs before it hands the owner a command: does this session hold the owner's Yes to the
	// act? It logs nothing and uses no tap.
	if (has('--tap')) {
		const act = String(opt('--tap') || '').trim();
		if (!act) { console.log('Name the act: --tap "sweep resume <code>". Nothing logged.'); return 1; }
		const yes = sessionYesAny(act);
		const used = yes && tapUsed(state().log, yes.tap);
		if (yes) { console.log(`This session holds the owner's Yes to \`${act}\` at ${new Date(yes.at).toISOString()}${used ? ', already used: one answer is for one ask' : ''}. Nothing logged.`); return used ? 1 : 0; }
		console.log(`No Yes from the owner to \`${act}\` in this session.${unquotedNote(act, 0)} Nothing logged.`);
		return 1;
	}
	const held = cloudRefusal(attested);
	if (held) { console.log(held); return 1; }
	if (has('--resume')) {
		const s = state();
		if (!s.paused) { console.log('Auto-approval is not paused; nothing to resume. Nothing logged.'); return 1; }
		// The owner's tap on this pause's act, after the pause.
		const act = `sweep resume ${pauseCode(s)}`;
		// No recorded pause point: no Yes can be read against it, so nothing resumes (logged).
		// A pause line written after a break's row is the later point: a Yes before it would write a resume that never holds.
		const pause = pauseBetween(s.log, s.lastResume, s.log.length);
		const pauseTime = pause >= 0 ? Date.parse(s.log[pause].time) : 0;
		if (!Number.isFinite(Date.parse(s.pausedAt)) || !Number.isFinite(pauseTime)) { logOpen('--resume: the pause has no recorded time'); console.log(`Refused: the pause has no recorded time, so no Yes can be read against it. Nothing logged. ${popUpHow(act)[0].toUpperCase()}${popUpHow(act).slice(1)} after the pause is logged again.`); return 1; }
		const since = Math.max(Date.parse(s.pausedAt), pauseTime);
		const yes = sessionYesAny(act, { since });
		if (!yes) { refusedBlind('--resume'); console.log(`Refused: this session holds no Yes from the owner to \`${act}\` since the pause.${unquotedNote(act, Date.parse(s.pausedAt))} Only the owner resumes: ${popUpHow(act)}; after their Yes, run this again. Nothing logged.`); return 1; }
		if (tapUsed(s.log, yes.tap)) { console.log('Refused: that Yes already answered; one answer is for one pause. Nothing logged.'); return 1; }
		// A resume saved through a link or hardlink would never hold, so neither log gets a resume line.
		const store = resumeStorePath();
		const storeSafe = checkApprovalFileSafety(store, { allowMissing: true });
		if (!storeSafe.ok) { logOpen(`--resume: ${storeSafe.error}`); console.log(`Refused: the resume store ${store} failed safety check (${storeSafe.error}), so the resume cannot be saved. Nothing resumed: remove the link, then run this again.`); return 1; }
		const yesAt = new Date(yes.at).toISOString();
		write({ kind: 'resume', proof: 'popup', tap: yes.tap, at: yesAt });
		const roots = [...new Set([...repoRoots(), ...worktreeRoots()])];
		const ownKeys = keysOf(roots, false);
		const wideKeys = keysOf(roots, true);
		fs.appendFileSync(GUARD_LOG, JSON.stringify({ at: new Date().toISOString(), hook: 'approve', kind: 'resume', tap: yes.tap, yesAt, ownKeys }) + '\n');
		fs.mkdirSync(path.dirname(store), { recursive: true });
		fs.appendFileSync(store, JSON.stringify({ tap: yes.tap, act, at: yesAt, ownKeys, wideKeys }) + '\n');
		console.log('Auto-approval resumed on the owner\'s Yes.');
		return 0;
	}
	if (!contractFile) { console.log('Usage: node approve.mjs <contract.json> [--outcome ... | --escape "<note>"] [--base <ref>]'); return 2; }
	if (has('--escape')) {
		write({ kind: 'escape', contract: contractFile, note: opt('--escape') });
		const reason = `a bug escaped a passed sweep: ${opt('--escape')}`;
		write({ kind: 'pause', reason });
		console.log('Escape logged; auto-approval paused for the owner.');
		console.log(`    Triage report for the owner: ${triage('a bug escaped a passed sweep', [reason], [`escapes logged so far: ${state().log.filter((e) => e.kind === 'escape').length}`])}`);
		return 0;
	}
	const emitStage = (stage, rc) => {
		if (!appendEventBestEffort || !LOG) return rc;
		const b = git('symbolic-ref', '--short', 'HEAD');
		const raw = b.status === 0 ? b.stdout.trim() : 'build';
		const buildKey = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '') || 'build';
		appendEventBestEffort(path.dirname(LOG), { kind: 'build-stage', buildKey, stage, src: 'sweep', detail: rc === 0 ? 'pass' : 'hold' });
		return rc;
	};
	if (has('--owner-yes')) return emitStage('sweep-owner-yes', ownerYes());
	if (has('--retry')) return retry();
	if (has('--outcome')) return emitStage('sweep-outcome', outcome());
	return emitStage('sweep', decide());
}

// Run as a command, never when a test or another script imports the checks above: an import must not run main() or set the exit code.
const runDirectly = () => {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF);
	} catch {
		return false;
	}
};
if (runDirectly()) process.exitCode = main();
