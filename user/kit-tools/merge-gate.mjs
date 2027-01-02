#!/usr/bin/env node
// The merge gate (rule:standing-grants; workbench M18, E12 option B). Arms GitHub auto-merge on one PR only when
// fixed checks pass, so a green PR merges itself and anything else stops with a triage report. It lives in the Claude
// config folder, outside every repo, so no branch can edit the gate that judges it. The owner's grant is allow
// rules in their own settings for this script's arm, disarm and autofix; without them each still asks.
//
// Every check must pass, or nothing is armed:
//   1. the kill switch `autonomy-off` is absent from the Claude config folder
//   2. the PR is open, not a draft, and comes from a branch of this repo, and the working copy is at its head
//      (a repo read that is not the PR's repo on the PR's host stops the run, and so does a base that is not GitHub's)
//   3. the repo allows auto-merge and deletes a branch on merge (rule:first-push-gate)
//   4. the base branch requires at least one status check, and no check on the PR is failing now
//   5. the diff touches no gate, grant or loaded-rule path (PROTECTED, and the kit's own source paths in that repo)
//   6. a sweep report for the branch names a Covers commit at or before the head; only VERSION and CHANGELOG.md
//      changed after it; the approval log shows that commit cleared at the report's tier with reviewers run; the
//      report holds no owner acceptance; and the installed sweep audit passes it
//   7. the live PR body passes the PR-body audit of the base branch, else of the installed user layer (never the
//      project's own folder), with no audit setting the base does not hold
//   8. no report on the branch leaves a finding OPEN on a file the PR changes; the branch merges nothing but its base;
//      every row of kit-red-runs.jsonl in the common git folder is signed with the project's proof key; and where the
//      base has scripts/test-integrity.mjs, the base's own copy passes the branch
//   9. (#217 Track B, #214 D4) the diff is none of: empty, unknown folder, UI or image, gate or protected file, manifest or lockfile,
//      loaded rule file, Step 6 record; the base branch's last CI run is green; a kit-source release (VERSION) carries the K198
//      receipt and a closeout record unless the owner put the owner-approved label on it. Each is a hard NO GO in three lines
//      (WHY, FIX, SCOPE). The only rollback is the base kit.config.json (rollbackLatchPath stays null); no agent-writable latch.
// A sweep record a draft still lacks is returned as owed, not as a fault; either one is a NO GO.
// A check stops only what is true when it runs: a check that fails later, or a kill switch set later, does not reach an
// armed PR. `disarm` does, and it needs no check.
//
// Limits, named rather than closed (1.21.0 handoff items 4, 6, 13 and 19):
//   - Any session of the same user can append to the approval log; check 6 trusts its lines. The log is a record of
//     the sweep tools, not a signature.
//   - The pre-push hold follows the armed sha in this clone. A push from another clone, or from GitHub's web editor,
//     moves the head past it, and GitHub keeps auto-merge on after a writer's push.
//   - A check that starts after arming, and is not required, does not hold the merge: GitHub reads a running optional
//     check as mergeable. Check 4 stops arming while one runs; what starts later is not proved on GitHub yet.
//   - autofix pushes for the owner's or their review tool's comments by rule; the gate binds no comment author.
// GO: `gh pr merge <n> --auto --squash --match-head-commit <sha>`, read back, and one line in kit-merge-gate.log in the common git folder.
// NO GO: <git dir>/kit-merge-gate-triage.md says what failed; exit 1.
//
// `live` reads a body as published and audits it (rule:post-merge-check, I21): a PR body with the base's PR-body audit,
// a release body with the installed release-notes audit.
//
// Usage (from the repo, on the PR's branch):
//   node merge-gate.mjs arm <pr>          check, then arm on GO
//   node merge-gate.mjs check <pr>        the same checks, never arms
//   node merge-gate.mjs disarm <pr>       turn auto-merge off on an armed PR
//   node merge-gate.mjs autofix <pr>      make one auto-fix push and log it, disarming first
//   node merge-gate.mjs live pr <n>       audit the live PR body
//   node merge-gate.mjs live release <tag>  audit the live release body
//   node merge-gate.mjs status            the kill switch, and each PR still armed in this repo's log
// Exit 0 = GO / clean; 1 = NO GO / faults; 2 = usage.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from './kit-temp.cjs';

// A gate copied alone (the sweep tests copy merge-gate.mjs + kit-temp.cjs only) must run, so this list is local, not
// imported. Keep it equal to closeout.mjs RECORD_PATHS (a test holds the two together).
export const RECORD_PATHS = (version) => [`docs/builds/${version}.closeout.json`, `docs/builds/${version}.json`, `docs/builds/${version}.cifix.jsonl`, `docs/builds/${version}.cutover.json`, 'docs/ledger/runs.jsonl', 'docs/ledger/findings.jsonl', 'docs/ledger/asks.jsonl', 'docs/ledger/findings.jsonl.archive.json', 'docs/ledger/asks.jsonl.archive.json', 'docs/ledger/archive/findings.jsonl.gz', 'docs/ledger/archive/asks.jsonl.gz', 'docs/rule-map.json', '.kit/project-map.json', 'CHANGELOG.md', 'VERSION'];

// Loaded when it is there: a gate copied without it still runs, and refuses any red run it cannot check.
let contracts = null;
try { contracts = await import('./contracts.mjs'); } catch { /* redRunFaults names the gap */ }
// Intake #182: pre-Push #2 CI-fix parity gates (M1..M8); fail closed when absent during pre-Push #2.
let ciFixGates = null;
try { ciFixGates = await import('./ci-fix-gates.mjs'); } catch { /* prePush2GateCheck fails closed when absent */ }

// EVT-0404 T2: agent-writable sticky rollback latch is removed; only owner-committed base config rollback is honored.
export const MERGE_GATE_ROLLBACK_CONFIG = Object.freeze({
	rollbackLatchPath: null,
	envBypassAllowed: false,
});
const DEFAULT_BASE_REFS = Object.freeze([
	'refs/remotes/origin/HEAD',
	'refs/remotes/origin/main',
	'refs/remotes/origin/master',
	'refs/heads/main',
	'refs/heads/master',
]);
const SAFE_GIT_REF = /^(?!-)[A-Za-z0-9._/@^~+-]{1,160}$/;

function logMergeGateFault(cwd, gate, cause, run = realRun) {
	if (ciFixGates && typeof ciFixGates.logGateFault === 'function') {
		return ciFixGates.logGateFault(cwd, gate, cause);
	}
	try {
		const common = run('git', [...NO_HOOKS, 'rev-parse', '--path-format=absolute', '--git-common-dir'], cwd).stdout.trim();
		if (!common) return false;
		const logFile = path.join(path.resolve(common), 'kit-guard-open.log');
		const st = fs.lstatSync(logFile, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) return false;
		const row = JSON.stringify({
			at: new Date().toISOString(),
			hook: 'merge-gate',
			gate: String(gate || 'EVT-0404'),
			cause: String(cause || 'unknown').replace(/[^\x20-\x7e]/g, '?').slice(0, 240),
		});
		fs.appendFileSync(logFile, `${row}\n`, 'utf8');
		return true;
	} catch {
		return false;
	}
}

function resolveTrustedBaseCommit({ cwd, baseRef = null, run = realRun }) {
	const git = (...a) => run('git', [...NO_HOOKS, ...a], cwd);
	const candidates = baseRef ? [baseRef] : DEFAULT_BASE_REFS;
	for (const ref of candidates) {
		if (typeof ref !== 'string' || !SAFE_GIT_REF.test(ref)) continue;
		const r = git('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`);
		if (r.status === 0 && SHA.test(r.stdout.trim())) return r.stdout.trim();
	}
	return null;
}

function hasNonNullLatchField(obj) {
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
	if (Object.hasOwn(obj, 'rollbackLatchPath') && obj.rollbackLatchPath !== null) return true;
	for (const key of ['mergeGate', 'evt0404', 'ciFixGates', 'testRun']) {
		const sub = obj[key];
		if (sub && typeof sub === 'object' && !Array.isArray(sub) && Object.hasOwn(sub, 'rollbackLatchPath') && sub.rollbackLatchPath !== null) {
			return true;
		}
	}
	return false;
}

/**
 * EVT-0404 T2: read owner-only rollback configuration strictly from committed base kit.config.json via
 * --no-replace-objects. Agent-writable latch files and local env overrides are never honored.
 */
export function readOwnerMergeGateRollbackConfig({ cwd, baseRef = null, run = realRun } = {}) {
	const baseSha = resolveTrustedBaseCommit({ cwd, baseRef, run });
	if (!baseSha) {
		return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha: null };
	}
	const git = (...a) => run('git', [...NO_HOOKS, ...a], cwd);
	const exists = git('cat-file', '-e', `${baseSha}:kit.config.json`);
	if (exists.status !== 0) {
		return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha };
	}
	const shown = git('show', '--end-of-options', `${baseSha}:kit.config.json`);
	if (shown.status !== 0) {
		const error = `EVT-0404: unreadable kit.config.json at trusted base ${baseSha.slice(0, 12)}`;
		logMergeGateFault(cwd, 'EVT-0404', error, run);
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error, baseSha };
	}
	let parsed;
	try {
		parsed = JSON.parse(shown.stdout);
	} catch {
		const error = `EVT-0404: corrupt JSON in kit.config.json at trusted base ${baseSha.slice(0, 12)}`;
		logMergeGateFault(cwd, 'EVT-0404', error, run);
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error, baseSha };
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		const error = `EVT-0404: invalid kit.config.json root object at trusted base ${baseSha.slice(0, 12)}`;
		logMergeGateFault(cwd, 'EVT-0404', error, run);
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error, baseSha };
	}
	if (hasNonNullLatchField(parsed)) {
		const error = `EVT-0404: non-null rollbackLatchPath rejected in ${baseSha.slice(0, 12)}:kit.config.json (owner-only config rollback required)`;
		logMergeGateFault(cwd, 'EVT-0404', error, run);
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error, baseSha };
	}
	const disabled = parsed.ciFixGates === 'off'
		|| (parsed.mergeGate && typeof parsed.mergeGate === 'object' && parsed.mergeGate.ciFixGates === 'off')
		|| (parsed.evt0404 && typeof parsed.evt0404 === 'object' && parsed.evt0404.mode === 'off');
	if (disabled) {
		logMergeGateFault(cwd, 'EVT-0404', `DISABLED_BY_CONFIG: owner rollback in ${baseSha.slice(0, 12)}:kit.config.json`, run);
	}
	return {
		ok: true,
		disabled: Boolean(disabled),
		rollbackLatchPath: null,
		envBypassAllowed: false,
		source: `${baseSha.slice(0, 12)}:kit.config.json`,
		baseSha,
	};
}

/**
 * Intake #182 pre-Push #2 parity gate check invoking ci-fix-gates.mjs (M1, M3, M4, M4b, M5, M6, M8).
 * Fails closed and logs faults on missing/invalid M4b or M8 receipt, twin drift, diff lint, protected hits,
 * or corrupt/non-null rollbackLatchPath base config. Deterministic and repeatable on identical state.
 */
export function prePush2GateCheck({
	cwd,
	baseSha = null,
	m5BaseSha = null,
	headRef = 'HEAD',
	receipt = null,
	receiptPath = null,
	key = null,
	changedFiles = null,
	runM4 = false,
	testCheckPath = null,
	consumeM8Nonce = false,
	nowMs = Date.now(),
	run = realRun,
} = {}) {
	const root = path.resolve(cwd);
	if (!ciFixGates) {
		const msg = 'pre-Push #2 blocked: ci-fix-gates.mjs is not beside merge-gate.mjs';
		logMergeGateFault(root, 'M4b', msg, run);
		return { ok: false, skipped: false, faults: [msg], gates: {}, rollbackLatchPath: null, envBypassAllowed: false, baseSha: null };
	}
	if (typeof baseSha !== 'string' || !SHA.test(baseSha)) {
		const msg = 'pre-Push #2 blocked: explicit 40-hex pinned baseSha is required (local base-ref fallback is forbidden)';
		logMergeGateFault(root, 'M4b', msg, run);
		return { ok: false, skipped: false, faults: [msg], gates: {}, rollbackLatchPath: null, envBypassAllowed: false, baseSha: null };
	}
	const cfg = readOwnerMergeGateRollbackConfig({ cwd: root, baseRef: baseSha, run });
	if (!cfg.ok) {
		return { ok: false, skipped: false, faults: [cfg.error], gates: {}, rollbackLatchPath: null, envBypassAllowed: false, baseSha: cfg.baseSha };
	}
	if (cfg.disabled) {
		return { ok: true, skipped: true, faults: [], gates: {}, rollbackLatchPath: null, envBypassAllowed: false, baseSha: cfg.baseSha };
	}
	const effectiveBase = cfg.baseSha;
	if (!effectiveBase || !SHA.test(effectiveBase)) {
		const msg = 'pre-Push #2 blocked: pinned baseSha does not resolve to a valid commit for ci-fix-gates';
		logMergeGateFault(root, 'M4b', msg, run);
		return { ok: false, skipped: false, faults: [msg], gates: {}, rollbackLatchPath: null, envBypassAllowed: false, baseSha: null };
	}

	const m1 = ciFixGates.checkM1Twins(root);
	const m3 = ciFixGates.checkM3DiffLint(root, { baseSha: effectiveBase, headRef, files: changedFiles });
	const m4 = runM4
		? ciFixGates.runM4A1Only(root, { baseSha: effectiveBase, testCheckPath })
		: { ok: true, gate: 'M4', skipped: true, code: 'DELEGATED_TO_M4B' };
	const m4b = ciFixGates.checkM4bPrePushParity(root, { baseSha: effectiveBase, headRef, receipt, receiptPath, key, nowMs, log: true });
	const m8 = ciFixGates.checkM8CloseoutGate(root, { baseSha: effectiveBase, headRef, changedFiles, receipt, receiptPath, key, consumeNonce: consumeM8Nonce, nowMs, log: true });

	let filesForM5 = changedFiles;
	if (!Array.isArray(filesForM5)) {
		let m5Range = `${effectiveBase}...${headRef}`;
		if (m5BaseSha !== null && m5BaseSha !== undefined) {
			if (typeof m5BaseSha !== 'string' || !SHA.test(m5BaseSha)) {
				const msg = 'M5: explicit 40-hex m5BaseSha is required when scoping autofix delta';
				logMergeGateFault(root, 'M5', msg, run);
				return {
					ok: false,
					skipped: false,
					faults: [msg],
					gates: { M1: m1, M3: m3, M4: m4, M4b: m4b, M5: { ok: false, gate: 'M5', protectedHits: [], error: msg }, M6: { ok: false, gate: 'M6', rollbackLatchPath: null }, M8: m8 },
					rollbackLatchPath: null,
					envBypassAllowed: false,
					baseSha: effectiveBase,
				};
			}
			const m5Check = run('git', [...NO_HOOKS, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${m5BaseSha}^{commit}`], root);
			if (m5Check.status !== 0 || !SHA.test(m5Check.stdout.trim())) {
				const msg = `M5: unreadable m5BaseSha commit ${m5BaseSha}`;
				logMergeGateFault(root, 'M5', msg, run);
				return {
					ok: false,
					skipped: false,
					faults: [msg],
					gates: { M1: m1, M3: m3, M4: m4, M4b: m4b, M5: { ok: false, gate: 'M5', protectedHits: [], error: msg }, M6: { ok: false, gate: 'M6', rollbackLatchPath: null }, M8: m8 },
					rollbackLatchPath: null,
					envBypassAllowed: false,
					baseSha: effectiveBase,
				};
			}
			m5Range = `${m5Check.stdout.trim()}..${headRef}`;
		}
		const df = run('git', [...NO_HOOKS, 'diff', '--name-only', '--no-renames', m5Range], root);
		if (df.status !== 0) {
			const msg = 'M5: git diff failed while classifying changed files for pre-Push #2';
			logMergeGateFault(root, 'M5', msg, run);
			return {
				ok: false,
				skipped: false,
				faults: [msg],
				gates: { M1: m1, M3: m3, M4: m4, M4b: m4b, M5: { ok: false, gate: 'M5', protectedHits: [], error: msg }, M6: { ok: false, gate: 'M6', rollbackLatchPath: null }, M8: m8 },
				rollbackLatchPath: null,
				envBypassAllowed: false,
				baseSha: effectiveBase,
			};
		}
		filesForM5 = df.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
	}
	const m5 = ciFixGates.checkM5ProtectedFiles(filesForM5);

	const hmacRequired = !m4b.skipped || !m8.skipped;
	const hasKey = Boolean(key || ciFixGates.readHmacKey(root));
	const m6Ok = !hmacRequired || (hasKey && m4b.code !== 'MISSING_HMAC_KEY' && m8.code !== 'MISSING_HMAC_KEY');
	const m6 = {
		ok: m6Ok,
		gate: 'M6',
		skipped: !hmacRequired,
		keyPresent: hasKey,
		rollbackLatchPath: null,
		errors: m6Ok ? [] : ['pinned hmac.key is missing or unsafe'],
	};

	const faults = [];
	if (!m1.ok) {
		const detail = `M1 twin drift: ${[...m1.drifted, ...m1.errors].join('; ')}`;
		logMergeGateFault(root, 'M1', detail, run);
		faults.push(detail);
	}
	if (!m3.ok) {
		const detail = `M3 diff lint failed: ${(m3.findings || []).map((f) => `${f.file}:${f.line} ${f.rule}`).join('; ')}`;
		logMergeGateFault(root, 'M3', detail, run);
		faults.push(detail);
	}
	if (!m4.ok) {
		const detail = `M4 isolated A1 check failed: ${m4.error || `exit ${m4.exitCode}`}`;
		logMergeGateFault(root, 'M4', detail, run);
		faults.push(detail);
	}
	if (!m4b.ok) {
		faults.push(`M4b pre-push parity failed (${m4b.code}): ${(m4b.errors || []).join('; ')}`);
	}
	if (!m5.ok) {
		const detail = `M5 protected boundary files in autofix diff: ${m5.protectedHits.join(', ')}`;
		logMergeGateFault(root, 'M5', detail, run);
		faults.push(detail);
	}
	if (!m6.ok) {
		const detail = `M6 HMAC custody failed: ${m6.errors.join('; ')}`;
		logMergeGateFault(root, 'M6', detail, run);
		faults.push(detail);
	}
	if (!m8.ok) {
		faults.push(`M8 closeout gate failed (${m8.code}): ${(m8.errors || []).join('; ')}`);
	}

	return {
		ok: faults.length === 0,
		skipped: false,
		faults,
		gates: { M1: m1, M3: m3, M4: m4, M4b: m4b, M5: m5, M6: m6, M8: m8 },
		rollbackLatchPath: null,
		envBypassAllowed: false,
		baseSha: effectiveBase,
	};
}

// A change here is live the moment it merges, in this repo: workflows, the installed kit and its rules, the
// project's grant and gate settings, git hooks, and the loaded rule files.
// Case-blind: Windows folds case, so .GitHooks lands in the real folder.
// The folder's own name counts too: a link named .githooks lands git's hooks somewhere else.
export const PROTECTED = [/^\.github(\/|$)/i, /^\.kit(\/|$)/i, /^\.githooks(\/|$)/i, /(^|\/)\.claude(\/|$)/i, /^project\/\.claude(\/|$)/i, /^(AGENTS|CLAUDE|CLAUDE\.local)\.md$/i, /^standards\/project-adapter\.md$/i, /^docs\/untagged-allowlist\.json$/i];
// In the kit's own source the same things live here, and install carries them to every project: the owner's merge.
export const KIT_SOURCE_PROTECTED = [/^user\//i, /^project\//i, /^rules\//i, /^scripts\//i, /^tests\//i, /^kit\.config\.json$/i];
// git runs a repo's hooks on its own commands, and a branch can ship one under core.hooksPath. Replace refs and diff
// settings live in the repo too, and each can change what a commit or a diff reads as.
const NO_HOOKS = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'diff.ignoreSubmodules=none', '-c', 'diff.relative=false'];
// What may change after the swept commit: the release bump.
export const AFTER_SWEEP = ['VERSION', 'CHANGELOG.md', 'docs/ledger/runs.jsonl', 'docs/ledger/findings.jsonl', 'docs/ledger/asks.jsonl', 'docs/ledger/findings.jsonl.archive.json', 'docs/ledger/asks.jsonl.archive.json', 'docs/ledger/archive/findings.jsonl.gz', 'docs/ledger/archive/asks.jsonl.gz'];
const SHA = /^[0-9a-f]{40}$/;
// STALE: GitHub marks a result it no longer counts; it is not a pass.
const BAD_CHECK = /^(FAILURE|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED|STARTUP_FAILURE|STALE)$/;
// The kill switch by any spelling the owner may make (the build 13 sweep): Explorer's new text file hides ".txt".
const KILL = /^autonomy[-_ ]?off(\..*)?$/i;
const killed = (config) => { try { return fs.readdirSync(config).find((f) => KILL.test(f)) || null; } catch { return null; } };
const HOLD_LABEL = /^(do[- ]not[- ]merge|hold|wip)$/i;

// Programs Windows would start from the working folder, ahead of PATH, when a child calls them by bare name.
const ROOT_TOOL = /^(git|gh|node)\.(exe|com|bat|cmd)$/i;

/**
 * Where a program lives on PATH, never in or under the repo: on Windows a bare name is looked up in the working
 * folder first, so a branch could otherwise ship the gh or git that judges it.
 *
 * Args:
 *     name: the program's name, no extension
 *     cwd: the repo folder
 *     env: the environment holding PATH
 *
 * Returns:
 *     the full path, or null when PATH holds none outside the repo
 */
export function toolPath(name, cwd, env = process.env) {
	const repo = path.resolve(cwd);
	const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.com`] : [name];
	for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter)) {
		if (!path.isAbsolute(dir)) continue;
		const rel = path.relative(repo, dir);
		if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) continue;
		for (const n of names) if (fs.existsSync(path.join(dir, n))) return path.join(dir, n);
	}
	return null;
}

const realRun = (cmd, args, cwd, env) => {
	const exe = cmd === 'git' || cmd === 'gh' ? toolPath(cmd, cwd) : cmd;
	if (!exe) return { status: 127, stdout: '', stderr: `${cmd} is not on PATH outside this repo` };
	const r = spawnSync(exe, args, { cwd, encoding: 'utf8', shell: false, windowsHide: true, env: env ? { ...process.env, ...env } : process.env });
	return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
};

export const configDir = (env = process.env) => env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const json = (r) => { try { return r.status === 0 ? JSON.parse(r.stdout) : null; } catch { return null; } };

/**
 * Run every check for one PR.
 *
 * Args:
 *     pr: the PR number
 *     cwd: the repo folder
 *     config: the Claude config folder
 *     run: (cmd, args, cwd) => { status, stdout, stderr }; gh and git go through it
 *
 * Returns:
 *     { go, faults: [...], owed: [...], facts: { url, sha, base, head } }
 */
export function check(opts) {
	return { owed: [], ...judge(opts) };
}

// #217 Track B / #214 D4: the merge door reads the diff by kind, and a kind the owner merges by hand is a hard NO GO, never an ask.
// A denial is three lines, WHY / FIX / SCOPE (#214), so a reader sees the cause, the next step and how far the rule reaches.
const denial = (why, fix, scope) => `WHY: ${why}\n  FIX: ${fix}\n  SCOPE: ${scope}`;
const UI_FILE = /\.(tsx|jsx|vue|svelte|css|scss|sass|less|mdx|html?|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf)$/i;
const GATE_FILE = [/(^|\/)gate-lib\//i, /(^|\/)hub-gate\.mjs$/i, /(^|\/)rework95-scanners\.mjs$/i, /(^|\/)shadow-registry\.json$/i, /(^|\/)\.shadow-epoch\.json$/i, /^docs\/evals\//i, /(^|\/)kit\.config\.json$/i, /(^|\/)model-floors\.json$/i];
const MANIFEST_FILE = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|\.npmrc|\.yarnrc(\.yml)?|\.nvmrc|\.node-version|requirements[\w.-]*\.txt|poetry\.lock|Pipfile(\.lock)?|pyproject\.toml|Cargo\.(toml|lock)|go\.(mod|sum)|Gemfile(\.lock)?|composer\.(json|lock)|Dockerfile[\w.-]*)$/i;
const RULE_FILE = [/(^|\/)(AGENTS|CLAUDE[\w.-]*)\.md$/i, /(^|\/)standards\//i];
const STEP6_FILE = /(^|\/)(step-?6|pre-pr-step6)[\w.-]*$|\.step6\./i;
const SAFE_DIR = /^(docs|src|lib|app|tests?|reports|examples)\//i;
const normDiffPath = (f) => String(f).replace(/\\/g, '/').replace(/^(\.\/)+/, '');

/**
 * Sorts a PR's changed files by what the owner merges by hand.
 *
 * Args:
 *     files: the changed paths against the merge base
 *     opts: { kitSource } true when the base is the kit's own source, where the kit paths are protected too
 *
 * Returns:
 *     { go, stops: [{ file, kind }] } where kind is one of unreadable, empty, step6, gate, manifest, rules, ui, unknown. A diff with
 *     no files, or a path the classifier cannot place, stops: unknown is never safe.
 */
export function classifyDiff(files, { kitSource = false } = {}) {
	if (!Array.isArray(files)) return { go: false, stops: [{ file: '', kind: 'unreadable' }] };
	if (files.length === 0) return { go: false, stops: [{ file: '', kind: 'empty' }] };
	const guarded = kitSource ? [...PROTECTED, ...KIT_SOURCE_PROTECTED] : PROTECTED;
	const stops = [];
	for (const raw of files) {
		const f = normDiffPath(raw);
		let kind = null;
		if (!f) kind = 'unknown';
		else if (STEP6_FILE.test(f)) kind = 'step6';
		else if (RULE_FILE.some((re) => re.test(f))) kind = 'rules';
		else if (guarded.some((re) => re.test(f)) || GATE_FILE.some((re) => re.test(f))) kind = 'gate';
		else if (MANIFEST_FILE.test(f)) kind = 'manifest';
		else if (UI_FILE.test(f)) kind = 'ui';
		else if (!f.includes('/')) kind = f.startsWith('.') ? 'unknown' : null;
		else if (!SAFE_DIR.test(f)) kind = 'unknown';
		if (kind) stops.push({ file: f, kind });
	}
	return { go: stops.length === 0, stops };
}

const KIND_TEXT = {
	unreadable: ['git could not list what the PR changes', 'run the gate again once git can read the diff', 'every PR'],
	empty: ['the diff is empty, so there is nothing to judge', 'push the change, or close the PR', 'every PR'],
	step6: ['the diff touches a Step 6 record', 'Step 6 is the owner\'s: leave the merge to them', 'Step 6 records'],
	gate: ['the diff touches a gate, a grant or a protected file', 'leave the merge to the owner', 'gates, hooks, workflows, rule loaders, the kit source'],
	manifest: ['the diff touches a package manifest or lockfile', 'leave the merge to the owner: a new dependency is theirs to read', 'manifests and lockfiles'],
	rules: ['the diff touches a loaded rule file', 'leave the merge to the owner', 'AGENTS.md, CLAUDE*.md, standards/'],
	ui: ['the diff touches a screen, a style or an image', 'a visual change is locked from a rendered view by the owner, so the merge is theirs', 'UI and image files'],
	unknown: ['the diff touches a path the gate cannot place', 'leave the merge to the owner, or move the change into a known folder (docs, src, lib, app, tests)', 'unknown folders fail closed'],
};

/** The NO GO lines for a diff: one three-line denial per kind that stopped, naming up to 5 files. */
export function trackBFaults(files, opts = {}) {
	const r = classifyDiff(files, opts);
	if (r.go) return [];
	const byKind = new Map();
	for (const s of r.stops) byKind.set(s.kind, [...(byKind.get(s.kind) || []), s.file]);
	return [...byKind].map(([kind, list]) => {
		const [why, fix, scope] = KIND_TEXT[kind];
		const named = list.filter(Boolean).slice(0, 5).join(', ');
		return denial(named ? `${why}: ${named}` : why, fix, scope);
	});
}

/** The base branch's last finished push run: red (or unreadable) stops every merge, since a PR cannot prove itself on a broken base. */
export function redMainFaults({ gh, repoName, base }) {
	const r = gh('api', `repos/${repoName}/actions/runs?branch=${encodeURIComponent(base)}&event=push&status=completed&per_page=1`);
	const doc = r.status === 0 ? json(r) : null;
	if (!doc || !Array.isArray(doc.workflow_runs)) {
		return [denial(`gh could not read the last CI run on ${base}`, 'run the gate again once gh can read it', 'the base branch CI')];
	}
	const last = doc.workflow_runs[0];
	if (last && last.conclusion !== 'success') {
		return [denial(`the last CI run on ${base} is ${String(last.conclusion || 'unfinished').replace(/[^\w-]/g, '').slice(0, 20)}`, `fix ${base} first: a PR is not proved on a red base`, 'red main')];
	}
	return [];
}

/**
 * Checks via GitHub issue events whether the `owner-approved` label on a PR was applied by the repository owner.
 * Fails closed (false) if events cannot be read or the latest `owner-approved` label event was by another actor.
 */
export function verifyOwnerApprovedActor({ gh, repoName, pr }) {
	const owner = String(repoName || '').split('/')[0];
	if (!owner || !gh) return false;
	const r = gh('api', `repos/${repoName}/issues/${pr}/events?per_page=100`);
	const events = r.status === 0 ? json(r) : null;
	if (!Array.isArray(events)) return false;
	let lastActor = null;
	for (const ev of events) {
		if (ev && ev.event === 'labeled' && ev.label && ev.label.name === 'owner-approved') {
			lastActor = ev.actor && typeof ev.actor.login === 'string' ? ev.actor.login : null;
		} else if (ev && ev.event === 'unlabeled' && ev.label && ev.label.name === 'owner-approved') {
			lastActor = null;
		}
	}
	return lastActor !== null && lastActor.toLowerCase() === owner.toLowerCase();
}

/**
 * K198 and Step 6 on a kit-source release PR (#202-E2E R3): a diff that bumps VERSION also carries the K198 recall receipt and a
 * closeout record. Only the owner's GitHub label `owner-approved` (actor-verified in judge()) lifts it; no local record, and no HMAC.
 */
export function releaseReceiptFaults({ files, kitSource, labels = [], ownerApprovedVerified = null }) {
	if (!kitSource || !Array.isArray(files)) return [];
	const list = files.map(normDiffPath);
	if (!list.includes('VERSION')) return [];
	const hasLabel = (labels || []).some((l) => l && l.name === 'owner-approved');
	if (ownerApprovedVerified === true || (ownerApprovedVerified === null && hasLabel)) return [];
	const lacking = [];
	if (!list.includes('docs/evals/results/recall-scores.md')) lacking.push('the K198 recall receipt (docs/evals/results/recall-scores.md)');
	if (!list.some((f) => /^docs\/builds\/[^/]+\.closeout\.json$/.test(f))) lacking.push('the Step 6 closeout record (docs/builds/<version>.closeout.json)');
	return lacking.length ? [denial(`a release PR lacks ${lacking.join(' and ')}`, 'run the recall and Step 6, commit the record, or ask the owner for the owner-approved label', 'PRs that change VERSION in the kit source')] : [];
}

export const MERGE_GATE_CHECK_LABELS = Object.freeze([
	'Auto-merge not paused',
	'PR ready & clean checkout',
	'Repo auto-merge settings on',
	'CI & branch protection green',
	'No protected file edits & hooks wired',
	'Pre-PR review sweep cleared',
	'PR description passes audit',
	'Clean history & test integrity',
	'Safe change class & green main',
]);

const sanitizeCiText = (value, maxLen) => String(value ?? '')
	.replace(/[^\x20-\x7e]+/g, ' ')
	.replace(/\s+/g, ' ')
	.trim()
	.slice(0, maxLen);

function mapRollupChecks(rollup) {
	if (!Array.isArray(rollup) || rollup.length === 0) return [];
	return rollup.slice(0, 20).filter((c) => c && typeof c === 'object').map((c) => {
		const title = sanitizeCiText(c.name || c.context || '', 96) || 'Check';
		const conclusion = String(c.conclusion || '').toUpperCase();
		const state = String(c.state || '').toUpperCase();
		if (BAD_CHECK.test(conclusion || state)) {
			return { title, status: 'failed', stateLabel: 'Failed' };
		}
		if (conclusion === 'SUCCESS' || conclusion === 'SKIPPED' || conclusion === 'NEUTRAL' || state === 'SUCCESS') {
			return { title, status: 'passed', stateLabel: conclusion === 'SKIPPED' ? 'Skipped' : 'Passed' };
		}
		return { title, status: 'running', stateLabel: 'Running' };
	});
}

/**
 * Best-effort, atomic bridge emitter for `<git common dir>/kit-ci-state.json` (Dashboard Finding #5).
 * Preserves existing ci-wait fields (`sha`, `run`, `verdict`, `settled`, `failed`, `at`) while publishing
 * PR metadata, active-round rollup checks, and the 9-check `mergeGateChecks` breakdown for `stream-readers.mjs`
 * and `board-ui-ci-release.mjs`. Never throws and never alters merge-gate verdicts.
 *
 * Returns:
 *     true when written atomically, false when skipped or failed best-effort
 */
export function writeCiStateBridge({
	cwd,
	git = null,
	run = realRun,
	pr,
	headSha = '',
	base = '',
	title = '',
	state = 'open',
	statusCheckRollup = null,
	checks = [],
	now = () => new Date().toISOString(),
} = {}) {
	try {
		if (!cwd) return false;
		const runGit = typeof git === 'function'
			? git
			: (...a) => run('git', [...NO_HOOKS, ...a], cwd);
		const commonRaw = String(runGit('rev-parse', '--path-format=absolute', '--git-common-dir')?.stdout || '').trim();
		if (!commonRaw) return false;
		const commonDir = path.resolve(cwd, commonRaw);
		const dirSt = fs.lstatSync(commonDir, { throwIfNoEntry: false });
		if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return false;

		const stateFile = path.join(commonDir, 'kit-ci-state.json');
		const st = fs.lstatSync(stateFile, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) return false;

		let existing = {};
		if (st) {
			let parsed;
			try { parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return false; }
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
			existing = parsed;
		}

		const prNum = Number(pr);
		const normalizedChecks = MERGE_GATE_CHECK_LABELS.map((label, i) => ({
			label,
			ok: Boolean(Array.isArray(checks) ? checks[i] : false),
		}));
		const passed = normalizedChecks.filter((c) => c.ok).length;
		const rollupChecks = mapRollupChecks(statusCheckRollup);
		const existingRound = existing.activeRound && typeof existing.activeRound === 'object' && !Array.isArray(existing.activeRound)
			? existing.activeRound
			: null;

		const payload = {
			...existing,
			sha: typeof existing.sha === 'string' ? existing.sha : '',
			failed: Array.isArray(existing.failed) ? existing.failed : [],
			...(Number.isInteger(prNum) && prNum > 0 ? { prNumber: prNum } : {}),
			prTitle: sanitizeCiText(title, 120),
			prState: sanitizeCiText(String(state || 'open').toLowerCase(), 32) || 'open',
			headSha: typeof headSha === 'string' && SHA.test(headSha)
				? headSha
				: (typeof existing.headSha === 'string' ? sanitizeCiText(existing.headSha, 40) : ''),
			base: sanitizeCiText(base, 64),
			mergeGateChecks: {
				passed,
				checks: normalizedChecks,
			},
			...(rollupChecks.length > 0
				? {
					activeRound: {
						...(existingRound || {}),
						number: existingRound && Number.isInteger(existingRound.number) && existingRound.number > 0 ? existingRound.number : 1,
						checks: rollupChecks,
					},
				}
				: {}),
			updatedAt: sanitizeCiText(typeof now === 'function' ? now() : new Date().toISOString(), 40),
		};

		const tmpFile = path.join(commonDir, `.kit-ci-state.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
		try {
			fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
			fs.renameSync(tmpFile, stateFile);
			return true;
		} catch {
			try { fs.rmSync(tmpFile, { force: true }); } catch { /* best-effort cleanup */ }
			return false;
		}
	} catch {
		return false;
	}
}

function judge({ pr, cwd, config = configDir(), run = realRun, now }) {
	const faults = [];
	const facts = {};
	const gateOk = [false, false, false, false, false, false, false, false, false];
	const git = (...a) => run('git', [...NO_HOOKS, ...a], cwd);
	const gh = (...a) => run('gh', a, cwd);
	let prSnapshot = null;
	const finish = (out) => {
		if (prSnapshot) {
			writeCiStateBridge({
				cwd,
				git,
				pr: prSnapshot.number ?? pr,
				headSha: prSnapshot.headRefOid,
				base: prSnapshot.baseRefName,
				title: prSnapshot.title,
				state: prSnapshot.state,
				statusCheckRollup: prSnapshot.statusCheckRollup,
				checks: gateOk,
				now,
			});
		}
		return out;
	};
	// As disarm and autofix read it: 07 is not the 7 the log and the hook hold (the K61 sweep).
	if (!/^[1-9]\d*$/.test(String(pr))) return { go: false, faults: ['the PR is a number, with no leading zero'], facts };

	// The audits below are children that call git by bare name from this folder, so nothing may run while one sits here.
	const planted = fs.readdirSync(cwd).filter((f) => ROOT_TOOL.test(f));
	if (planted.length) return { go: false, faults: [`a program named like a tool sits at the repo root, and would run in place of it: ${planted.join(', ')}`], facts };

	// 1. Kill switch.
	const killHit = killed(config);
	if (killHit) faults.push(`kill switch: ${path.join(config, killHit)} exists; every merge asks the owner`);
	else gateOk[0] = true;

	// 2. The PR itself.
	const p = json(gh('pr', 'view', String(pr), '--json', 'number,state,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,title,body,url,statusCheckRollup,reviewDecision,labels,autoMergeRequest'));
	if (!p) return { go: false, faults: [...faults, `gh could not read PR ${pr}`], facts };
	prSnapshot = p;
	const f2 = faults.length;
	Object.assign(facts, { url: p.url, sha: p.headRefOid, base: p.baseRefName, head: p.headRefName });
	if (p.state !== 'OPEN') faults.push(`PR ${pr} is ${p.state}, not open`);
	// A field the read left out is not a no: only a plain false passes.
	if (p.isDraft !== false) faults.push(`PR ${pr} is a draft, or the read did not say`);
	if (p.isCrossRepository !== false) faults.push(`PR ${pr} comes from another repository, or the read did not say`);
	// A stop the owner set on GitHub is theirs: the gate must not undo it.
	if (p.reviewDecision === 'CHANGES_REQUESTED') faults.push(`a review on PR ${pr} asks for changes`);
	const held = (p.labels || []).map((l) => l.name).filter((n) => HOLD_LABEL.test(n || ''));
	if (held.length) faults.push(`PR ${pr} carries a hold label: ${held.join(', ')}`);
	if (!p.autoMergeRequest && stoppedOutside(cwd, run, pr)) faults.push(`PR ${pr} was armed and auto-merge is off with no disarm logged: someone stopped it, so this merge is the owner's`);
	if (!SHA.test(p.headRefOid || '')) return finish({ go: false, faults: [...faults, 'the PR has no head commit'], facts });
	const local = git('rev-parse', 'HEAD').stdout.trim();
	if (local !== p.headRefOid) faults.push(`the working copy is at ${local.slice(0, 12) || 'nothing'}, not the PR's head ${p.headRefOid.slice(0, 12)}: check out the branch and pull`);
	faults.push(...worktreeDirtyFaults({ cwd, run }));
	// assume-unchanged (a lower-case tag) and skip-worktree (S) hide an edit from git status (the 1.22.0 sweep).
	const flagged = git('ls-files', '-v').stdout.split('\n').filter((l) => /^([a-z]|S) /.test(l)).map((l) => l.slice(2));
	if (flagged.length) faults.push(`an index flag hides ${flagged.join(', ')} from git status, so an edit there would be judged unseen: clear it with git update-index --no-assume-unchanged --no-skip-worktree`);
	gateOk[1] = faults.length === f2;

	// 3. Repo settings.
	// `gh repo view` has no auto-merge field, so this reads the REST repo; {owner}/{repo} is gh's own placeholder for this repo.
	const f3 = faults.length;
	const repo = json(gh('api', 'repos/{owner}/{repo}'));
	if (!repo) return finish({ go: false, faults: [...faults, 'gh could not read the repository'], facts });
	// `gh api` keeps to the default host while `gh pr view` follows the remote, so the read must prove it is this PR's repo.
	if (!isPrRepo(repo, p.url)) return finish({ go: false, faults: [...faults, `the repo read (${JSON.stringify(repo.html_url)}) is not the repo of PR ${pr} (${p.url}), so no setting of it counts`], facts });
	// REST leaves both settings out for a login without push rights: that is not the same as off.
	if (repo.allow_auto_merge == null || repo.delete_branch_on_merge == null) faults.push(`this login cannot read the merge settings of ${repo.full_name}: it needs push rights there`);
	else if (repo.allow_auto_merge !== true || repo.delete_branch_on_merge !== true) {
		faults.push(`${repo.full_name} must allow auto-merge and delete branches on merge (the owner runs: gh api -X PATCH repos/${repo.full_name} -F allow_auto_merge=true -F delete_branch_on_merge=true)`);
	}
	gateOk[2] = faults.length === f3;

	// 4. A required check on the base: branch protection or a ruleset.
	const f4 = faults.length;
	const prot = json(gh('api', `repos/${repo.full_name}/branches/${encodeURIComponent(p.baseRefName)}/protection/required_status_checks`));
	// GitHub pages this list 30 to a page: one page of 100 holds every rule a branch is likely to carry (the K61 sweep).
	const rules = json(gh('api', `repos/${repo.full_name}/rules/branches/${encodeURIComponent(p.baseRefName)}?per_page=100`));
	// Each answer is held to its shape: a string where a list belongs would read as one check per letter.
	const list = (v) => v == null || Array.isArray(v);
	const ruleSets = Array.isArray(rules) ? rules.filter((r) => r && r.type === 'required_status_checks') : [];
	const shaped = (!prot || (list(prot.contexts) && list(prot.checks))) && ruleSets.every((r) => list((r.parameters || {}).required_status_checks));
	if (!shaped) return finish({ go: false, faults: [...faults, `gh could not read the required checks of ${p.baseRefName}: the answer is not the shape GitHub gives`], facts });
	const fromProt = prot ? [...(prot.contexts || []), ...(prot.checks || []).map((c) => c && c.context)] : [];
	const fromRules = ruleSets.flatMap((r) => ((r.parameters || {}).required_status_checks || []).map((c) => c && c.context));
	const required = [...new Set([...fromProt, ...fromRules].filter((c) => typeof c === 'string' && c))];
	facts.required = required;
	if (!required.length) faults.push(`${p.baseRefName} requires no status check, so auto-merge would merge at once: protect it first (rule:first-push-gate)`);
	// Unless the base needs the branch up to date, a PR checked against an old base merges onto a new one untested.
	// It counts only from a source that also requires a check: a strict ruleset with no check of its own holds no
	// check up to date (the K61 sweep).
	const strict = (prot && prot.strict === true && fromProt.some((c) => typeof c === 'string' && c))
		|| ruleSets.some((r) => (r.parameters || {}).strict_required_status_checks_policy === true && ((r.parameters || {}).required_status_checks || []).some((c) => c && typeof c.context === 'string' && c.context));
	if (required.length && !strict) faults.push(`${p.baseRefName} does not require a branch to be up to date before it merges, so a PR could merge onto a base its checks never ran on: the owner turns on "require branches to be up to date" for its required checks`);
	// GitHub waits only for required checks, and merges at once past a failed optional one, so any failure stops it here.
	// A check's name is the workflow author's text: one line, no control characters, so it cannot write the triage.
	const label = (c) => String(c.name || c.context || '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
	const failed = (p.statusCheckRollup || []).filter((c) => BAD_CHECK.test(c.conclusion || c.state || '')).map(label);
	if (failed.length) faults.push(`checks are failing: ${failed.join(', ')}`);
	// A required check holds the merge; a running optional one does not, and could fail after it lands.
	const running = (p.statusCheckRollup || []).filter((c) => (c.status ? c.status !== 'COMPLETED' : /^(PENDING|EXPECTED)$/.test(c.state || '')))
		.filter((c) => !required.includes(c.name || c.context)).map(label);
	if (running.length) faults.push(`checks are still running and none requires them: ${running.join(', ')}; wait, then run the gate again`);
	// EVT-0445 F1: a draft-owed kit-tests green on headRefOid flipped Ready must never arm during webhook lag;
	// require a completed non-draft kit-tests success on headRefOid.
	if (required.includes('kit-tests')) {
		const crRes = gh('api', `repos/${repo.full_name}/commits/${p.headRefOid}/check-runs?check_name=kit-tests&per_page=100`);
		const tlRes = gh('api', `repos/${repo.full_name}/issues/${pr}/timeline?per_page=100`, '--paginate', '--slurp');
		const is404 = (r) => r.status !== 0 && /HTTP 404/.test(r.stderr || '');
		const explicitDraftInRollup = (p.statusCheckRollup || []).some((c) => (c.name || c.context) === 'kit-tests' && isDraftCheckRun(c));
		if (crRes.status === 0 || tlRes.status === 0 || !is404(crRes) || !is404(tlRes) || explicitDraftInRollup) {
			const crJson = json(crRes);
			const tlJson = json(tlRes);
			const checkRuns = crRes.status === 0
				? (crJson && Array.isArray(crJson.check_runs) ? crJson.check_runs : 'malformed')
				: (!is404(crRes) ? 'unreadable' : null);
			const timeline = tlRes.status === 0
				? (Array.isArray(tlJson) ? (tlJson.every(Array.isArray) ? tlJson.flat() : tlJson) : 'malformed')
				: 'unreadable';
			if (checkRuns === 'unreadable' || checkRuns === 'malformed') {
				faults.push(`gh could not read kit-tests check-runs on ${p.headRefOid.slice(0, 12)} to verify non-draft CI (F1)`);
			} else if (timeline === 'unreadable' || timeline === 'malformed') {
				faults.push(`gh could not read PR ${pr} timeline to verify non-draft kit-tests on ${p.headRefOid.slice(0, 12)} (F1)`);
			} else {
				let runs = null;
				if (p.headRefName) {
					const runRes = gh('api', `repos/${repo.full_name}/actions/runs?branch=${encodeURIComponent(p.headRefName)}&event=pull_request&per_page=100`);
					const runJson = runRes.status === 0 ? json(runRes) : null;
					if (runJson && Array.isArray(runJson.workflow_runs)) runs = runJson.workflow_runs;
				}
				faults.push(...readyPushFaults({ pr, timeline, runs }), ...nonDraftKitTestsFaults({
					pr,
					headRefOid: p.headRefOid,
					required,
					checkRuns,
					statusCheckRollup: p.statusCheckRollup,
					timeline,
				}));
			}
		}
	}
	gateOk[3] = faults.length === f4;

	// 5. The diff, from the merge base on the remote base branch.
	const pinned = pinBase({ git, gh, repo: repo.full_name, base: p.baseRefName, cwd });
	if (pinned.fault) return finish({ go: false, faults: [...faults, pinned.fault], facts });
	const baseRef = pinned.tip;
	const mb = git('merge-base', baseRef, p.headRefOid);
	let files = [];
	let step5ProtectedOk = false;
	let step9Ok = false;
	if (mb.status !== 0) faults.push(`no merge base between ${baseRef} and the head`);
	else {
		files = changedFiles(git, mb.stdout.trim(), p.headRefOid);
		const kitSource = git('cat-file', '-e', `${baseRef}:user/kit-tools/merge-gate.mjs`).status === 0;
		const guarded = kitSource ? [...PROTECTED, ...KIT_SOURCE_PROTECTED] : PROTECTED;
		const step9Faults = [];
		if (!files) faults.push(`git could not list what the PR changes against ${baseRef}`);
		else {
			const hit = files.filter((f) => guarded.some((re) => re.test(f)));
			if (hit.length) faults.push(`the diff touches gate or rule paths the owner merges by hand: ${hit.join(', ')}`);
			else step5ProtectedOk = true;
			// #217 Track B: UI, gate, manifest, rule, Step 6, empty and unknown diffs are a hard NO GO (not an ask), and so is a red base.
			const hasOwnerLabel = (p.labels || []).some((l) => l && l.name === 'owner-approved');
			const ownerApprovedVerified = hasOwnerLabel ? verifyOwnerApprovedActor({ gh, repoName: repo.full_name, pr }) : false;
			step9Faults.push(...trackBFaults(files, { kitSource }), ...releaseReceiptFaults({ files, kitSource, labels: p.labels, ownerApprovedVerified }));
		}
		step9Faults.push(...redMainFaults({ gh, repoName: repo.full_name, base: p.baseRefName }));
		faults.push(...step9Faults);
		step9Ok = Boolean(files) && step9Faults.length === 0;
	}

	// The grant is the owner's allow rule, and it reaches every repo; the project names its own consent in adapter row
	// A27, read from the base so a branch cannot grant itself.
	const grant = grantFault(git, baseRef);
	if (grant) faults.push(grant);

	// The hold: once armed, a push over the armed head must stop, and only the kit's pre-push hook does that.
	const hold = holdFault(git, cwd);
	if (hold) faults.push(hold);
	gateOk[4] = step5ProtectedOk && !grant && !hold;
	gateOk[8] = step9Ok;

	// 6. The sweep.
	const sweep = sweepFaults({ cwd, config, branch: p.headRefName, head: p.headRefOid, git, run, baseRef, files });
	if (sweep.bind) facts.bind = sweep.bind;
	const records = recordOwedState({ isDraft: p.isDraft, missing: sweep.missing });
	faults.push(...records.faults, ...sweep.faults);
	const { owed } = records;
	gateOk[5] = sweep.faults.length === 0 && sweep.missing.length === 0;

	// 7. The live body, by the base branch's own audit.
	const f7 = faults.length;
	faults.push(...settingFaults({ cwd, baseRef, git }));
	faults.push(...bodyFaults({ cwd, config, body: p.body || '', title: p.title || '', number: String(pr), baseRef, git, run }));
	gateOk[6] = faults.length === f7;

	// 8. The branch's history, its red runs and its tests' strength.
	const f8 = faults.length;
	faults.push(...linearHistoryFaults({ cwd, base: baseRef, head: p.headRefOid, run }));
	faults.push(...redRunFaults({ cwd, git, baseRef, head: p.headRefOid }));
	faults.push(...strengthFaults({ cwd, baseRef, git, run }));
	// EVT-0404 T2: validate owner-only rollback config on the trusted base commit (fail closed on corrupt config or non-null rollbackLatchPath).
	const rollbackCfg = readOwnerMergeGateRollbackConfig({ cwd, baseRef, run });
	if (!rollbackCfg.ok) faults.push(rollbackCfg.error);
	gateOk[7] = faults.length === f8;

	return finish({ go: faults.length === 0 && owed.length === 0, faults, owed, facts });
}

/**
 * A record a PR still lacks is owed while it is a draft, and a fault once it is not. Only a plain true is a draft.
 *
 * Args:
 *     isDraft: what GitHub says of the PR
 *     missing: the records it lacks
 *
 * Returns:
 *     { owed, faults }
 */
export function recordOwedState({ isDraft, missing = [] }) {
	return isDraft === true ? { owed: [...missing], faults: [] } : { owed: [], faults: [...missing] };
}

function isDraftCheckRun(c) {
	if (!c || typeof c !== 'object') return false;
	if (c.draft === true || c.isDraft === true || c.prDraft === true) return true;
	const out = [c.output?.title, c.output?.summary, c.output?.text].filter((v) => typeof v === 'string').join('\n');
	return /recall receipt owed \(draft\)/i.test(out);
}

/**
 * EVT-0445 F1: require a completed non-draft kit-tests success on headRefOid, refusing draft-era greens
 * that predate the latest ready_for_review timeline event.
 *
 * Args:
 *     opts: { pr, headRefOid, required, checkRuns, statusCheckRollup, timeline }
 *
 * Returns:
 *     fault strings; empty when a non-draft kit-tests success on headRefOid is proved
 */
export function nonDraftKitTestsFaults({ pr, headRefOid, required = [], checkRuns = null, statusCheckRollup = null, timeline = null }) {
	if (!required.includes('kit-tests')) return [];
	const short = String(headRefOid || '').slice(0, 12) || 'unknown';
	if (timeline !== null && !Array.isArray(timeline)) {
		return [`PR ${pr} timeline is malformed: cannot verify non-draft kit-tests on ${short} (F1)`];
	}
	if (checkRuns !== null && !Array.isArray(checkRuns)) {
		return [`PR ${pr} check-runs answer is malformed: cannot verify non-draft kit-tests on ${short} (F1)`];
	}
	let readyAtMs = null;
	let draftAtMs = null;
	for (const ev of timeline || []) {
		if (!ev || typeof ev !== 'object') continue;
		if (ev.event === 'ready_for_review') {
			const ms = Date.parse(ev.created_at || '');
			if (!Number.isFinite(ms)) return [`PR ${pr} timeline has an unreadable ready_for_review timestamp (F1)`];
			if (readyAtMs === null || ms > readyAtMs) readyAtMs = ms;
		} else if (ev.event === 'convert_to_draft') {
			const ms = Date.parse(ev.created_at || '');
			if (!Number.isFinite(ms)) return [`PR ${pr} timeline has an unreadable convert_to_draft timestamp (F1)`];
			if (draftAtMs === null || ms > draftAtMs) draftAtMs = ms;
		}
	}
	if (draftAtMs !== null && (readyAtMs === null || draftAtMs >= readyAtMs)) {
		return [`PR ${pr} timeline shows it was converted to draft after its last ready_for_review: a non-draft kit-tests success on ${short} is required (F1)`];
	}
	const fromCheckRuns = Array.isArray(checkRuns);
	const candidates = (fromCheckRuns ? checkRuns : (Array.isArray(statusCheckRollup) ? statusCheckRollup : []))
		.filter((c) => c && (c.name || c.context) === 'kit-tests');
	let sawDraftEraSuccess = false;
	for (const c of candidates) {
		const status = String(c.status || '').toUpperCase();
		const conclusion = String(c.conclusion || c.state || '').toUpperCase();
		if (status !== 'COMPLETED' || conclusion !== 'SUCCESS') continue;
		const sha = c.head_sha ?? c.headSha;
		if (fromCheckRuns ? sha !== headRefOid : (sha != null && sha !== headRefOid)) continue;
		if (isDraftCheckRun(c)) {
			sawDraftEraSuccess = true;
			continue;
		}
		if (readyAtMs !== null) {
			const startMs = Date.parse(c.started_at || c.startedAt || '');
			if (!Number.isFinite(startMs) || startMs < readyAtMs) {
				sawDraftEraSuccess = true;
				continue;
			}
		}
		return [];
	}
	if (sawDraftEraSuccess) {
		return [`PR ${pr} has only a draft-era kit-tests success on ${short} (predating ready_for_review): wait for a non-draft kit-tests success on ${short} (F1)`];
	}
	return [`PR ${pr} has no non-draft kit-tests success on ${short}: wait for non-draft kit-tests to complete on ${short} (F1)`];
}

/**
 * The tracked files that differ from the head: the audits read the working copy, so an edit not in the head would be
 * judged in its place. Untracked files are not counted.
 *
 * Args:
 *     cwd: the repo folder
 *     run: (cmd, args, cwd) => { status, stdout, stderr }
 *
 * Returns:
 *     the faults
 */
export function worktreeDirtyFaults({ cwd, run = realRun }) {
	const dirty = run('git', [...NO_HOOKS, 'status', '--porcelain', '--untracked-files=no'], cwd);
	// Each line is cut after its two state letters; trimming the whole output would eat the first line's leading blank.
	const names = dirty.stdout.split('\n').filter((l) => l.trim()).map((l) => l.slice(3).trim());
	if (dirty.status === 0 && !names.length) return [];
	return [`the working copy has uncommitted changes the audits would read: ${names.join(', ') || 'git status failed'}`];
}

/**
 * A branch comes up to date by merging its base, and nothing else: a merge that brings in a side branch hides where
 * each change came from.
 *
 * Args:
 *     cwd: the repo folder
 *     base: the base branch's tip
 *     head: the branch's head
 *     run: (cmd, args, cwd) => { status, stdout, stderr }
 *
 * Returns:
 *     the faults
 */
export function linearHistoryFaults({ cwd, base, head, run = realRun }) {
	const git = (...a) => run('git', [...NO_HOOKS, ...a], cwd);
	const merges = git('rev-list', '--merges', '--parents', `${base}..${head}`);
	if (merges.status !== 0) return [`git could not read the merges of ${base}..${head}, so a linear history is not shown`];
	return merges.stdout.split('\n').filter(Boolean).flatMap((line) => {
		const [commit, , ...brought] = line.trim().split(' ');
		const side = brought.filter((parent) => git('merge-base', '--is-ancestor', parent, base).status !== 0);
		return side.length ? [`no linear history: merge ${commit.slice(0, 12)} brings in ${side.map((s) => s.slice(0, 12)).join(', ')}, which is not on the base. Only a merge of the base is allowed: rebase the branch`] : [];
	});
}

// <common git folder>/kit-red-runs.jsonl records each test seen failing before its code. Every row must keep the signed
// row shape, and every row for a commit in this PR (base..head) must verify under a proof key of an active checkout
// (historical rows from removed worktrees are outside base..head). No file is no red run.
function redRunFaults({ cwd, git, baseRef, head }) {
	const common = git('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
	if (!common) return ['kit-red-runs.jsonl: git names no common folder to read it from'];
	const file = path.join(common, 'kit-red-runs.jsonl');
	let text = '';
	try {
		if (!fs.lstatSync(file).isFile()) return [`kit-red-runs.jsonl at ${file} is not a plain file`];
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		return e.code === 'ENOENT' ? [] : [`kit-red-runs.jsonl cannot be read: ${e.code || e.message}`];
	}
	if (!contracts || typeof contracts.validateRedLogRow !== 'function') return ['kit-red-runs.jsonl cannot be verified: contracts.mjs is not beside the merge gate (run install user)'];
	let branchCommits = null;
	if (baseRef && head) {
		const rev = git('rev-list', `${baseRef}..${head}`);
		if (rev.status !== 0) return [`kit-red-runs.jsonl cannot be verified: git could not list commits in ${baseRef}..${head}`];
		branchCommits = new Set(rev.stdout.split('\n').map((s) => s.trim()).filter(Boolean));
	}
	const listed = git('worktree', 'list', '--porcelain').stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9).trim());
	const dirs = [...new Set([git('rev-parse', '--show-toplevel').stdout.trim() || cwd, cwd, path.dirname(path.resolve(common)), ...listed])];
	const keys = dirs.map((d) => contracts.readRedRunKey([d])).filter(Boolean);
	return text.split('\n').flatMap((line, i) => {
		if (!line.trim()) return [];
		let row = null;
		try { row = JSON.parse(line); } catch { /* not a signed row */ }
		if (!contracts.validateRedLogRow(row).ok) return [`kit-red-runs.jsonl line ${i + 1} is not a red run signed with this project's proof key`];
		if (branchCommits !== null && !branchCommits.has(row.commit)) return [];
		const good = keys.some((k) => contracts.verifyProofRow(row, k));
		return good ? [] : [`kit-red-runs.jsonl line ${i + 1} is not a red run signed with this project's proof key${keys.length ? '' : ' (no proof key can be read)'}`];
	});
}

// The base's own copy of the test-integrity check judges the branch, so a branch that softens its copy gains nothing.
function strengthFaults({ cwd, baseRef, git, run }) {
	if (git('cat-file', '-e', `${baseRef}:scripts/test-integrity.mjs`).status !== 0) return [];
	const cannot = (why) => [`test-integrity could not run: ${why}`];
	const tmp = kitTemp.makeTemp('kit-strength-');
	try {
		const listed = git('ls-tree', '-r', '-z', '--name-only', `${baseRef}:scripts`);
		if (listed.status !== 0) return cannot('the base scripts cannot be listed');
		for (const f of listed.stdout.split('\0').filter((n) => /\.(mjs|cjs|json)$/.test(n))) {
			const shown = git('show', `${baseRef}:scripts/${f}`);
			if (shown.status !== 0) return cannot(`the base copy of scripts/${f} cannot be read`);
			fs.mkdirSync(path.dirname(path.join(tmp, 'scripts', f)), { recursive: true });
			fs.writeFileSync(path.join(tmp, 'scripts', f), shown.stdout);
		}
		const receipt = path.join(tmp, 'retests.json');
		const r = run(process.execPath, [path.join(tmp, 'scripts', 'test-integrity.mjs'), baseRef, '--retests', receipt], cwd, { GITHUB_STEP_SUMMARY: '', GIT_NO_REPLACE_OBJECTS: '1' });
		const said = `${r.stdout}\n${r.stderr}`.split('\n').map((l) => l.trim()).filter(Boolean);
		if (r.status === 1) return [`test-integrity fails against the base: ${said.filter((l) => l.startsWith('FAIL')).slice(0, 5).join('; ') || said.slice(0, 3).join('; ')}`];
		if (r.status !== 0) return cannot(said.slice(0, 3).join('; ') || `exit ${r.status}`);
		let retests = null;
		try { retests = JSON.parse(fs.readFileSync(receipt, 'utf8')); } catch { /* no receipt */ }
		if (!Array.isArray(retests)) return cannot('it passed but wrote no retest receipt');
		if (retests.length > 0) return [`test-integrity recorded ${retests.length} retest/runner change(s): this merge is the owner's`];
		return [];
	} finally {
		kitTemp.removeTemp(tmp);
	}
}

// Adapter row A27 on the base must name the merge gate; the kit's default is none.
function grantFault(git, baseRef) {
	if (!baseRef) return '';
	const r = git('show', `${baseRef}:standards/project-adapter.md`);
	if (r.status !== 0) return `the base has no standards/project-adapter.md, so this project names no standing grant (row A27): this merge is the owner's`;
	const { granted, value } = grantsMerge(r.stdout);
	return granted ? '' : `adapter row A27 on the base grants no merge (${value || 'no row'}): this merge is the owner's. To grant it, the owner merges a row A27 that lists merge, such as: merge through the merge gate; auto-fix push`;
}

// Row A27 of an adapter file's text, and whether it grants merge. Install reads it the same way (K61).
export function grantsMerge(text) {
	const row = String(text || '').split('\n').find((l) => /^\|\s*A27\s*\|/.test(l));
	const value = row ? row.split('|').slice(1, -1).pop().trim().replace(/`/g, '') : '';
	// A granted act is its own item, led by its name; an item that also says no, not, never, none or without grants
	// nothing, so "no merge" or "merge: no" is no grant (the 1.22.0 sweep).
	const items = value.split(/[;,]/).map((x) => x.trim().toLowerCase());
	return { granted: items.some((x) => /^merge\b/.test(x) && !/\b(no|not|never|none|without|except)\b/.test(x)), value };
}

// The hooks folder this clone really uses (the gate's own runs override it on the command line, so that value is
// skipped), and whether its pre-push holds an armed head. Another clone of the repo is out of its sight.
function holdFault(git, cwd, env = process.env) {
	// Config from the environment reaches every git this session runs, a push included, and git names its origin
	// "command line:" as it does the gate's own override, so it is read here (the 1.22.0 sweep, G6).
	const count = Number(env.GIT_CONFIG_COUNT) || 0;
	const fromEnv = [...Array(count).keys()].some((i) => String(env[`GIT_CONFIG_KEY_${i}`] || '').toLowerCase() === 'core.hookspath') || /core\.hookspath/i.test(String(env.GIT_CONFIG_PARAMETERS || ''));
	if (fromEnv) return 'no push hold: core.hooksPath is set in this session\'s environment (GIT_CONFIG_COUNT or GIT_CONFIG_PARAMETERS), so a push here would skip the hooks folder the gate checks';
	const set = git('config', '--show-origin', '--get-all', 'core.hooksPath').stdout.split('\n').filter((l) => l.trim() && !l.startsWith('command line:'));
	let value = set.length ? set[set.length - 1].split('\t').slice(1).join('\t').trim() : '';
	if (!value) return 'no push hold: core.hooksPath is not set here, so a push over an armed head would go through (install the kit project layer)';
	if (value === '~' || /^~[\\/]/.test(value)) value = path.join(os.homedir(), value.slice(1));
	const dir = path.resolve(git('rev-parse', '--show-toplevel').stdout.trim() || cwd, value);
	let hook = path.join(dir, 'pre-push');
	let text = '';
	try { text = fs.readFileSync(hook, 'utf8'); } catch { /* no hook: the fault below says so */ }
	// The kit's hook shim (V3) checks the guards from outside, then execs the project's own hook: the hold is in that one.
	// From 1.26.0 the shim runs a copy the launcher wrote from the checked bytes of the project's hook, which the shim
	// names in its [ -f '<hook>' ] line; before, it ran that hook itself (exec '<hook>').
	const isShim = /^# The kit's hook shim/m.test(text);
	const shim = isShim && (/^\[ -f '((?:[^']|'\\'')*)' \] \|\|/m.exec(text) || /^exec '((?:[^']|'\\'')*)' "\$@"$/m.exec(text));
	if (shim) {
		hook = shim[1].split("'\''").join("'");
		text = '';
		try { text = fs.readFileSync(hook, 'utf8'); } catch { /* no hook: the fault below says so */ }
	}
	return text.includes('kit-merge-gate.log') ? '' : `no push hold: ${hook} does not stop a push over an armed head`;
}

// Every path a diff touches, renames as both ends and each name raw, or null when git cannot say.
function changedFiles(git, from, to) {
	const r = git('diff', '--name-only', '-z', '--no-renames', from, to);
	return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : null;
}

// What the branch changed after its swept commit, by its own hand: each side is read against its merge base with the
// base branch, so a file main brought in (the strict up-to-date check makes a branch take main) is not counted, while an
// edit made inside a merge still is. Null when git cannot say.
function changedSince(git, sweep, head, baseRef) {
	if (!baseRef) return changedFiles(git, sweep, head);
	const mb = (rev) => git('merge-base', baseRef, rev).stdout.trim();
	const [now, then] = [mb(head), mb(sweep)];
	if (!now || !then) return null;
	const a = changedFiles(git, now, head);
	const b = changedFiles(git, then, sweep);
	if (!a || !b) return null;
	const blob = (rev, f) => git('rev-parse', '-q', '--verify', `${rev}:${f}`).stdout.trim();
	return [...new Set([...a, ...b])].filter((f) => blob(now, f) !== blob(then, f) || blob(head, f) !== blob(sweep, f));
}

// approve.mjs's log, the record a report cannot write for itself: every clearing, each line chained to the one
// before, with its tier and whether reviewers really ran under it.
function approvals(git) {
	const dir = git('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
	const file = path.join(dir, 'kit-sweep-approvals.jsonl');
	const lines = dir && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
	const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
	const log = [];
	for (const [i, l] of lines.entries()) {
		let e = null;
		try { e = JSON.parse(l); } catch { /* checked below */ }
		if (!e || e.prev !== (i ? hash(lines[i - 1]) : '')) return { broken: i + 1, clearings: [] };
		log.push(e);
	}
	const clearings = log.flatMap((e, i) => {
		if (!e.head || typeof e.contract !== 'string' || !(e.kind === 'owner-yes' || (e.kind === 'decision' && e.decision === 'approved'))) return [];
		const later = log.slice(i + 1).filter((x) => x.contract === e.contract);
		const closing = later.find((x) => x.kind === 'outcome' || x.kind === 'unread');
		const tier = e.tier ?? log.slice(0, i).reverse().find((x) => x.kind === 'decision' && x.contract === e.contract)?.tier;
		const t3 = Boolean(closing?.kind === 'outcome' && closing.t3);
		return [{ head: e.head, contract: e.contract, tier, ran: closing?.kind === 'outcome' && !closing.noneRan && !t3, t3 }];
	});
	return { clearings };
}

// A report is typed, so a high counts as fixed only when its own cell says FIXED and each commit named is in the branch.
function openHighs(r, head, git) {
	const faults = [];
	for (const line of r.text.split('\n')) {
		const cells = line.split('|').map((c) => c.trim());
		const row = cells.slice(1, -1).some((c) => /^(high|critical)$/i.test(c));
		const bullet = /\*\*[^*]*\((high|critical)\)\*\*/i.test(line);
		if (!row && !bullet) continue;
		const said = row ? cells[cells.length - 2] : (line.match(/FIXED [^|]*$/) || [''])[0];
		const shas = said.match(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g) || [];
		const real = (s) => { const sha = git('rev-parse', '-q', '--verify', `${s}^{commit}`).stdout.trim(); return sha && git('merge-base', '--is-ancestor', sha, head).status === 0; };
		if (!/^FIXED\b/.test(said) || !shas.length || !shas.every(real)) faults.push(`${r.f}: a high or critical finding is not closed by a commit in this branch: ${line.trim().slice(0, 100)}`);
	}
	return faults;
}

// The paths a finding names: file names with an ending, and in its own Where cell any word with a slash.
function namedPaths(text, inWhere) {
	return String(text).replace(/\\/g, '/').split(/[\s,;()<>|"'`*]+/)
		.map((t) => t.replace(/(:\d|#L\d).*$/, '').replace(/^\.\//, '').replace(/[.:]+$/, ''))
		.filter((t) => (/[\w-]\.[A-Za-z]\w{0,7}$/.test(t) && !/^(e\.g|i\.e)$/i.test(t)) || (inWhere && t.includes('/')))
		.map((t) => t.replace(/\/+$/, '').toLowerCase());
}

// No finding of any severity stays OPEN on a file the PR changes. A finding passes only when it names a path and none
// of those it names is changed; one that names no readable path could be about any of them.
function openFindings(r, files) {
	const SEVERITY = /\b(critical|high|medium|low)\b(?!-)/i;
	const changed = files && files.map((f) => f.toLowerCase());
	// The text is searched for each changed path whole too, so a name with spaces is not lost to the word split.
	const touches = (text, inWhere) => {
		const paths = namedPaths(text, inWhere);
		const said = text.replace(/\\/g, '/').toLowerCase();
		return !changed || !paths.length || changed.some((f) => said.includes(f) || paths.some((p) => f === p || f.endsWith(`/${p}`) || f.startsWith(`${p}/`)));
	};
	const lines = r.text.split('\n');
	const faults = [];
	let cols = null;
	lines.forEach((raw, i) => {
		const line = raw.trim();
		let sev = '';
		let where = line;
		let inWhere = false;
		if (line.startsWith('|')) {
			// Underscores stay: __init__.py is a file name, not emphasis.
			const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replace(/^[*`]+|[*`]+$/g, ''));
			if (/^\|[\s|:-]+\|$/.test((lines[i + 1] || '').trim())) {
				const at = (re) => cells.findIndex((c) => re.test(c));
				cols = { sev: at(/^severity$/i), where: at(/^(where|file|files|location)$/i), state: at(/^(disposition|state|status)$/i) };
				return;
			}
			if (/^\|[\s|:-]+\|$/.test(line)) return;
			sev = cols && cols.sev >= 0 ? ((cells[cols.sev] || '').match(SEVERITY) || [''])[0] : cells.find((c) => /^(critical|high|medium|low)$/i.test(c)) || '';
			const open = cols && cols.state >= 0 ? /^(open\b|$)/i.test(cells[cols.state] || '') : cells.some((c) => /^OPEN\b/.test(c));
			if (!sev || !open) return;
			if (cols && cols.where >= 0) {
				where = cells[cols.where] || '';
				inWhere = true;
			}
		} else {
			cols = null;
			const bullet = line.match(/^[-*] \*\*[^*]*\((critical|high|medium|low)\b[^*]*\*\*/i);
			if (!bullet || !/\bOPEN\b/.test(line)) return;
			sev = bullet[1];
		}
		if (touches(where, inWhere)) faults.push(`${r.f}: an open ${sev.toLowerCase()} finding on a file this PR changes: ${line.slice(0, 100)}`);
	});
	return faults;
}

// The records the sweep still lacks come back as missing; what is wrong with the ones there come back as faults.
function sweepFaults({ cwd, config, branch, head, git, run, baseRef, files }) {
	const wrong = (...faults) => ({ missing: [], faults });
	const lacks = (...missing) => ({ missing, faults: [] });
	const audit = path.join(config, 'skills', 'pre-pr-sweep', 'audit.mjs');
	if (!fs.existsSync(audit)) return wrong(`no sweep audit at ${audit}: install the kit's user layer`);
	const { broken, clearings } = approvals(git);
	if (broken) return wrong(`the approval log was changed by hand at line ${broken}: this merge is the owner's`);
	// The sweep folder is the project's (adapter A22), so the log's contracts name it.
	const dirs = [...new Set([path.join(cwd, 'reports', 'sweeps'), ...clearings.map((c) => path.dirname(c.contract))])];
	const onBranch = new RegExp(`(^|[\\s\`(])${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s\`,;:)])`);
	const named = dirs.flatMap((dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => f.endsWith('.md')).map((f) => {
		const text = fs.readFileSync(path.join(dir, f), 'utf8');
		const covers = (text.match(/\*\*Covers:\*\*\s*`?([0-9a-f]{7,40})\b/) || [])[1];
		const tier = (text.match(/\*\*Tier:\*\*\s*([a-z ]+)/i) || [])[1];
		return { f, file: path.join(dir, f), text, covers, tier: tier?.trim().toLowerCase(), named: text.split('\n').slice(0, 20).some((l) => onBranch.test(l)) };
	})).filter((r) => r.named);
	if (!named.length) return lacks(`no sweep report names the branch ${branch}, in ${dirs.join(' or ')}`);
	// The nearest covered commit at or before the head is the one that counts, and every report on it must pass, so a
	// clean file cannot stand in front of one with an open finding.
	const covered = named.flatMap((r) => {
		if (!r.covers) return [];
		const sha = git('rev-parse', '-q', '--verify', `${r.covers}^{commit}`).stdout.trim();
		if (!sha || git('merge-base', '--is-ancestor', sha, head).status !== 0) return [];
		return [{ ...r, sha, ahead: Number(git('rev-list', '--count', `${sha}..${head}`).stdout.trim()) }];
	});
	if (!covered.length) return lacks(`no sweep report for ${branch} names a Covers commit at or before the head (a line "**Covers:** <sha>")`);
	const nearest = Math.min(...covered.map((r) => r.ahead));
	const reports = covered.filter((r) => r.ahead === nearest);
	const best = reports[0];
	// Every report on this branch, not only the nearest: a later clean one does not close an earlier high.
	const faults = covered.flatMap((r) => [...openHighs(r, head, git), ...openFindings(r, files)]);
	const missing = [];
	// A report is typed by the session, so what it claims is held to the log.
	// The whole commit, never a short prefix: seven hex digits are few enough to match a commit made to match.
	const clearing = clearings.filter((c) => c.head === best.sha).pop();
	if (!clearing) missing.push(`the sweep at ${best.sha.slice(0, 12)} was never cleared: no approval in the log names that commit`);
	else if (clearing.t3) faults.push(`the sweep at ${best.sha.slice(0, 12)} was closed with T3 receipts (the lead's word, not a harness transcript): this merge is the owner's`);
	else if (!clearing.ran) missing.push(`the sweep at ${best.sha.slice(0, 12)} has no reviewer outcome in the log: none ran, or it was cut short`);
	for (const r of reports) {
		if (clearing && r.tier !== clearing.tier) faults.push(`${r.f} names tier ${r.tier || 'none'}; the sweep was cleared as ${clearing.tier}`);
		if (/ACCEPTED owner/.test(r.text)) faults.push(`${r.f} carries an owner acceptance: a session can type one, so this merge is the owner's`);
		if (r.text.split('\n').some((l) => /align|version goal|version-goal/i.test(l) && /\bNO\b/.test(l) && !/\bYES\b/.test(l))) faults.push(`${r.f} gives the version goal as NO`);
	}
	const sb = sweepBindFaults({ git, head, sweepSha: best.sha, baseRef });
	faults.push(...sb.faults);
	const bind = sb.bind;
	for (const r of reports) {
		const a = run(process.execPath, [audit, r.file], cwd);
		if (a.status !== 0) faults.push(`sweep report ${r.f} fails its audit: ${a.stdout.trim().split('\n').join('; ')}`);
	}
	return { missing, faults, bind };
}

// C5b, the merge gate's half: closeout.mjs deltaReviewOf accepts sweep.deltaReview = {from, to, reviewers: 1, outcome:
// 'pass'} in the head's docs/builds/<version>.json; this reads the same record from the head's committed tree
// and agrees with it. Returns { valid, files }: files is the set of test files changed between the swept commit and `to`
// (only tests under tests/*.test.mjs excluding RISKY paths are covered); anything else after the sweep stays unreviewed.
const C5B_TEST_RE = /^tests\/.*\.test\.mjs$/;
const C5B_RISKY_RE = /(?:^|\/)(?:\.gitattributes|\.gitignore|harness\.mjs|\.map\.json)$/i;
function deltaCover(git, head, sweepSha, baseRef) {
	const none = { valid: false, files: new Set(), to: null, record: null };
	const ver = git('show', `${head}:VERSION`);
	const v = ver.status === 0 ? ver.stdout.trim() : '';
	if (!/^\d+\.\d+\.\d+$/.test(v)) return none;
	const raw = git('show', `${head}:docs/builds/${v}.json`);
	if (raw.status !== 0) return none;
	let dr;
	try { dr = JSON.parse(raw.stdout).sweep.deltaReview; } catch { return none; }
	if (!dr || typeof dr !== 'object' || dr.reviewers !== 1 || dr.outcome !== 'pass') return none;
	const commit = (rev) => (typeof rev === 'string' && rev ? git('rev-parse', '-q', '--verify', `${rev}^{commit}`).stdout.trim() : '');
	const [from, to] = [commit(dr.from), commit(dr.to)];
	if (!from || !to || from !== sweepSha) return none;
	if (git('merge-base', '--is-ancestor', from, to).status !== 0 || git('merge-base', '--is-ancestor', to, head).status !== 0) return none;
	const range = changedSince(git, from, to, baseRef);
	if (!range) return none;
	// The record that names the review is itself written after the sweep, so it is excused once the review is valid.
	return { valid: true, files: new Set(range.filter((f) => C5B_TEST_RE.test(f) && !C5B_RISKY_RE.test(f))), to, record: `docs/builds/${v}.json` };
}

/**
 * R1 + C5b: the faults of what changed after the swept commit. The sweep is bound to (codeTreeSha, semverTier): an
 * unreadable tier on either side fails closed; a sweep made before any bump ('none') covers the bump that follows but
 * not a bump of another size than its own; a moved code tree needs a valid sweep.deltaReview, and only the test files its
 * range holds count as reviewed (files changed after its `to` still need review).
 *
 * Returns:
 *     { faults, bind }
 */
export function sweepBindFaults({ git, head, sweepSha, baseRef }) {
	const faults = [];
	const at = sweepSha.slice(0, 12);
	const bind = bindKey(git, head, baseRef);
	const swept = bindKey(git, sweepSha, baseRef);
	if (bind.semverTier === 'unknown' || swept.semverTier === 'unknown') {
		faults.push(`the semver tier cannot be read (sweep ${at}: ${swept.semverTier}, head: ${bind.semverTier}): the sweep is bound to its tier, so this merge is the owner's`);
	} else if (swept.semverTier !== 'none' && swept.semverTier !== bind.semverTier) {
		faults.push(`the sweep at ${at} saw a ${swept.semverTier} bump and the head carries a ${bind.semverTier} one: the sweep is bound to its semver tier, so this merge is the owner's`);
	}
	const changed = changedSince(git, sweepSha, head, baseRef);
	if (!changed) faults.push('git could not list what changed after the sweep');
	const cover = deltaCover(git, head, sweepSha, baseRef);
	const stillOpen = cover.valid ? new Set(changedSince(git, cover.to, head, baseRef) || changed || []) : new Set();
	const after = (changed || []).filter((f) => !AFTER_SWEEP.includes(f) && !(cover.valid && (f === cover.record || (cover.files.has(f) && !stillOpen.has(f)))));
	if (after.length) faults.push(`changed after the sweep covered ${at} and never reviewed: ${after.join(', ')}. Under the one-sweep loop a fix after the sweep rides on its failing-first test and CI (or a 1-reviewer sweep.deltaReview of the test files), and this merge is the owner's`);
	if (!bind.codeTreeSha || !swept.codeTreeSha) {
		faults.push(`the code tree hash at the head or sweep ${at} could not be read: this merge is the owner's`);
	} else if (bind.codeTreeSha !== swept.codeTreeSha && (changed === null || changed.some((f) => !AFTER_SWEEP.includes(f))) && !cover.valid) {
		faults.push(`the code tree at the head is not the one sweep ${at} saw, and no valid sweep.deltaReview covers the difference: this merge is the owner's`);
	}
	return { faults, bind };
}

/**
 * R1: what a sweep clearing is keyed on at a commit: the sha of its code tree (every file but the build's record files,
 * which closeout.mjs RECORD_PATHS names, and docs/builds), and the semver tier its VERSION shows against the base.
 *
 * Args:
 *     git: the git runner
 *     rev: the commit
 *     baseRef: the base the bump is measured from, or none
 *
 * Returns:
 *     { codeTreeSha, semverTier }: tier is major, minor, patch, none, or unknown when git or VERSION cannot say
 */
export function bindKey(git, rev, baseRef) {
	const readVersion = (ref) => {
		if (!ref || git('rev-parse', '-q', '--verify', `${ref}^{commit}`).status !== 0) return { state: 'unreadable', parts: null };
		if (git('cat-file', '-e', `${ref}:VERSION`).status !== 0) return { state: 'absent', parts: null };
		const r = git('show', `${ref}:VERSION`);
		const m = r.status === 0 ? /^(\d+)\.(\d+)\.(\d+)\s*$/.exec(r.stdout) : null;
		return m ? { state: 'ok', parts: m.slice(1).map(Number) } : { state: 'malformed', parts: null };
	};
	const [nowR, wasR] = [readVersion(rev), baseRef ? readVersion(baseRef) : { state: 'unreadable', parts: null }];
	const now = nowR.parts;
	const was = wasR.parts;
	let semverTier = 'unknown';
	if (now && was) semverTier = now[0] !== was[0] ? 'major' : now[1] !== was[1] ? 'minor' : now[2] !== was[2] ? 'patch' : 'none';
	else if (nowR.state === 'absent' && wasR.state === 'absent') semverTier = 'none';
	else if (now && wasR.state === 'absent') semverTier = now[0] > 0 ? 'major' : now[1] > 0 ? 'minor' : 'patch';
	const tree = git('ls-tree', '-r', '-z', rev);
	let codeTreeSha = '';
	if (tree.status === 0) {
		const skip = new Set(RECORD_PATHS(now ? now.join('.') : ''));
		const rows = tree.stdout.split('\0').filter(Boolean).filter((row) => {
			const at = row.slice(row.indexOf('\t') + 1);
			return !skip.has(at) && !at.startsWith('docs/builds/');
		});
		codeTreeSha = crypto.createHash('sha256').update(rows.join('\0')).digest('hex');
	}
	return { codeTreeSha, semverTier };
}

/**
 * C2c: a PR may take at most `max` pushes after it was marked ready. Pushes are counted by timeline order (a run of
 * consecutive commits is one push, a force-push or an explicit push event is one), never by commit dates.
 *
 * Args:
 *     opts: { pr, timeline, max }
 *
 * Returns:
 *     fault strings; empty when the count is within the limit or the PR was never marked ready
 */
export function readyPushFaults({ pr, timeline = null, runs = null, max = 2 }) {
	if (!Array.isArray(timeline)) return [];
	// Timeline order + server-timestamped check/workflow runs, never commit dates: committer.date can be backdated past ready.
	let readyAt = -1;
	timeline.forEach((ev, i) => { if (ev && ev.event === 'ready_for_review') readyAt = i; });
	if (readyAt < 0) return [];
	const after = timeline.slice(readyAt + 1).filter((ev) => ev && typeof ev === 'object');
	const explicit = after.filter((ev) => ['push', 'pushed', 'synchronize'].includes(ev.event)).length;
	const forced = after.filter((ev) => ev.event === 'head_ref_force_pushed').length;
	let commitRuns = 0;
	let inRun = false;
	for (const ev of after) {
		if (ev.event === 'committed') {
			if (!inRun) commitRuns++;
			inRun = true;
		} else inRun = false;
	}
	const timelinePushes = forced + (explicit > 0 ? explicit : commitRuns);
	let serverPushes = 0;
	const readyMs = Date.parse(timeline[readyAt]?.created_at || '');
	if (Array.isArray(runs) && Number.isFinite(readyMs)) {
		const shas = new Set();
		for (const r of runs) {
			if (!r || typeof r !== 'object') continue;
			const ms = Date.parse(r.created_at || '');
			if (Number.isFinite(ms) && ms > readyMs && typeof r.head_sha === 'string' && r.head_sha) shas.add(r.head_sha);
		}
		const unrunForced = after.filter((ev) => ev.event === 'head_ref_force_pushed' && (!ev.commit_id || !shas.has(ev.commit_id))).length;
		serverPushes = shas.size + unrunForced;
	}
	const pushes = Math.max(timelinePushes, serverPushes);
	return pushes > max ? [`PR ${pr} took ${pushes} pushes after it was marked ready, and the policy is at most ${max}: finish the work as a draft, then mark it ready`] : [];
}

// The PR-body audit and the files it imports, copied to a temp folder: from the base tree (.claude/, or project/.claude/
// in the kit's own source), else from the installed user layer. A kit-local project keeps .claude/ out of git, and
// its folder on disk is the session's to edit, so it is never read.
function baseAudit(git, baseRef, name, config) {
	for (const dir of ['.claude', 'project/.claude']) {
		if (git('cat-file', '-e', `${baseRef}:${dir}/${name}`).status !== 0) continue;
		return copied((tmp) => {
			for (const f of git('ls-tree', '--name-only', `${baseRef}:${dir}`).stdout.split('\n').filter((n) => /\.(mjs|cjs|json)$/.test(n))) {
				fs.writeFileSync(path.join(tmp, f), git('show', `${baseRef}:${dir}/${f}`).stdout);
			}
		}, name);
	}
	const installed = path.join(config, 'kit-tools', 'audits');
	if (!fs.existsSync(path.join(installed, name))) return null;
	return copied((tmp) => {
		for (const f of fs.readdirSync(installed)) fs.copyFileSync(path.join(installed, f), path.join(tmp, f));
	}, name);
}

// A copy that fails part way removes its folder before the error goes on; the caller removes it after a good one.
function copied(fill, name) {
	const tmp = kitTemp.makeTemp('merge-gate-');
	try {
		fill(tmp);
	} catch (e) {
		kitTemp.removeTemp(tmp);
		throw e;
	}
	return { tmp, script: path.join(tmp, name) };
}

// The audits read these from the working copy, so a file the base does not hold could turn a check off. One kept out
// of git on purpose (ignored or excluded) is the project's own, as its kit is.
const AUDIT_SETTINGS = ['.kit/version-bump.json', '.kit/pr-body.json'];
function settingFaults({ cwd, baseRef, git }) {
	return AUDIT_SETTINGS.flatMap((f) => {
		const disk = path.join(cwd, f);
		if (!fs.existsSync(disk)) return [];
		const base = git('show', `${baseRef}:${f}`);
		if (base.status === 0) return base.stdout.replace(/\r\n/g, '\n') === fs.readFileSync(disk, 'utf8').replace(/\r\n/g, '\n') ? [] : [`${f} differs from ${baseRef}: the audit would read a setting not on the base`];
		// Ignored by a rule the base holds (.gitignore) is the project's choice; by this clone's own exclude file it is
		// a session's, and any session can write it.
		const why = git('check-ignore', '-v', f);
		if (why.status !== 0) return [`${f} is not on the base: the audit would read a setting not on the base`];
		return /(^|[\\/])info[\\/]exclude:/i.test(why.stdout) ? [`${f} is kept out of git only in this clone (info/exclude): the audit would read a setting the base does not hold`] : [];
	});
}

// `gh api` keeps to the default host while `gh pr view` follows the remote, so a repo read must prove it is the PR's.
const isPrRepo = (repo, url) => String(url || '').toLowerCase().startsWith(`${String(repo.html_url || '').toLowerCase()}/pull/`) && REPO_NAME.test(String(repo.full_name || ''));

/**
 * Fetch a base branch and hold it to the tip GitHub reports, so what is judged is GitHub's base whatever the checkout's
 * remotes, refs and grafts say. Later reads use the sha: a short name can resolve to a tag or branch made here.
 *
 * Returns:
 *     { tip } or { fault }
 */
function pinBase({ git, gh, repo, base, cwd }) {
	const grafts = path.resolve(cwd, git('rev-parse', '--git-path', 'info/grafts').stdout.trim() || '.git/info/grafts');
	if (fs.existsSync(grafts)) return { fault: `${grafts} rewrites history for git, so no diff here can be trusted: remove it` };
	const tracking = `refs/remotes/origin/${base}`;
	if (git('fetch', '--quiet', 'origin', `+refs/heads/${base}:${tracking}`).status !== 0) return { fault: `could not fetch ${base} from origin, so the base would be stale` };
	const tip = (json(gh('api', `repos/${repo}/branches/${encodeURIComponent(base)}`)) || {}).commit?.sha;
	if (typeof tip !== 'string' || !SHA.test(tip)) return { fault: `gh could not read the tip of ${base}, so nothing can be judged against it` };
	const local = git('rev-parse', '--verify', '--quiet', tracking).stdout.trim();
	if (tip !== local) return { fault: `origin/${base} is at ${local.slice(0, 12) || 'nothing'}, and GitHub's base is at ${tip.slice(0, 12)}: run the gate again in case it just moved, else check that origin is this repo` };
	return { tip };
}

function bodyFaults({ cwd, config, body, title, number = '', baseRef, git, run }) {
	// Every title is type: subject since 1.25.0, so the body says its format, as CI's PR body job reads it: a Standard
	// body has a "### Summary" section (the build 13 sweep: picked by its title, every Standard body met the Lean audit).
	const name = /^### (Summary|Visuals)$/m.test(String(body).replace(/\r\n?/g, '\n')) ? 'pr-body-audit.mjs' : 'pr-body-audit-lean.mjs';
	const found = baseAudit(git, baseRef, name, config);
	if (!found) return [`${baseRef} has no ${name}, and no installed copy in ${path.join(config, 'kit-tools', 'audits')}: install the kit's user layer`];
	try {
		const file = path.join(found.tmp, 'pr-body.md');
		fs.writeFileSync(file, body);
		// The version check reads the diff against PR_BASE: the pinned commit, never a short name a clone can move.
		// The PR's number, as CI passes it, so the squash suffix is counted at its real length (the 1.28.0 sweep).
		const r = run(process.execPath, [found.script, file, title, ...(/^\d+$/.test(number) ? [number] : [])], cwd, { PR_BASE: baseRef });
		return r.status === 0 ? [] : [`the live PR body fails ${name}: ${(r.stdout + r.stderr).trim().split('\n').filter((l) => /FAIL|fault|must|no /i.test(l)).slice(0, 8).join('; ') || 'see the audit'}`];
	} finally {
		kitTemp.removeTemp(found.tmp);
	}
}

// REL-SVG twin begin
// The same text sits in project/.claude/release-check.mjs and user/kit-tools/merge-gate.mjs: each is a standalone script, so
// neither imports the other. tests/release-visuals-gate.test.mjs fails if the two differ by one byte.
// Why it exists: docs/builds/<ver>.json is written before the merge, so a picture pinned from it holds the PR's sha; the
// notes go live after the merge, against the tag's own commit. The live notes are judged against the v<ver> pictures the
// tag's commit holds. Raw lines only, no markdown parse and no comment tracking: a comment, a fence or an odd heading
// cannot move where the Visuals section is judged to sit. It applies from REL_VIS_FLOOR (a code constant, no env override);
// older releases were pinned to a PR sha and stay as shipped.
export const REL_VIS_FLOOR = [2, 6, 1];
const REL_VIS_SHA = /^[0-9a-f]{40}$/;

/** True when a release version is at or above REL_VIS_FLOOR. */
export function releaseVisualsApplies(version) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? ''));
	if (!m) return false;
	const p = [Number(m[1]), Number(m[2]), Number(m[3])];
	for (let i = 0; i < 3; i++) if (p[i] !== REL_VIS_FLOOR[i]) return p[i] > REL_VIS_FLOOR[i];
	return true;
}

// visuals.mjs isReleaseVisualPath, inline: .svg or .png under v<ver>- or v<ver>/, never a readme-* file.
const relVisPath = (relPath, version) => {
	const ver = String(version || '').replace(/^v/, '');
	if (!/^\d+\.\d+\.\d+$/.test(ver)) return false;
	const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
	const under = norm.startsWith('docs/visuals/') ? norm.slice('docs/visuals/'.length) : norm;
	if (!under || under.includes('..') || /^readme-.*\.(?:svg|png)$/i.test(under.split('/').pop())) return false;
	const prefix = `v${ver}`;
	const rest = under.toLowerCase().startsWith(`${prefix}-`) || under.toLowerCase().startsWith(`${prefix}/`) ? under.slice(prefix.length + 1) : '';
	return Boolean(rest) && !rest.startsWith('/') && /\.(?:svg|png)$/i.test(rest);
};

/**
 * The v<ver> pictures one tag's commit holds, read from GitHub's tree API (no clone, no fetch).
 *
 * Args:
 *     readTree: (treeSha, deep) => the tree API's JSON ({ tree, truncated }), or null when it cannot be read
 *     rootTree: the tag commit's tree sha
 *     version: the release version
 *
 * Returns:
 *     { ok: true, paths } (docs/visuals/... paths, sorted; none is a valid answer), or { ok: false, why, paths: [] }
 */
export function listReleaseVisualsAtTag(readTree, rootTree, version) {
	const ver = String(version ?? '').replace(/^v/, '');
	const bad = (why) => ({ ok: false, why, paths: [] });
	if (!/^\d+\.\d+\.\d+$/.test(ver)) return bad('the release version is not X.Y.Z, so its pictures cannot be listed');
	if (!REL_VIS_SHA.test(String(rootTree))) return bad(`the commit of v${ver} has no readable tree, so its pictures cannot be listed`);
	// One folder level at a time, so the deep read is only docs/visuals and a huge repo cannot truncate it.
	const child = (sha, name) => {
		const t = readTree(sha, false);
		if (!t || t.truncated || !Array.isArray(t.tree)) return null;
		const e = t.tree.find((x) => x && x.path === name);
		if (!e) return { sha: null };
		return e.type === 'tree' && REL_VIS_SHA.test(String(e.sha)) ? { sha: e.sha } : null;
	};
	const docs = child(rootTree, 'docs');
	if (!docs) return bad(`the tree of v${ver} could not be read, so its pictures cannot be listed`);
	if (!docs.sha) return { ok: true, paths: [] };
	const vis = child(docs.sha, 'visuals');
	if (!vis) return bad(`docs of v${ver} could not be read, so its pictures cannot be listed`);
	if (!vis.sha) return { ok: true, paths: [] };
	const deep = readTree(vis.sha, true);
	if (!deep || deep.truncated || !Array.isArray(deep.tree)) return bad(`docs/visuals of v${ver} could not be read in full, so its pictures cannot be listed`);
	const paths = deep.tree.filter((x) => x && x.type === 'blob' && typeof x.path === 'string').map((x) => `docs/visuals/${x.path}`).filter((p) => relVisPath(p, ver)).sort();
	return { ok: true, paths };
}

/**
 * Judge live release notes against the tag's own commit. When the tag holds no v<ver> picture, nothing is asked. When it
 * holds some, the notes carry exactly one "## Visuals" line, every picture in it sits alone in its paragraph pinned to
 * https://github.com/<slug>/raw/<sha>/<path> (sha: the tag's commit; path: a picture the tag holds), and every picture the
 * tag holds is embedded. Everything from the first line to the end of the section is free of "<" and code fences.
 *
 * Args:
 *     opts: { body, version, slug, sha, paths }; paths comes from listReleaseVisualsAtTag
 *
 * Returns:
 *     The faults, plain lines (empty when the notes pass), each with the pin that would fix it where one is known.
 */
export function releaseVisualsFaults({ body, version, slug, sha, paths }) {
	const ver = String(version ?? '').replace(/^v/, '');
	const list = Array.isArray(paths) ? paths : [];
	if (!list.length) return [];
	const faults = [];
	const say = (n, why) => faults.push(n ? `line ${n}: Visuals: ${why}` : `Visuals: ${why}`);
	if (!REL_VIS_SHA.test(String(sha))) say(0, `the commit of v${ver} is not a full lowercase sha, so no picture can be pinned to it`);
	if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(String(slug ?? ''))) say(0, 'the repo is empty or not owner/name, so no picture can be pinned to it');
	if (faults.length) return faults;
	const owner = slug.toLowerCase();
	const have = new Set(list);
	const pin = (p) => `https://github.com/${slug}/raw/${sha}/${p}`;
	const lines = String(body ?? '').split(/\r\n|\r|\n/);
	const blank = (l) => /^[ \t]*$/.test(l);
	const heads = [];
	lines.forEach((l, i) => {
		if (/^## Visuals[ \t]*$/.test(l)) heads.push(i);
		else if (/^ {0,3}#{1,6}[ \t]*Visuals\b/i.test(l)) say(i + 1, 'only a plain "## Visuals" line starts the section, not this heading');
	});
	if (heads.length !== 1) {
		say(heads.length > 1 ? heads[1] + 1 : 0, `${heads.length} "## Visuals" sections: v${ver}'s notes carry exactly one, with ![Chart: <what it shows>](${pin(list[0])}) for each picture the tag holds`);
		return faults;
	}
	const h = heads[0];
	// The section ends at the next H1 or H2 line (a bare ## included) or at a setext underline, judged on raw lines.
	let end = -1;
	let endKind = '';
	for (let i = h + 1; i < lines.length; i++) {
		if (/^ {0,3}#{1,2}(?:[ \t]|$)/.test(lines[i])) { end = i; endKind = 'heading'; break; }
		if (/^ {0,3}(?:=+|-{2,})[ \t]*$/.test(lines[i])) { end = i; endKind = 'heading underline'; break; }
	}
	const last = end < 0 ? lines.length - 1 : end;
	// The prefix is held too: a "<" or a fence opener before the section can hide or reshape it.
	for (let i = 0; i <= last; i++) {
		if (lines[i].includes('<')) say(i + 1, 'a "<" at or before the end of the Visuals section: HTML, a comment or an autolink can hide a picture');
		if (lines[i].split(/[\u2028\u2029]/).some((s) => /^ {0,3}(?:`{3,}|~{3,})/.test(s))) say(i + 1, 'a code fence at or before the end of the Visuals section can hide the section');
	}
	if (end >= 0 && !blank(lines[end - 1])) say(end + 1, `no blank line before the ${endKind} that ends the Visuals section`);
	const stop = end < 0 ? lines.length : end;
	const seen = new Set();
	for (let i = h + 1; i < stop;) {
		if (blank(lines[i])) { i++; continue; }
		let j = i;
		while (j < stop && !blank(lines[j])) j++;
		const para = lines.slice(i, j);
		para.forEach((l, k) => {
			const n = i + k + 1;
			if (/[\u2028\u2029]/.test(l)) say(n, 'a line separator character inside the section');
			if (l.includes('`')) say(n, 'a backtick inside the section');
			if (l.includes('~~~')) say(n, 'a ~~~ inside the section');
			if (/^ {0,3}\[[^\]]*\]:/.test(l)) say(n, 'a link reference definition inside the section');
			if (/^ {0,3}>/.test(l)) say(n, 'a quote inside the section');
			if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(l)) say(n, 'a list inside the section');
			if (/^(?: {4}| {0,3}\t)/.test(l)) say(n, 'an indented line inside the section');
		});
		if (para.some((l) => l.includes('!['))) {
			const m = para.length === 1 ? /^!\[([^\[\]\\\r\n\u2028\u2029]+)\]\(([^\s()<>`\\]+)\)$/.exec(para[0]) : null;
			if (!m) say(i + 1, 'a picture sits alone in its own paragraph as ![alt](url) at column 0, with a plain alt (no [ ] or \\) and no link, title or text around it');
			else {
				const url = m[2];
				const parts = url.startsWith('https://github.com/') ? url.slice('https://github.com/'.length).split('/') : null;
				let why = null;
				if (!parts) why = 'a picture is a https://github.com/<owner>/<repo>/raw/<sha>/<path> link (raw.githubusercontent.com is refused)';
				else if (parts.length < 5 || parts[2] !== 'raw') why = 'a picture is a https://github.com/<owner>/<repo>/raw/<sha>/<path> link';
				else if (`${parts[0]}/${parts[1]}`.toLowerCase() !== owner) why = `a picture from ${parts[0].slice(0, 40)}/${parts[1].slice(0, 40)}, not ${slug}`;
				else if (parts[3] !== sha) why = `a picture pinned to ${parts[3].slice(0, 12)}, not v${ver}'s commit ${sha.slice(0, 12)}: pin it to ${sha}`;
				else if (!have.has(parts.slice(4).join('/'))) why = `${parts.slice(4).join('/').slice(0, 80)} is not a v${ver} picture the tag holds`;
				else seen.add(parts.slice(4).join('/'));
				if (why) say(i + 1, why);
			}
		}
		i = j;
	}
	for (const p of list) if (!seen.has(p)) say(h + 1, `${p} is at v${ver} and not embedded: add ![Chart: <what it shows>](${pin(p)})`);
	return faults;
}
// REL-SVG twin end

// REL-SVG: the live notes' pictures against the tag's own commit (releaseVisualsFaults, above). It applies from REL_VIS_FLOOR;
// a read it cannot make is a fault, never a pass.
function visualsFaultsOf({ gh, tag, body }) {
	const ver = tag.replace(/^v/, '');
	if (!releaseVisualsApplies(ver)) return [];
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(tag) || tag.includes('..')) return ['Visuals: the tag name is not a plain name, so its commit cannot be read'];
	const repo = json(gh('api', 'repos/{owner}/{repo}'));
	const slug = repo && typeof repo.full_name === 'string' ? repo.full_name : '';
	if (!REPO_NAME.test(slug)) return [`Visuals: the repo of release ${tag} could not be read, so its pictures cannot be checked`];
	const c = json(gh('api', `repos/${slug}/commits/refs/tags/${tag}`));
	const sha = c && c.sha;
	const tree = c && c.commit && c.commit.tree && c.commit.tree.sha;
	if (!SHA.test(String(sha)) || !SHA.test(String(tree))) return [`Visuals: the commit of tag ${tag} could not be read from GitHub, so its pictures cannot be checked`];
	const listed = listReleaseVisualsAtTag((t, deep) => json(gh('api', `repos/${slug}/git/trees/${t}${deep ? '?recursive=1' : ''}`)), tree, ver);
	if (!listed.ok) return [`Visuals: ${listed.why}`];
	return releaseVisualsFaults({ body, version: ver, slug, sha, paths: listed.paths });
}

/**
 * Audit a published body as it reads live (I21).
 *
 * Returns:
 *     { ok, faults }
 */
export function live({ kind, id, cwd, config = configDir(), run = realRun }) {
	const git = (...a) => run('git', [...NO_HOOKS, ...a], cwd);
	const gh = (...a) => run('gh', a, cwd);
	// The audits run as children here too, so the same planted-tool stop as check().
	const planted = fs.readdirSync(cwd).filter((f) => ROOT_TOOL.test(f));
	if (planted.length) return { ok: false, faults: [`a program named like a tool sits at the repo root, and would run in place of it: ${planted.join(', ')}`] };
	if (kind === 'pr') {
		const p = json(gh('pr', 'view', String(id), '--json', 'title,body,baseRefName,url'));
		if (!p) return { ok: false, faults: [`gh could not read PR ${id}`] };
		const repo = json(gh('api', 'repos/{owner}/{repo}'));
		if (!repo || !isPrRepo(repo, p.url)) return { ok: false, faults: [`the repo read is not the repo of PR ${id} (${p.url})`] };
		const pinned = pinBase({ git, gh, repo: repo.full_name, base: p.baseRefName, cwd });
		if (pinned.fault) return { ok: false, faults: [pinned.fault] };
		const faults = bodyFaults({ cwd, config, body: p.body || '', title: p.title || '', number: String(id), baseRef: pinned.tip, git, run });
		return { ok: !faults.length, faults };
	}
	if (kind === 'release') {
		const r = json(gh('release', 'view', String(id), '--json', 'body,tagName'));
		if (!r) return { ok: false, faults: [`gh could not read release ${id}`] };
		// REL-SVG: pictures are judged against the tag's own commit as well as by the audit; both are reported at once.
		const visual = visualsFaultsOf({ gh, tag: String(r.tagName), body: r.body || '' });
		const audit = path.join(config, 'skills', 'release-notes', 'audit.mjs');
		if (!fs.existsSync(audit)) return { ok: false, faults: [`no release-notes audit at ${audit}`, ...visual] };
		const tmp = kitTemp.makeTemp('merge-gate-');
		try {
			const file = path.join(tmp, 'release.md');
			fs.writeFileSync(file, r.body || '');
			const a = run(process.execPath, [audit, file, String(r.tagName).replace(/^v/, '')], cwd);
			const faults = [...visual, ...(a.status === 0 ? [] : a.stdout.trim().split('\n'))];
			return { ok: faults.length === 0, faults };
		} finally {
			kitTemp.removeTemp(tmp);
		}
	}
	return { ok: false, faults: ['live takes pr <n> or release <tag>'] };
}

// One log per repo, in the common git folder, where the pre-push hook reads it from any worktree.
// Armed in the log, with no disarm after it: read beside a host showing auto-merge off, it means someone else stopped it.
function stoppedOutside(cwd, run, pr) {
	let armed = false;
	let text = '';
	try { text = fs.readFileSync(gateLog(cwd, run), 'utf8'); } catch { return false; }
	for (const line of text.split('\n')) {
		const [, kind, what] = line.split(' ');
		if (kind === 'ARMED' && String(what).endsWith(`/${pr}`)) armed = true;
		if (kind === 'DISARMED' && what === String(pr)) armed = false;
	}
	return armed;
}

/**
 * What the gate holds now, for a session or the owner to read at any time (handoff item 16): whether the kill switch
 * is set, and each PR armed in this repo's log with no disarm after it.
 *
 * Returns:
 *     { killSwitch, armed: [{ pr, url, sha, unread }] }
 */
export function status({ cwd, config = configDir(), run = realRun }) {
	const armed = new Map();
	let text = '';
	try { text = fs.readFileSync(gateLog(cwd, run), 'utf8'); } catch { /* no log: nothing was ever armed here */ }
	for (const line of text.split('\n')) {
		const [, kind, what, sha, rest] = line.split(' ');
		if (kind === 'ARMED') armed.set(String(what).split('/').pop(), { pr: String(what).split('/').pop(), url: what, sha, unread: rest === 'unread' });
		if (kind === 'DISARMED') armed.delete(what);
	}
	return { killSwitch: Boolean(killed(config)), armed: [...armed.values()] };
}

const gateLog = (cwd, run) => path.join(path.resolve(cwd, run('git', [...NO_HOOKS, 'rev-parse', '--path-format=absolute', '--git-common-dir'], cwd).stdout.trim() || '.git'), 'kit-merge-gate.log');

/**
 * Check, and on GO arm auto-merge pinned to the checked head, read it back and log it.
 *
 * Returns:
 *     { armed, faults, facts }, and owed on a NO GO
 */
export function arm({ pr, cwd, config = configDir(), run = realRun, now = () => new Date().toISOString() }) {
	const res = check({ pr, cwd, config, run, now });
	const gitDir = path.resolve(cwd, run('git', [...NO_HOOKS, 'rev-parse', '--git-dir'], cwd).stdout.trim() || '.git');
	const triage = path.join(gitDir, 'kit-merge-gate-triage.md');
	if (!res.go) {
		fs.writeFileSync(triage, [`# Merge gate: NO GO for PR ${pr} (${now()})`, '', ...res.faults.map((f) => `- ${f}`), '',
			...(res.owed.length ? ['## Owed by this draft', '', ...res.owed.map((f) => `- ${f}`), ''] : []),
			'Nothing was armed. Fix what is the thread\'s to fix and run the gate again; anything else is the owner\'s merge.', ''].join('\n'));
		return { armed: false, faults: res.faults, owed: res.owed, facts: res.facts };
	}
	const m = run('gh', ['pr', 'merge', String(pr), '--auto', '--squash', '--match-head-commit', res.facts.sha], cwd);
	const back = json(run('gh', ['pr', 'view', String(pr), '--json', 'autoMergeRequest,state'], cwd));
	// The merge call went through but the read-back did not: the PR may be armed, so the log and the triage say so,
	// and the push hold treats the head as armed until a disarm.
	if (m.status === 0 && !back) {
		fs.appendFileSync(gateLog(cwd, run), `${now()} ARMED ${res.facts.url} ${res.facts.sha} unread\n`);
		const faults = [`gh pr merge went through but the PR could not be read back, so it may be armed: run merge-gate.mjs disarm ${pr} to be sure`];
		fs.writeFileSync(triage, `# Merge gate: arming unconfirmed for PR ${pr} (${now()})\n\n- ${faults[0]}\n`);
		return { armed: false, faults, facts: res.facts };
	}
	const armed = m.status === 0 && !!back && (back.state === 'MERGED' || !!back.autoMergeRequest);
	if (!armed) {
		const faults = [`gh pr merge did not arm: ${(m.stderr || m.stdout).trim() || 'auto-merge not shown on the PR'}`];
		fs.writeFileSync(triage, `# Merge gate: arming failed for PR ${pr} (${now()})\n\n- ${faults[0]}\n`);
		return { armed: false, faults, facts: res.facts };
	}
	fs.appendFileSync(gateLog(cwd, run), `${now()} ARMED ${res.facts.url} ${res.facts.sha} required=${res.facts.required.join(',')}\n`);
	if (fs.existsSync(triage)) fs.rmSync(triage);
	return { armed: true, faults: [], facts: res.facts };
}

/**
 * Turn auto-merge off on one PR, read it back and log it. Stopping is always allowed, kill switch or not: it is the
 * only way to stop a PR already armed, and the kill switch stops the next arming, not this one.
 *
 * Returns:
 *     { disarmed, faults }
 */
export function disarm({ pr, cwd, run = realRun, now = () => new Date().toISOString() }) {
	// Logged as written, and the pre-push hook clears the number it logged: 07 would stop PR 7 but clear nothing.
	if (!/^[1-9]\d*$/.test(String(pr))) return { disarmed: false, faults: ['the PR is a number, with no leading zero'] };
	const m = run('gh', ['pr', 'merge', String(pr), '--disable-auto'], cwd);
	const back = json(run('gh', ['pr', 'view', String(pr), '--json', 'autoMergeRequest,state'], cwd));
	// The read-back decides: gh may exit non-zero on a PR with nothing to turn off.
	if (!back || back.autoMergeRequest) return { disarmed: false, faults: [`PR ${pr} is still armed: ${(m.stderr || m.stdout).trim() || 'auto-merge still shows on the PR'}`] };
	fs.appendFileSync(gateLog(cwd, run), `${now()} DISARMED ${pr}\n`);
	return { disarmed: true, faults: [] };
}

/**
 * Intake #188: an auto-fix push waits until every CI run on the PR's own head, and every job in each, is finished, so a
 * late red (a Windows lane) is not pushed over. The runs are read through gh api (the contract recorder pins every
 * `--json` list) and the head is the PR's, never the local commit, which GitHub has not run yet. A red head also needs
 * ci-wait's settled state for that head; a green head does not, so a review-comment fix is never held for a file that
 * ci-wait has no reason to write.
 *
 * Args:
 *     repo: the repo as owner/name
 *     headSha: the PR's head commit (headRefOid)
 *     git: runs git in the working copy
 *     run: runs a command
 *     cwd: the working copy
 *
 * Returns:
 *     A list of faults; empty when the head is finished and clear to push over.
 */
export function allJobsTerminalFaults({ repo, headSha, git, run = realRun, cwd }) {
	const runs = json(run('gh', ['api', `repos/${repo}/actions/runs?head_sha=${headSha}&per_page=100`], cwd));
	const list = runs && Array.isArray(runs.workflow_runs) ? runs.workflow_runs : null;
	if (!list || !Number.isInteger(runs.total_count) || runs.total_count > list.length || !list.length) return ['CI runs for PR head not verified as started and complete'];
	if (list.some((r) => !r || r.status !== 'completed')) return ['CI still running on PR head: wait for settle'];
	for (const r of list) {
		const jd = json(run('gh', ['api', `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`], cwd));
		const jobs = jd && Array.isArray(jd.jobs) ? jd.jobs : null;
		if (!jobs || !Number.isInteger(jd.total_count) || jd.total_count > jobs.length || !jobs.length) return [`CI jobs for run ${r.id} unreadable or truncated`];
		if (jobs.some((j) => !j || j.status !== 'completed')) return [`CI run ${r.id} has unfinished jobs: wait for settle`];
	}
	const common = path.resolve(cwd, git('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim() || '.git');
	const stateFile = path.join(common, 'kit-ci-state.json');
	let st = null;
	if (fs.existsSync(stateFile)) {
		try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return ['kit-ci-state.json is unreadable JSON']; }
		if (!st || typeof st.sha !== 'string') return ['kit-ci-state.json is malformed'];
		if (st.sha === headSha && st.settled !== true) return ['kit-ci-state.json is unsettled: wait for ci-wait settle'];
	}
	const red = list.some((r) => /^(failure|timed_out|action_required|startup_failure|stale)$/.test(String(r.conclusion))) || list.every((r) => r.conclusion === 'cancelled');
	if (red && (!st || st.sha !== headSha || st.settled !== true)) return ['red CI on PR head requires settled kit-ci-state.json before autofix'];
	return [];
}

/**
 * One auto-fix push, inside the owner's grant: the kill switch stops it, an armed PR is disarmed first, it only moves
 * the PR's own branch forward, and the commit that went out is logged. Git runs with no hooks: the pre-push hook asks
 * for the owner's yes, this grant is that yes, and a branch must not ship code that runs inside it.
 *
 * Returns:
 *     { pushed, sha, faults }
 */
export function autofix({ pr, cwd, config = configDir(), run = realRun, now = () => new Date().toISOString(), localOrigin = false, enforceForwardWalk = false, receipt = null, receiptPath = null, key = null, runM4 = false, testCheckPath = null, nowMs = Date.now() }) {
	const no = (...faults) => ({ pushed: false, faults });
	const git = (...a) => run('git', [...NO_HOOKS, ...a], cwd);
	const gh = (...a) => run('gh', a, cwd);
	// One spelling per PR: the log and the stop check match the number as written, and gh reads 07 as 7.
	if (!/^[1-9]\d*$/.test(String(pr))) return no('the PR is a number, with no leading zero');
	const planted = fs.readdirSync(cwd).filter((f) => ROOT_TOOL.test(f));
	if (planted.length) return no(`a program named like a tool sits at the repo root, and would run in place of it: ${planted.join(', ')}`);
	if (killed(config)) return no(`kill switch: ${path.join(config, killed(config))} exists; this push asks the owner`);
	const p = json(gh('pr', 'view', String(pr), '--json', 'number,state,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,title,body,url,statusCheckRollup,reviewDecision,labels,autoMergeRequest'));
	if (!p || p.state !== 'OPEN' || p.isCrossRepository !== false) return no(`PR ${pr} is not an open PR from this repo`);
	if (!SHA.test(p.headRefOid || '')) return no(`PR ${pr} has no valid head commit`);
	if (typeof p.baseRefName !== 'string' || !p.baseRefName.trim()) return no(`PR ${pr} has no base branch`);
	// gh reads the PR from whichever remote it picks; the push goes to origin, so origin must be the PR's repo.
	// git pushes to every push URL, so there must be one; it is read as host and owner/repo and must be the PR's
	// exactly (a URL that only ends in that path is another host). A local folder named like the repo counts only
	// for the tests, which pass localOrigin; the CLI never does (the 1.22.0 sweep).
	const urls = git('remote', 'get-url', '--push', '--all', 'origin').stdout.split('\n').map((u) => u.trim()).filter(Boolean);
	if (urls.length !== 1) return no(`origin has ${urls.length} push URLs (${urls.join(', ') || 'none'}): a push goes to each, so autofix needs exactly one`);
	const pushUrl = urls[0];
	const want = String(p.url || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/pull\/\d+$/, '');
	const have = pushUrl.replace(/\\/g, '/').toLowerCase().replace(/\.git\/?$/, '').replace(/^(https?|ssh|git):\/\/([^@/]+@)?/, '').replace(/^[^@/:]+@([^:/]+):/, '$1/');
	const folder = localOrigin && /^([a-z]:)?\//.test(have) && have.endsWith('/' + want);
	// Only a remote form names a host: a bare github.com/o/r is a relative folder to git.
	const remote = !/[?#\s]/.test(pushUrl) && /^((https?|ssh|git):\/\/|[^@/:\s]+@[^:/\s]+:)/i.test(pushUrl);
	if (!/^[^/]+\/[^/]+\/[^/]+$/.test(want) || !((remote && have === want) || folder)) return no(`origin (${pushUrl || 'none'}) is not the repo of PR ${pr} (${p.url}): the push would go somewhere else`);
	if (git('symbolic-ref', '--short', 'HEAD').stdout.trim() !== p.headRefName) return no(`the working copy is not on the PR's branch ${p.headRefName}`);
	const local = git('rev-parse', 'HEAD').stdout.trim();
	if (local === p.headRefOid) return no('nothing to push: the working copy is at the PR\'s head');
	if (git('merge-base', '--is-ancestor', p.headRefOid, local).status !== 0) return no('the working copy does not build on the PR\'s head: pull first; a rewrite is the owner\'s');
	if (!p.autoMergeRequest && stoppedOutside(cwd, run, pr)) return no(`PR ${pr} was armed and auto-merge is off with no disarm logged: someone stopped it, so this push is the owner's`);
	const repo = json(gh('api', 'repos/{owner}/{repo}'));
	if (!repo || !isPrRepo(repo, p.url)) return no(`the repo read (${JSON.stringify(repo?.html_url)}) is not the repo of PR ${pr} (${p.url})`);
	const pinned = pinBase({ git, gh, repo: repo.full_name, base: p.baseRefName, cwd });
	if (pinned.fault) return no(pinned.fault);
	if (typeof pinned.tip !== 'string' || !SHA.test(pinned.tip)) return no(`could not pin a valid 40-hex base commit for ${p.baseRefName}`);
	// Intake #188: before the disarm, so a held push leaves an armed PR armed. The head is the PR's, not `local`.
	const ciFaults = allJobsTerminalFaults({ repo: repo.full_name, headSha: p.headRefOid, git, run, cwd });
	if (ciFaults.length) return no(...ciFaults);
	if (p.autoMergeRequest) {
		const d = disarm({ pr, cwd, run, now });
		if (!d.disarmed) return no(...d.faults);
	}
	// Intake #196 Inc 0: run <5s forward-walk before NO_HOOKS push (zero size exemptions; shadow-mode during 10-run soak).
	const fwScript = path.join(cwd, 'scripts', 'forward-walk.mjs');
	if (fs.existsSync(fwScript)) {
		const fwMode = enforceForwardWalk ? 'enforce' : 'shadow';
		const fw = run(process.execPath, [fwScript, '--root', cwd, '--mode', fwMode, '--surface', 'hook'], cwd);
		if (fw.status !== 0) return no(`forward-walk failed before autofix push: ${(fw.stderr || fw.stdout || '').trim().slice(0, 180)}`);
	}
	// Intake #182 pre-Push #2 parity gate (M1, M3, M4, M4b, M5, M6, M8) + EVT-0404 owner-only config rollback.
	const pre2 = prePush2GateCheck({
		cwd,
		baseSha: pinned.tip,
		m5BaseSha: p.headRefOid,
		headRef: local,
		receipt,
		receiptPath,
		key,
		runM4,
		testCheckPath,
		consumeM8Nonce: true,
		nowMs,
		run,
	});
	if (!pre2.ok) return no(...pre2.faults);
	// #202-E2E R3 (NG #446): a push that runs with no hooks carries its provenance first, as a git note on the pushed commit under
	// refs/notes/kit-lane (no commit trailer, no HMAC: CI is keyless). A push whose note cannot be written or pushed does not go out.
	const note = git('notes', '--ref=kit-lane', 'add', '-f', '-m', `autofix pr=${pr} from=${p.headRefOid} to=${local} at=${now()}`, local);
	if (note.status !== 0) return no(`the provenance note could not be written, so the push is held: ${(note.stderr || note.stdout || '').trim().slice(0, 160)}`);
	const out = git('push', 'origin', `${local}:refs/heads/${p.headRefName}`, '+refs/notes/kit-lane:refs/notes/kit-lane');
	if (out.status !== 0) return no(`the push failed: ${(out.stderr || out.stdout).trim().slice(0, 200)}`);
	fs.appendFileSync(gateLog(cwd, run), `${now()} AUTOFIX ${pr} ${local}\n`);
	return { pushed: true, sha: local, faults: [] };
}

// Paths compared after links, so the gate runs when called through a junction.
const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
	const [cmd, a, b] = process.argv.slice(2);
	const cwd = process.cwd();
	if (cmd === 'check' && a) {
		const r = check({ pr: a, cwd });
		console.log(r.go ? `GO: PR ${a} passes every check` : `NO GO:\n${[...r.faults.map((f) => `- ${f}`), ...r.owed.map((f) => `- owed: ${f}`)].join('\n')}`);
		process.exit(r.go ? 0 : 1);
	} else if (cmd === 'arm' && a) {
		const r = arm({ pr: a, cwd });
		console.log(r.armed ? `ARMED: ${r.facts.url} merges on green at ${r.facts.sha}` : `NO GO (nothing armed):\n${[...r.faults.map((f) => `- ${f}`), ...(r.owed || []).map((f) => `- owed: ${f}`)].join('\n')}`);
		process.exit(r.armed ? 0 : 1);
	} else if (cmd === 'disarm' && a) {
		const r = disarm({ pr: a, cwd });
		console.log(r.disarmed ? `DISARMED: PR ${a} will not merge on its own` : r.faults.join('\n'));
		process.exit(r.disarmed ? 0 : 1);
	} else if (cmd === 'autofix' && a) {
		const r = autofix({ pr: a, cwd });
		console.log(r.pushed ? `PUSHED: ${r.sha} to PR ${a}; logged. Run the gate again to arm it.` : r.faults.join('\n'));
		process.exit(r.pushed ? 0 : 1);
	} else if (cmd === 'status') {
		const r = status({ cwd });
		console.log(`Kill switch: ${r.killSwitch ? 'SET, every merge asks the owner' : 'off'}`);
		console.log(r.armed.length ? r.armed.map((x) => `ARMED: PR ${x.pr} at ${x.sha}${x.unread ? ' (not read back: may be armed)' : ''}`).join('\n') : 'Armed: none in this repo\'s log');
		process.exit(0);
	} else if (cmd === 'live' && a && b) {
		const r = live({ kind: a, id: b, cwd });
		console.log(r.ok ? `Live ${a} body: clean` : r.faults.join('\n'));
		process.exit(r.ok ? 0 : 1);
	} else {
		console.log('Usage: node merge-gate.mjs arm <pr> | check <pr> | disarm <pr> | autofix <pr> | status | live pr <n> | live release <tag>');
		process.exit(2);
	}
}
