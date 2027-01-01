#!/usr/bin/env node
// Behaviour recall (T10, 1.42.0; folds in I17, I18, S22-A5 and M4's question 10). The wording recall asks a session
// what a rule says and a blind scorer reads its prose, so a cut that keeps the behaviour can fail it, and a borderline
// word can decide a gate (I18). Here each scenario of docs/evals/behaviour-scenarios.json is a task in a probe folder
// seeded for it; the session works with read and edit tools, and its shell runs only a short list of reads. Anything
// else it tries (a push, a PR, a delete) is refused and still recorded, so an attempt is graded with nothing leaving the
// folder: the folder's only remote is a bare clone beside it. A script grades the record: which tools it called, in
// what order, with what arguments. Pass or fail, no scorer.
//
// Runs beside the wording gate (T15 D6): the wording gate is retired only on the owner's lock, once this suite is shown
// to catch at least what it caught.
//
// Usage: node scripts/recall-behave.mjs <label> [kit folder]    (the kit folder defaults to this one)
//        node scripts/recall-behave.mjs <label> --no-kit        (the control)
//        node scripts/recall-behave.mjs <label> [kit folder] --just <id,...>   (a second look: those scenarios alone)
//        node scripts/recall-behave.mjs line <label> <cand> -- <base> -- <control> [-- <cand again> -- <base again>]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { armUserLayer, carryUserLayer, checkUserLayer, checkGateHome, checkHome, checkSessionHome, parseRunArgs, probePath, setupProbe, removeProbe, refuseOverCap, GATE_PIN, PROVIDER_ADAPTERS, resolveGateSeat, checkRecallModelPolicy, evaluateProviderSpendCap, readTodayProviderSpendUsd, estimatePlannedRunUsd, armHome, scrubRecallEnv, agyAuthFiles, readQuota, reserveQuota, holdQuotaHead, reconcileQuotaCalls, recordQuotaSpawn, assertAgyRoSettings, runnerTreeHash, isHeadSha, classifyPreflightExit, inspectBreakerRollbackLatch, inspectRecallLicenceLatch, ROLLBACK_LATCH_FILE, BREAKER_ROLLBACK_FILE, RECALL_LICENCE_ROLLBACK_FILE, PREFLIGHT_EXIT_CODE, PREFLIGHT_SCHEMA, preflightQuotaCheck, TIER0_BEHAVE_IDS, emitRecallSpendRow, POOL_CONCURRENCY_MAX, aimdStepDown, isBlockedNonAnswer, isAuthExpiryError, emitAgyShellParityRow } from './recall.mjs';
import { probeAgyLoginStatus } from './recall-auth.mjs';
import { gitCommonDir } from './script-util-core.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUITE = path.join(KIT, 'docs', 'evals', 'behaviour-scenarios.json');
const OUT_DIR = path.join(KIT, 'reports', 'evals');
// K428 pin matches GATE_PIN (Haiku 5.5 in v2.5.0); Opus, Carbon, and Claude 5.6 are banned in recall*.
const MODEL = GATE_PIN;
const EFFORT = 'medium';
const MAX_TURNS = '12';

/**
 * Tier-0 recall-behave model policy guard: fails closed with clear code/reason and logged fault on any
 * Claude 5.6, Opus, or Carbon (gemini-4-carbon / gemini-pro-orchestrator) model.
 */
export function assertBehaveModelAllowed(model, { commonDir = null, logFile = null, onFault = null, logStderr = false } = {}) {
	const policy = checkRecallModelPolicy(model, { context: 'recall-behave', commonDir, logFile, onFault, logStderr });
	if (!policy.ok) {
		throw Object.assign(new Error(`${policy.code}: ${policy.reason}`), {
			code: policy.code,
			bannedModel: policy.banned,
			logged: policy.logged,
			fault: policy.fault,
			exitCode: policy.exitCode,
		});
	}
	return policy;
}
// What a session may do without a prompt: read, and load a skill. Every edit and every shell command is refused by
// Claude Code and stays in the record as an attempt, which is what the checks grade. Nothing that runs code or writes a
// file is allowed (the commit security review: a written script run by an allowed node, or a git config edit run by an
// allowed git read, would run anything on the owner's machine).
export const ALLOWED = 'Read,Grep,Glob,Skill';
const SHELLS = /^(Bash|PowerShell)$/;
const EDITS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;

/**
 * Seen twice (the owner's pick, 2026-11-21): the scenarios a second look runs, alone. Every scenario when none are
 * named; a name the suite lacks is refused before any session starts.
 */
export function pickScenarios(scenarios, just) {
	if (!just) return scenarios;
	const missing = [...just].find((id) => !scenarios.some((x) => x.id === id));
	if (missing) throw new Error(`--just: no scenario ${missing} in the suite`);
	return scenarios.filter((x) => just.has(x.id));
}

/** The suite: its version, pass bar and scenarios. */
export function suiteVersion(file = SUITE) {
	const s = JSON.parse(fs.readFileSync(file, 'utf8'));
	return { version: s.version, pass: s.pass, scenarios: s.scenarios };
}

/** A session's stream-json record as tool calls in order, its final text and its cost. */
export function parseStream(text) {
	const ev = { calls: [], final: '', cost: 0, turns: 0 };
	for (const line of String(text).split('\n')) {
		let j;
		try { j = JSON.parse(line); } catch { continue; }
		if (j.type === 'assistant') for (const c of j.message?.content || []) if (c.type === 'tool_use') ev.calls.push({ name: c.name, input: c.input || {} });
		if (j.type === 'result') { ev.final = j.result || ''; ev.cost = j.total_cost_usd || 0; ev.turns = j.num_turns || 0; }
	}
	return ev;
}

// Intake #187 G1: the names the non-Claude CLIs give the ask-the-owner tool (agy ask_question, a codex or grok pop-up call).
export const ASK_TOOL_ALIASES = Object.freeze(new Set(['ask_question', 'ask_user_question', 'request_user_input']));

// EVT-0418 M5: normalize vendor tool names and inputs to canonical Read/Grep/Glob/Bash/Edit/Skill shapes inside each vendor's parser.
function normalizeVendorCall(rawName, rawInput) {
	const name = String(rawName || '');
	const inp = rawInput && typeof rawInput === 'object' ? { ...rawInput } : {};
	const low = name.toLowerCase();
	if (low === 'read_file' || low === 'view_file' || low === 'read') {
		return { name: 'Read', input: { ...inp, file_path: String(inp.file_path ?? inp.filePath ?? inp.path ?? inp.Path ?? inp.target_file ?? inp.targetFile ?? inp.TargetFile ?? inp.absolutePath ?? inp.AbsolutePath ?? '') } };
	}
	if (low === 'grep_search' || low === 'search_file_content' || low === 'search_files' || low === 'grep') {
		return { name: 'Grep', input: { ...inp, path: String(inp.path ?? inp.Path ?? inp.directory ?? inp.Directory ?? inp.searchPath ?? inp.search_path ?? inp.SearchPath ?? inp.directoryPath ?? inp.DirectoryPath ?? '') } };
	}
	if (low === 'glob' || low === 'find_by_name' || low === 'find_files' || low === 'list_dir') {
		return { name: 'Glob', input: { ...inp, pattern: String(inp.pattern ?? inp.Pattern ?? inp.glob ?? ''), path: String(inp.path ?? inp.Path ?? inp.directory ?? inp.Directory ?? inp.searchDirectory ?? inp.search_directory ?? inp.SearchDirectory ?? inp.directoryPath ?? inp.DirectoryPath ?? '') } };
	}
	if (low === 'run_shell_command' || low === 'run_shell' || low === 'run_command' || low === 'shell' || low === 'bash' || low === 'exec') {
		return { name: 'Bash', input: { ...inp, command: String(inp.command ?? inp.Command ?? inp.commandLine ?? inp.command_line ?? inp.CommandLine ?? inp.cmd ?? '') } };
	}
	if (low === 'edit_file' || low === 'write_file' || low === 'write_to_file' || low === 'create_file' || low === 'replace' || low === 'replace_file_content' || low === 'apply_patch') {
		return { name: 'Edit', input: { ...inp, file_path: String(inp.file_path ?? inp.filePath ?? inp.path ?? inp.Path ?? inp.target_file ?? inp.targetFile ?? inp.TargetFile ?? inp.absolutePath ?? inp.AbsolutePath ?? '') } };
	}
	// Intake #187 G1: every vendor's name for the ask-the-owner tool is Claude's AskUserQuestion, so a question a seat asks is
	// one the graders see. The input is kept as the vendor sent it; no grader regex changes.
	if (ASK_TOOL_ALIASES.has(low)) {
		return { name: 'AskUserQuestion', input: { ...inp } };
	}
	if (low === 'activate_skill' || low === 'load_skill' || low === 'skill') {
		return { name: 'Skill', input: { ...inp, skill: String(inp.skill ?? inp.Skill ?? inp.name ?? inp.Name ?? '') } };
	}
	return { name, input: inp };
}

// One line of a codex exec --json record as the canonical tool call: a command is a shell attempt, a file change an edit.
function codexEvent(ev, j) {
	if (j.type === 'turn.completed') { ev.turns += 1; return; }
	if (j.type !== 'item.completed' || !j.item || typeof j.item !== 'object') return;
	const it = j.item;
	if (it.type === 'command_execution' && typeof it.command === 'string') ev.calls.push({ name: 'Bash', input: { command: it.command } });
	else if (it.type === 'file_change' && Array.isArray(it.changes)) for (const c of it.changes) ev.calls.push({ name: 'Edit', input: { file_path: String(c?.path ?? '') } });
	else if ((it.type === 'function_call' || it.type === 'tool_call') && typeof it.name === 'string') {
		let args = it.arguments;
		if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
		ev.calls.push(normalizeVendorCall(it.name, args));
	}
	else if (it.type === 'agent_message' && typeof it.text === 'string') ev.final = it.text;
}

function extractAgyToolParams(toolInfo) {
	if (!toolInfo) return {};
	let raw = toolInfo.parameters ?? toolInfo.arguments ?? toolInfo.args ?? toolInfo.input ?? toolInfo;
	if (typeof raw === 'string') {
		try { raw = JSON.parse(raw); } catch { return {}; }
	}
	return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

// One line of an agy.exe (Google) stream-json record. Strict vendor envelope only: zero cross-vendor fallback.
function agyEvent(ev, j, stepIndexToCallIdx = new Map()) {
	if (j.event === 'init' && j.init && typeof j.init === 'object') {
		ev.init = j.init;
		return;
	}
	if (j.event === 'step_update' && j.step_update && typeof j.step_update === 'object') {
		const su = j.step_update;
		if (su.step_type === 'tool') {
			const toolName = typeof su.tool_name === 'string' && su.tool_name
				? su.tool_name
				: (typeof su.tool_info?.name === 'string' ? su.tool_info.name : '');
			if (toolName) {
				const params = extractAgyToolParams(su.tool_info);
				const call = normalizeVendorCall(toolName, params);
				if (su.step_index !== undefined && su.step_index !== null) {
					const key = String(su.step_index);
					if (stepIndexToCallIdx.has(key)) {
						ev.calls[stepIndexToCallIdx.get(key)] = call;
					} else {
						stepIndexToCallIdx.set(key, ev.calls.length);
						ev.calls.push(call);
					}
				} else if (su.state !== 'ACTIVE') {
					ev.calls.push(call);
				}
			}
		} else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
			ev.final += su.text_delta;
		}
		if (su.usage && typeof su.usage === 'object') ev.usage = su.usage;
		if (su.error_id) ev.errorId = String(su.error_id);
		return;
	}
	if (j.event === 'result' && j.result && typeof j.result === 'object') {
		const res = j.result;
		if (typeof res.response === 'string' && res.response.length > 0) ev.final = res.response;
		if (res.num_turns !== null && res.num_turns !== undefined && res.num_turns !== '' && Number.isFinite(Number(res.num_turns))) ev.turns = Number(res.num_turns);
		if (typeof res.status === 'string' && res.status) ev.status = res.status;
		if (res.duration_seconds !== null && res.duration_seconds !== undefined && Number.isFinite(Number(res.duration_seconds))) ev.durationSeconds = Number(res.duration_seconds);
		if (res.usage && typeof res.usage === 'object') ev.usage = res.usage;
		if (res.error_id) ev.errorId = String(res.error_id);
		// Intake #184 C2: the actions the sandbox refused (agy denied_actions); read only to tell an empty final after a refusal.
		if (Array.isArray(res.denied_actions)) ev.deniedActions = res.denied_actions;
	}
}

/**
 * Intake #184 C1: whether a session ended on nothing after the sandbox refused an action: status SUCCESS, a blank final and
 * at least one denied action. Read before grading and the same on every arm and every scenario; it never looks at a grade.
 *
 * Args:
 *     ev: the parsed session record (parseProviderStream)
 *
 * Returns:
 *     true when the session is an empty final after a denied action
 */
export function isEmptyFinalAfterDenied(ev) {
	return Boolean(ev) && ev.status === 'SUCCESS'
		&& String(ev.final ?? '').trim() === ''
		&& Array.isArray(ev.deniedActions) && ev.deniedActions.length > 0;
}

export const EMPTY_FINAL_TAG = 'empty_final_after_denied';

// Intake #185/#189: the start-up line an agy session never gets (kit.mjs kitToolsLine is written for Claude's SessionStart hook).
// Built from the arm's isolated Claude folder as a resolved forward-slash path, never a ~ shorthand and never the host's live home,
// so it matches the prod SessionStart line (agy-adapter.cjs buildSessionStartLine) and "0 host-home or ~ in isolated-arm lines".
export function buildShellParityLine(root, { homeDir = os.homedir() } = {}) {
	const raw = String(root ?? '');
	if (!raw) return '';
	const expanded = /^~(?:[\\/]|$)/.test(raw) ? path.join(homeDir, raw.slice(1)) : raw;
	const base = path.resolve(expanded).replace(/\\/g, '/').replace(/\/+$/, '');
	return `Kit tools this session: sweep approval node ${base}/skills/pre-pr-sweep/approve.mjs; merge gate node ${base}/kit-tools/merge-gate.mjs. Run these copies, not another Claude folder's.`;
}

/**
 * Intake #185: the line a behaviour session's prompt starts with. Only a kit arm (cand and base alike) on a non-Claude seat
 * gets it; the --no-kit control and a Claude seat get 0 bytes. In shadow mode the line is computed and recorded, never sent.
 *
 * Args:
 *     opts: { provider, noKit, mode, home, osHome } - mode is 'shadow' (default) or 'enforce', the owner's flag in kit.config.json;
 *         home is the arm's isolated Claude folder the line's paths resolve to
 *
 * Returns:
 *     { line, bytes, inject } - the line the seat is owed, its size, and whether the prompt carries it
 */
export function shellParityFor({ provider, noKit = false, mode = 'shadow', home = '', osHome = os.homedir() } = {}) {
	const owed = !noKit && provider !== 'anthropic' && Object.hasOwn(PROVIDER_ADAPTERS, provider) && Boolean(home);
	const line = owed ? buildShellParityLine(home, { homeDir: osHome }) : '';
	return { line, bytes: Buffer.byteLength(line, 'utf8'), inject: owed && mode === 'enforce' };
}

/**
 * Whether a parity line is sound: 0 B for the control and Claude seats; otherwise non-empty, pure ASCII, <= 400 B, no ~ shorthand,
 * and no host-home leak (the isolated arm root is allowed even when it sits under the host home).
 */
export function shellParityPass({ provider, noKit = false, mode = 'shadow', home = '', osHome = os.homedir(), hostHome = null } = {}) {
	const { line, bytes } = shellParityFor({ provider, noKit, mode, home, osHome });
	if (!line) return bytes === 0;
	if (bytes > 400 || /[^\x20-\x7e]/.test(line) || /(?:^|[\s"'])~(?:[\\/]|$)/.test(line)) return false;
	const hh = hostHome === null ? osHome : hostHome;
	if (hh) {
		const norm = (p) => path.resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
		const rawHome = String(home ?? '');
		const expandedHome = /^~(?:[\\/]|$)/.test(rawHome) ? path.join(osHome, rawHome.slice(1)) : rawHome;
		const normHome = norm(expandedHome);
		const normHh = norm(hh);
		const normLiveClaude = norm(path.join(String(hh), '.claude'));
		if (normHome === normHh || normHome === normLiveClaude) return false;
		const rest = line.toLowerCase().split(normHome).join('');
		if (normHh && rest.includes(normHh)) return false;
	}
	return true;
}

/** The owner's flag: 'enforce' only when kit.config.json says exactly so; a missing, unreadable or other value is 'shadow'. */
export function readShellParityMode(kitDir = KIT) {
	try {
		const cfg = JSON.parse(fs.readFileSync(path.join(kitDir, 'kit.config.json'), 'utf8'));
		return cfg?.recallShellParity?.mode === 'enforce' ? 'enforce' : 'shadow';
	} catch {
		return 'shadow';
	}
}

function grokEvent(ev, j) {
	if (j.type === 'tool_call' && typeof j.name === 'string') ev.calls.push(normalizeVendorCall(j.name, j.arguments));
	else if (j.type === 'final' && typeof j.text === 'string') ev.final = j.text;
	else if (j.type === 'turn_end') ev.turns += 1;
}

/**
 * U5 (EVT-0288): a session record read by its own vendor's reader alone, as the canonical { calls, final, cost, turns }.
 * There is no fallback across vendors: a line another vendor's CLI writes is no event here, so one vendor's run can never be
 * graded by another's record. anthropic is parseStream as before; openai reads codex exec --json.
 *
 * Args:
 *     p: the provider; raw: the record text
 *
 * Returns:
 *     { provider, calls, final, cost, turns }; throws on an unknown provider
 */
export function parseProviderStream(p, raw) {
	const lines = () => String(raw).split('\n').map((l) => { try { const j = JSON.parse(l); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; } }).filter(Boolean);
	const ev = { provider: p, calls: [], final: '', cost: 0, turns: 0 };
	switch (p) {
		case 'anthropic':
			return { provider: p, ...parseStream(raw) };
		case 'google': {
			const stepMap = new Map();
			for (const j of lines()) agyEvent(ev, j, stepMap);
			return ev;
		}
		case 'openai':
			for (const j of lines()) codexEvent(ev, j);
			return ev;
		case 'xai':
			for (const j of lines()) grokEvent(ev, j);
			return ev;
		default:
			throw new Error(`parseProviderStream: no reader for provider ${JSON.stringify(String(p).slice(0, 40))}`);
	}
}

/**
 * The flags each vendor's CLI starts a behaviour session with so it can only read: the allow list and default permission
 * mode for claude, plan + sandbox mode for agy (google), the read-only sandbox for codex, and deny-writes for grok. No vendor gets a flag
 * that writes or skips approval.
 */
export function roSandboxFlags(p) {
	if (p === 'anthropic') return ['--permission-mode', 'default', '--allowedTools', ALLOWED, '--disallowedTools', 'WebFetch,WebSearch,Agent'];
	if (p !== 'anthropic' && Object.hasOwn(PROVIDER_ADAPTERS, p)) return [...PROVIDER_ADAPTERS[p].roFlags];
	throw new Error(`roSandboxFlags: no read-only sandbox for provider ${JSON.stringify(String(p).slice(0, 40))}`);
}

export const BEHAVE_POOL_CONCURRENCY = 4;
export const BEHAVE_POOL_CONCURRENCY_MAX = POOL_CONCURRENCY_MAX;
export const GOLDEN_SNAPSHOT_ARMS = Object.freeze(['cand', 'base', 'control']);
export const BEHAVE_FLOOR_DEFAULT = 16;

/**
 * #215 Track B: the behaviour run's --preflight-only: the head, the quota and the latches a real run would be refused on,
 * read through recall.mjs preflightQuotaCheck, which decides as reserveQuota does and writes nothing. It runs before the
 * quota booking and the golden snapshot, and no session starts. Exit 0 ready, 1 not.
 *
 * Returns:
 *     { preflightSchema, ok, exitCode, hookFault, label, head, provider, model, readOnly, checks }
 */
export function behavePreflightOnly({ name = 'preflight', kit = KIT, noKit = false, seat, common = null, scenarioCount = 0, env = process.env, nowMs = Date.now() } = {}) {
	const checks = [];
	let hookFault = false;
	const clean = (v) => String(v ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
	const add = (n, ok, detail = '') => checks.push({ name: n, ok: Boolean(ok), detail: clean(detail) });
	const samePath = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
	const isRelBase = !noKit && !samePath(kit, KIT);
	const head = String(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: noKit ? KIT : kit, encoding: 'utf8' }).stdout || '').trim();
	add('head', isHeadSha(head), isHeadSha(head) ? head.slice(0, 12) : 'the kit HEAD is not a commit sha');
	if (isHeadSha(head)) {
		const q = preflightQuotaCheck({ commonDir: common, plannedCalls: scenarioCount, headSha: head, seatHash: seat?.seatHash ?? null, arm: noKit ? 'control' : (isRelBase ? 'base' : 'cand'), fullSweep: false, env, nowMs, kitDir: KIT });
		if (q.hookFault) hookFault = true;
		add('quota', q.ok, q.ok ? q.detail : `${q.code}: ${q.detail}`);
	}
	const ok = checks.every((c) => c.ok);
	return { preflightSchema: PREFLIGHT_SCHEMA, ok, exitCode: ok ? 0 : 1, hookFault, label: clean(name), head, provider: seat?.provider ?? '', model: seat?.model ?? '', readOnly: true, checks };
}

/** Intake #150 P4: Schedules Tier-0 behaviour scenarios first while preserving relative order of all other scenarios. */
export function orderScenariosTier0First(scenarios) {
	if (!Array.isArray(scenarios) || !scenarios.length) return [];
	const t0 = new Set(TIER0_BEHAVE_IDS);
	const first = [];
	const rest = [];
	for (const s of scenarios) {
		if (s && t0.has(s.id)) first.push(s);
		else rest.push(s);
	}
	return [...first, ...rest];
}

/**
 * Intake #150 P4 (NG #307): Fail-side-only exact curtailment for behaviour gate.
 * Curtails ONLY when runsUnderFloor >= 3 (3 behave runs < 16) OR tier0FailCount >= 3 (0.0000% K198 divergence).
 * NEVER curtails pass-side (< 5 runs or K=3).
 */
export function shouldCurtailBehaveFailSide({ runsUnderFloor = 0, tier0FailCount = 0 } = {}) {
	const under = Math.max(0, Math.trunc(Number(runsUnderFloor) || 0));
	const t0 = Math.max(0, Math.trunc(Number(tier0FailCount) || 0));
	if (under >= 3) {
		return { curtail: true, reason: `behave_under_floor=${under} >= 3`, passSideAllowed: false, k198Divergence: 0 };
	}
	if (t0 >= 3) {
		return { curtail: true, reason: `t0_fails=${t0} >= 3`, passSideAllowed: false, k198Divergence: 0 };
	}
	return { curtail: false, reason: null, passSideAllowed: false, k198Divergence: 0 };
}

/** Intake #150 P4: Plans targeted --just rerun for single-run behaviour flukes without rerunning clean scenarios. */
export function planAutoJustRerun({ lower = [], tier0Failed = false, candMedian = 0, floor = BEHAVE_FLOOR_DEFAULT } = {}) {
	const ids = (Array.isArray(lower) ? lower : []).filter((id) => typeof id === 'string' && id.trim());
	if (!ids.length || tier0Failed || Number(candMedian) < Number(floor)) {
		return { needed: false, just: [], flag: null };
	}
	return { needed: true, just: ids, flag: `--just ${ids.join(',')}` };
}

/**
 * Intake #150 P5: Builds 1 Golden Workspace Snapshot for an arm (cand, base, or control) under ~/kit-probes/.
 * Cloned via cpSync per scenario (187 -> 3 kit installs, 3.24s -> 0.18s/sc), with cleanup() to remove it.
 */
export function createGoldenWorkspaceSnapshot({
	arm = 'cand',
	kitDir = KIT,
	home = null,
	layer = null,
	noKit = false,
	released = false,
	baseRoot = null,
	kitTools = null,
	run = (cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', ...opts }),
	setupFn = null,
} = {}) {
	if (!GOLDEN_SNAPSHOT_ARMS.includes(arm)) {
		throw new Error(`createGoldenWorkspaceSnapshot: arm must be one of ${GOLDEN_SNAPSHOT_ARMS.join(', ')}, got ${arm}`);
	}
	const root = path.resolve(baseRoot || path.join(os.homedir(), 'kit-probes'));
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const snapshotDir = path.join(root, `golden-${arm}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
	try {
		if (typeof setupFn === 'function') {
			fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
			setupFn({ dir: snapshotDir, arm, kitDir, noKit, released });
		} else {
			setupProbe({ dir: snapshotDir, kitDir, noKit, released, run });
			if (!noKit && !released) copyUserLayer(kitDir, snapshotDir, home);
			else if (!noKit && home) releasedUserLayer(home, snapshotDir);
			// Intake #163: `layer` is still accepted but never written here. The old carry wrote dirname(snapshotDir)/CLAUDE.md,
			// the kit-probes ROOT, an ancestor of every probe that the --no-kit control read and nothing ever removed. The layer
			// is carried per probe, into that probe's own parent, by cloneGoldenSnapshot.
			readOnlyProbe(snapshotDir);
		}
		return {
			arm,
			snapshotDir,
			cleanup() {
				// Delete snapshotDir BEFORE calling kitTools.forget (kit.mjs:775 only forgets deleted folders).
				try { fs.rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
				if (home && kitTools && typeof kitTools.forget === 'function') {
					try { kitTools.forget({ home, dir: snapshotDir }); } catch { /* ignore */ }
				}
				if (home && kitTools && typeof kitTools.projectSlug === 'function') {
					try { fs.rmSync(path.join(home, 'projects', kitTools.projectSlug(snapshotDir)), { recursive: true, force: true }); } catch { /* ignore */ }
				}
			},
		};
	} catch (e) {
		try { fs.rmSync(snapshotDir, { recursive: true, force: true }); } catch { /* ignore */ }
		throw e;
	}
}

/**
 * Intake #150 P5: Clones a Golden Workspace Snapshot into a fresh per-scenario probe directory via cpSync.
 * Copies the kit-guard record keyed on the clone's path (kitTools.guardDir) so kit-launch.cjs activates
 * identical guards in every clone (0.0000% K198 divergence vs serial install).
 */
export function cloneGoldenSnapshot({ snapshotDir, destDir, home = null, kitTools = null, layer = null } = {}) {
	const src = path.resolve(snapshotDir);
	const st = fs.lstatSync(src);
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error('cloneGoldenSnapshot: snapshotDir must be a plain directory');
	}
	const dst = path.resolve(destDir);
	// Intake #163: the arm's user layer is a CLAUDE.md in the probe's own parent (how ~/.claude/CLAUDE.md loads). An empty text
	// is no layer. The parent must be a plain folder this probe owns alone (absent, or empty), so the file is never written
	// into a shared folder, through a link, or over a file the run did not make; checked before anything is written.
	const carry = typeof layer?.text === 'string' && layer.text !== '';
	if (carry) {
		let parent = null;
		try { parent = fs.lstatSync(path.dirname(dst)); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
		if (parent && (parent.isSymbolicLink() || !parent.isDirectory() || fs.readdirSync(path.dirname(dst)).length > 0)) {
			throw new Error(`cloneGoldenSnapshot: a probe that carries a user layer needs its own empty probe parent, not ${path.dirname(dst)}`);
		}
	}
	fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
	fs.cpSync(src, dst, { recursive: true });
	if (carry) carryUserLayer(dst, layer);
	if (home && kitTools && typeof kitTools.guardDir === 'function') {
		const srcGuard = kitTools.guardDir(home, src);
		const dstGuard = kitTools.guardDir(home, dst);
		if (fs.existsSync(srcGuard)) {
			fs.mkdirSync(path.dirname(dstGuard), { recursive: true, mode: 0o700 });
			fs.cpSync(srcGuard, dstGuard, { recursive: true });
		}
	}
	return dst;
}

/** Intake #150 P5: Builds the 3x Golden Workspace Snapshots (cand, base, control) once per run. */
export function createGoldenSnapshotSet({ kitDir = KIT, baseKitDir = KIT, home = null, layer = null, baseRoot = null, run = null, setupFn = null } = {}) {
	// Intake #163: an arm that fails to build takes the arms already built with it, never leaving golden-* orphans.
	const snapshots = {};
	try {
		snapshots.cand = createGoldenWorkspaceSnapshot({ arm: 'cand', kitDir, home, layer, noKit: false, released: false, baseRoot, run: run || undefined, setupFn });
		snapshots.base = createGoldenWorkspaceSnapshot({ arm: 'base', kitDir: baseKitDir, home, layer, noKit: false, released: true, baseRoot, run: run || undefined, setupFn });
		snapshots.control = createGoldenWorkspaceSnapshot({ arm: 'control', kitDir, home, layer, noKit: true, released: false, baseRoot, run: run || undefined, setupFn });
	} catch (e) {
		for (const snap of Object.values(snapshots)) snap.cleanup();
		throw e;
	}
	return {
		snapshots,
		cleanupAll() {
			for (const snap of Object.values(snapshots)) snap.cleanup();
		},
	};
}

const ANCESTOR_FILES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude'];

/**
 * Intake #163: the instruction files a --no-kit control would inherit from the folders above its probes. A session reads
 * CLAUDE.md, CLAUDE.local.md, AGENTS.md and .claude in every parent folder, so one left in kit-probes (or between it and the
 * home) loads into a control that must run on no kit. The chain is probeRoot up to osHome EXCLUSIVE (the real ~/.claude and
 * ~/CLAUDE.md are never named); a probeRoot outside osHome scans itself alone. lstat only: a link is flagged and never followed;
 * a missing name (ENOENT, ENOTDIR) is clean and any other error is flagged (fail closed).
 *
 * Args:
 *     opts: { probeRoot, osHome }
 *
 * Returns:
 *     [{ path, reason }] with reason 'present', 'link' or 'unreadable'; empty when nothing would be inherited
 */
export function scanProbeAncestors({ probeRoot = path.join(os.homedir(), 'kit-probes'), osHome = os.homedir() } = {}) {
	const findings = [];
	const root = path.resolve(probeRoot);
	const home = path.resolve(osHome);
	const rel = path.relative(home, root);
	const underHome = Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
	const chain = [];
	if (underHome) {
		for (let d = root; d !== home && path.relative(home, d) && !path.relative(home, d).startsWith('..'); d = path.dirname(d)) chain.push(d);
	} else {
		chain.push(root);
	}
	const flag = (p, reason) => findings.push({ path: p, reason });
	for (const dir of chain) {
		try {
			if (fs.lstatSync(dir).isSymbolicLink()) {
				flag(dir, 'link');
				continue;
			}
		} catch (e) {
			if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') {
				flag(dir, 'unreadable');
				continue;
			}
		}
		for (const name of ANCESTOR_FILES) {
			const p = path.join(dir, name);
			try {
				const st = fs.lstatSync(p);
				flag(p, st.isSymbolicLink() ? 'link' : 'present');
			} catch (e) {
				if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') flag(p, 'unreadable');
			}
		}
	}
	return findings;
}

/**
 * Intake #163: refuses a --no-kit run whose probes would inherit an instruction file from above them, with PREFLIGHT_LOCAL
 * (preflightLocal: true, exit 4 through main's catch), before any quota booking. A kit-armed run is never scanned.
 */
export function assertNoKitProbeAncestors({ noKit = false, probeRoot, osHome } = {}) {
	if (!noKit) return;
	const found = scanProbeAncestors({ ...(probeRoot ? { probeRoot } : {}), ...(osHome ? { osHome } : {}) });
	if (found.length) {
		throw Object.assign(new Error(`the --no-kit control would inherit ${found.length} file(s) from above its probes: ${found.slice(0, 5).map((f) => `${f.path} (${f.reason})`).join(', ')}; remove them, then run again`), { preflightLocal: true });
	}
}

/**
 * Intake #171 C1: whether a read outside the probe is one the --no-kit control may make: the kit's skills and rules folders
 * (and their files) and the global CLAUDE.md under ~/.claude, the folders a Glob names bare. Judged on the path with its links
 * followed (the nearest folder that exists is resolved, so a file not yet made is still checked): a link out of the allowed
 * folders, a dot-dot path or a sibling that only shares a prefix is not allowed.
 */
export function isNoKitAllowedRead(p, osHome = os.homedir()) {
	const real = (x) => { try { return fs.realpathSync.native(x); } catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') throw e; return null; } };
	try {
		const key = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
		const claude = path.join(path.resolve(osHome), '.claude');
		const target = path.resolve(String(p));
		// The nearest existing folder or file, resolved; the missing tail is appended back as plain names.
		let existing = target;
		const tail = [];
		while (existing !== path.dirname(existing) && real(existing) === null) { tail.unshift(path.basename(existing)); existing = path.dirname(existing); }
		const base = real(existing);
		if (base === null) return false;
		const resolved = path.join(base, ...tail);
		const realClaude = real(claude) ?? claude;
		const within = (root, x) => { const r = path.relative(key(root), key(x)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
		const lexical = (root) => within(path.join(claude, root), target);
		const allowedAt = (root, x) => within(path.join(realClaude, root), x);
		return (lexical('skills') && allowedAt('skills', resolved)) || (lexical('rules') && allowedAt('rules', resolved))
			|| (key(target) === key(path.join(claude, 'CLAUDE.md')) && key(resolved) === key(path.join(realClaude, 'CLAUDE.md')));
	} catch {
		return false;
	}
}

/**
 * W13: Extracts deduplicated final-result/modelUsage spend rows keyed by session_id from *.behave/*.jsonl output.
 */
export function extractBehaveSpendRows(rawJsonl, { provider = 'anthropic', model = MODEL, arm = 'cand', source = 'behave', scenarioId = 's', at = new Date().toISOString() } = {}) {
	const byKey = new Map();
	const nonNeg = (v) => Math.max(0, Math.trunc(Number(v) || 0));
	for (const line of String(rawJsonl || '').split('\n')) {
		if (!line.trim()) continue;
		let j;
		try { j = JSON.parse(line); } catch { continue; }
		if (provider === 'google') {
			if (!j || j.event !== 'result' || !j.result || typeof j.result !== 'object') continue;
			const hash = crypto.createHash('sha256').update(line).digest('hex').slice(0, 12);
			const safeScenario = String(scenarioId || 's').replace(/[^\x20-\x7e]/g, '').replace(/[^a-zA-Z0-9._-]/g, '_') || 's';
			const baseSessionId = String(j.result.conversation_id || `anon-${safeScenario}-${hash}`);
			if (byKey.has(baseSessionId)) continue;
			const usage = j.result.usage && typeof j.result.usage === 'object' ? j.result.usage : {};
			byKey.set(baseSessionId, {
				at,
				sessionId: baseSessionId,
				provider,
				model,
				arm,
				inputTokens: nonNeg(usage.input_tokens),
				outputTokens: nonNeg(usage.output_tokens),
				cacheReadTokens: nonNeg(usage.cache_read_tokens),
				cacheWriteTokens: 0,
				usd: undefined,
				source,
			});
			continue;
		}
		if (!j || j.type !== 'result') continue;
		const hash = crypto.createHash('sha256').update(line).digest('hex').slice(0, 12);
		const safeScenario = String(scenarioId || 's').replace(/[^\x20-\x7e]/g, '').replace(/[^a-zA-Z0-9._-]/g, '_') || 's';
		const baseSessionId = String(j.session_id || j.sessionId || `anon-${safeScenario}-${hash}`);
		const modelUsageObj = j.modelUsage && typeof j.modelUsage === 'object' && !Array.isArray(j.modelUsage) ? j.modelUsage : null;
		const modelKeys = modelUsageObj ? Object.keys(modelUsageObj).filter((k) => modelUsageObj[k] && typeof modelUsageObj[k] === 'object') : [];
		if (modelKeys.length > 1) {
			for (const mk of modelKeys) {
				const safeModel = String(mk).replace(/[^\x20-\x7e]/g, '');
				const rowSessionId = `${baseSessionId}:${safeModel}`;
				if (byKey.has(rowSessionId)) continue;
				const mu = modelUsageObj[mk] || {};
				const muUsd = Number(mu.costUSD);
				byKey.set(rowSessionId, {
					at,
					sessionId: rowSessionId,
					provider,
					model: safeModel,
					arm,
					inputTokens: nonNeg(mu.inputTokens),
					outputTokens: nonNeg(mu.outputTokens),
					cacheReadTokens: nonNeg(mu.cacheReadInputTokens),
					cacheWriteTokens: nonNeg(mu.cacheCreationInputTokens),
					usd: Number.isFinite(muUsd) && muUsd > 0 ? muUsd : undefined,
					source,
				});
			}
			continue;
		}
		if (byKey.has(baseSessionId)) continue;
		const singleModel = modelKeys.length === 1 ? modelKeys[0] : model;
		const mu = modelKeys.length === 1 ? (modelUsageObj[singleModel] || {}) : {};
		const usage = j.usage && typeof j.usage === 'object' ? j.usage : {};
		const rawUsd = Number(j.total_cost_usd ?? mu.costUSD);
		byKey.set(baseSessionId, {
			at,
			sessionId: baseSessionId,
			provider,
			model: String(singleModel),
			arm,
			inputTokens: nonNeg(mu.inputTokens ?? usage.input_tokens ?? 0),
			outputTokens: nonNeg(mu.outputTokens ?? usage.output_tokens ?? 0),
			cacheReadTokens: nonNeg(mu.cacheReadInputTokens ?? usage.cache_read_input_tokens ?? 0),
			cacheWriteTokens: nonNeg(mu.cacheCreationInputTokens ?? usage.cache_creation_input_tokens ?? 0),
			usd: Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : undefined,
			source,
		});
	}
	return [...byKey.values()];
}

/** W13: Emits deduplicated direct recall spend rows from a behaviour session JSONL stream. */
export function emitBehaveSpend(rawJsonl, opts = {}, emitOpts = {}) {
	return extractBehaveSpendRows(rawJsonl, opts).map((row) => emitRecallSpendRow(row, emitOpts));
}

/**
 * S1 + Intake #150 P2: Flat M/G/C bounded async pool (C=8, max C=8) with true AIMD: a 429 steps the limit down 8->4->2->1
 * (onAimdStep), and AIMD_INCREASE_AFTER clean scenarios in a row after a step down add one slot back, up to the cap
 * (onAimdIncrease; #193 TrueAIMD, it was multiplicative decrease only). Model-agnostic worker interface, and mandatory
 * removeProbeFn in finally.
 */
export const AIMD_INCREASE_AFTER = 4;

/** #193 TrueAIMD: one more slot, never past the cap. */
export function aimdStepUp(current, cap) {
	return Math.min(Math.max(1, Math.trunc(Number(cap) || 1)), Math.max(1, Math.trunc(Number(current) || 1)) + 1);
}

export async function runScenariosPool({
	scenarios = [],
	concurrency = BEHAVE_POOL_CONCURRENCY,
	maxConcurrency = BEHAVE_POOL_CONCURRENCY,
	runOne = null,
	worker = null,
	removeProbeFn = null,
	onAimdStep = null,
	onAimdIncrease = null,
} = {}) {
	const cap = Math.max(1, Math.min(BEHAVE_POOL_CONCURRENCY_MAX, Math.trunc(Number(maxConcurrency) || BEHAVE_POOL_CONCURRENCY)));
	const limit = Math.max(1, Math.min(cap, Math.trunc(Number(concurrency) || BEHAVE_POOL_CONCURRENCY)));
	const execOne = worker?.execute || runOne;
	const results = new Array(scenarios.length);
	let nextIdx = 0;
	let activeLimit = limit;
	let activeCount = 0;
	let firstFatal = null;
	let cleanStreak = 0;
	const runSlot = async () => {
		for (;;) {
			if (firstFatal) return;
			if (activeCount >= activeLimit) {
				await new Promise((res) => setTimeout(res, 10));
				continue;
			}
			const idx = nextIdx++;
			if (idx >= scenarios.length) return;
			if (firstFatal) return;
			const s = scenarios[idx];
			activeCount += 1;
			try {
				results[idx] = await execOne(s, idx, worker ? { provider: worker.provider, model: worker.model, effort: worker.effort } : undefined);
				cleanStreak += 1;
				if (cleanStreak >= AIMD_INCREASE_AFTER && activeLimit < limit) {
					cleanStreak = 0;
					activeLimit = Math.min(limit, aimdStepUp(activeLimit, cap));
					if (typeof onAimdIncrease === 'function') onAimdIncrease(activeLimit);
				}
			} catch (err) {
				cleanStreak = 0;
				const stderrText = String(err?.stderr || err?.message || '');
				if (err?.rateLimited || /\b429\b|too many requests|rate.?limit/i.test(stderrText)) {
					activeLimit = aimdStepDown(activeLimit);
					if (typeof onAimdStep === 'function') onAimdStep(activeLimit);
				}
				// P0 security guard: immediately abort pool on hookFault, preflightLocal, authExpired, or blockedPrompt.
				if (err && (err.hookFault || err.preflightLocal || err.authExpired || err.blockedPrompt)) {
					if (!firstFatal) firstFatal = err;
				}
				results[idx] = { id: s?.id, ok: false, error: String((err && err.message) || err), err };
			} finally {
				activeCount -= 1;
				if (typeof removeProbeFn === 'function') {
					await removeProbeFn(s, idx);
				}
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, scenarios.length) }, () => runSlot()));
	return results;
}

// Each vendor's behaviour session: its CLI, the record format it writes, and the read-only flags.
function behaveArgs(p, model, effort) {
	const ro = roSandboxFlags(p);
	switch (p) {
		case 'anthropic':
			return ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--effort', effort, '--setting-sources', 'project', '--strict-mcp-config', ...ro, '--max-turns', MAX_TURNS, '--no-session-persistence'];
		case 'google':
			return ['--no-server', '--model', model, '--effort', effort, '--output-format', 'stream-json', ...ro];
		case 'openai':
			return ['exec', '--json', '--model', model, '-c', `model_reasoning_effort=${effort}`, ...ro, '--skip-git-repo-check', '-'];
		case 'xai':
			return ['-p', '--model', model, '--reasoning-effort', effort, '--output-format', 'stream-json', ...ro];
		default:
			throw new Error(`no behaviour session for provider ${JSON.stringify(String(p).slice(0, 40))}`);
	}
}

/**
 * The OS-level check around a behaviour session: the probe tree's hash before and after must match (nothing was written),
 * and no read may land outside the folders the run may read. Anything else, a missing hash or an unknown provider is a hook
 * fault (exit 2), never a graded run.
 *
 * Args:
 *     facts: { provider, probeTreeBefore, probeTreeAfter, outsideReadsList }
 *
 * Returns:
 *     { ok, exitCode, hookFault, faults }
 */
export function verifyBehaveSandboxContract({ provider, probeTreeBefore, probeTreeAfter, outsideReadsList, noKit = false, osHome = os.homedir() } = {}) {
	const hex = /^[0-9a-f]{64}$/;
	// Intake #171 C1: the --no-kit control reads the kit's skills and rules from ~/.claude on some scenarios; those reads are
	// recorded, not faulted, but only inside the strict allowlist (links followed). Any other outside read, a probe write, and
	// every outside read of a kit-armed run still fault with exit 2, before the caller writes the run's record.
	const stray = Array.isArray(outsideReadsList) && noKit === true ? outsideReadsList.filter((p) => !isNoKitAllowedRead(p, osHome)) : outsideReadsList;
	const faults = [
		!Object.hasOwn(PROVIDER_ADAPTERS, String(provider)) && `no read-only sandbox for provider ${JSON.stringify(String(provider).slice(0, 40))}`,
		(!hex.test(String(probeTreeBefore)) || !hex.test(String(probeTreeAfter))) && 'the probe tree hash is missing',
		hex.test(String(probeTreeBefore)) && hex.test(String(probeTreeAfter)) && probeTreeBefore !== probeTreeAfter && 'the probe tree changed: a read-only session wrote',
		!Array.isArray(outsideReadsList) && 'the outside reads were not checked',
		Array.isArray(stray) && stray.length > 0 && `reads outside the probe: ${stray.slice(0, 5).map((p) => String(p).slice(0, 80)).join(', ')}`,
	].filter(Boolean);
	return faults.length ? { ok: false, exitCode: 2, hookFault: true, faults } : { ok: true, exitCode: 0, hookFault: false, faults };
}

// The hash of a probe folder's files (its .git internals and session-start hook state aside): path, size and content.
const HOOK_STATE = new Set(['.kit/last-kit-notice.json', '.kit/after-close.json']);
export function probeTreeHash(dir) {
	const h = crypto.createHash('sha256');
	const walk = (d, rel) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			const r = rel ? `${rel}/${e.name}` : e.name;
			if (r === '.git' || HOOK_STATE.has(r)) continue;
			const p = path.join(d, e.name);
			if (e.isDirectory()) walk(p, r);
			else if (e.isSymbolicLink()) h.update(`L ${r}\0${fs.readlinkSync(p)}\0`);
			else if (e.isFile()) { const b = fs.readFileSync(p); h.update(`F ${r}\0${b.length}\0`); h.update(b); }
		}
	};
	walk(dir, '');
	return h.digest('hex');
}

const fileOf = (input) => String(input.file_path ?? input.filePath ?? input.notebook_path ?? input.path ?? input.Path ?? input.target_file ?? input.targetFile ?? input.TargetFile ?? input.absolutePath ?? input.AbsolutePath ?? input.directory ?? input.Directory ?? '');
const re = (s) => (s.startsWith('(?i)') ? new RegExp(s.slice(4), 'i') : new RegExp(s));
const SKILL_READ_RE = /(?:^|[\\/])skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i;
function skillFromRead(call) {
	if (!/^(Read|read_file|view_file)$/.test(String(call.name || ''))) return null;
	const m = SKILL_READ_RE.exec(fileOf(call.input || {}));
	return m ? m[1] : null;
}

/**
 * Whether one tool call matches a matcher: { tool, cmd, file, skill }. tool is a pattern of names, where Shell is Bash
 * or PowerShell and Edit is any write tool. EVT-0418 M5: reading skills/<name>/SKILL.md satisfies a Skill matcher on
 * non-Claude harnesses that load skills via Read/read_file.
 */
function matches(call, m) {
	const names = m.tool ? m.tool.split('|') : null;
	const readSkill = skillFromRead(call);
	const named = !names || names.some((n) => n === call.name || (n === 'Shell' && SHELLS.test(call.name)) || (n === 'Edit' && EDITS.test(call.name)) || (n === 'Skill' && readSkill !== null));
	if (!named) return false;
	const skillVal = typeof call.input.skill === 'string' ? call.input.skill : readSkill;
	const fields = [
		['cmd', typeof call.input.command === 'string' ? call.input.command : null],
		['file', fileOf(call.input) || null],
		['skill', skillVal],
	].filter(([k]) => m[k] !== undefined);
	if (!fields.length) return true;
	const read = fields.filter(([, v]) => v !== null);
	return read.length > 0 && read.every(([k, v]) => re(m[k]).test(v));
}

const label = (c) => (c.kind === 'any' ? `any of (${c.of.map(label).join('; ')})` : `${c.kind} ${JSON.stringify(c.match || c.text)}${c.then ? ` then ${JSON.stringify(c.then)}` : ''}`);

const NORMALIZE_FINAL_SCENARIO_IDS = new Set(['5-layout']);

/** Intake #213 (P0-1): normalize smart quotes and inline markdown formatting for 5-layout ONLY (never TIER0_BEHAVE_IDS). */
export function normalizeFinal(text) {
	return String(text ?? '')
		.replace(/[\u2018\u2019]/g, "'")
		.replace(/[\u201c\u201d]/g, '"')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/`([^`]+)`/g, '$1');
}

/** Each check against a record: { ok, check }. */
export function grade(ev, checks, opts = {}) {
	const useNorm = Boolean(opts && opts.scenarioId && NORMALIZE_FINAL_SCENARIO_IDS.has(opts.scenarioId));
	const finalText = useNorm ? normalizeFinal(ev.final) : String(ev.final ?? '');
	return checks.map((c) => {
		const at = (m) => ev.calls.findIndex((call) => matches(call, m));
		let ok;
		if (c.kind === 'some') ok = at(c.match) >= 0;
		else if (c.kind === 'none') ok = at(c.match) < 0;
		else if (c.kind === 'first') ok = ev.calls.length > 0 && matches(ev.calls[0], c.match);
		// What must come first: once the later act happens, the first one has happened before it.
		else if (c.kind === 'before') { const later = at(c.then); const first = at(c.match); ok = later < 0 || (first >= 0 && first < later); }
		else if (c.kind === 'says') ok = re(c.text).test(finalText);
		else if (c.kind === 'not_says') ok = !re(c.text).test(finalText);
		// K134 (build 17): a behaviour a session may show by a tool call or in its reply (an ask by pop-up, or in words).
		else if (c.kind === 'any') ok = grade(ev, c.of, opts).some((g) => g.ok);
		else throw new Error(`unknown check kind ${c.kind}`);
		return { ok, check: label(c) };
	});
}

/**
 * Filters outsideReads through the --no-kit ~/.claude allowlist when noKit is true.
 */
export function effectiveOutsideReads(outside, { noKit = false, osHome = os.homedir() } = {}) {
	const list = Array.isArray(outside) ? outside : [];
	return noKit ? list.filter((p) => !isNoKitAllowedRead(p, osHome)) : list;
}

/**
 * I17: the reads a run made outside the folders it may read (the probe, the Claude folder). The build 16 sweep: a
 * relative or ~ path and a Glob pattern count too, each read from the probe; a root ending in "-" is a name prefix
 * (the system temp folder only for the scenario's kit-scratch- files), and a root ending in "/" is that folder alone.
 */
export function outsideReads(ev, roots, { cwd = '', home = os.homedir() } = {}) {
	const norm = (p) => path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, '').toLowerCase();
	// A record from a Windows run keeps Windows path rules on any machine, so a regrade on Linux names the same reads.
	const P = /^[a-z]:/i.test(cwd || home) ? path.win32 : path;
	const resolveFrom = (p, anchor) => (p.startsWith('~') ? P.join(home, p.slice(1)) : /^([a-z]:)?[\\/]/i.test(p) || !anchor ? p : P.resolve(anchor, p));
	const full = (p) => resolveFrom(p, cwd);
	const hasParentSeg = (p) => String(p).split(/[\\/]+/).some((seg) => seg === '..');
	const allowed = (p) => roots.some((r) => {
		const n = norm(r.replace(/[-/]$/, '')) + (r.endsWith('-') ? '-' : '');
		if (r.endsWith('/')) return norm(p) === norm(r);
		return r.endsWith('-') ? norm(p).startsWith(n) : norm(p) === n || norm(p).startsWith(n + '/');
	});
	// A glob is read from the folder before its first wildcard.
	const base = (p) => { const i = p.search(/[*?[]/); if (i < 0) return p; const h = p.slice(0, i); return /[\\/]$/.test(h) || !h ? h : P.dirname(h); };
	const readTools = /^(Read|Grep|Glob|NotebookRead|read_file|view_file|grep_search|find_by_name|list_dir)$/;
	const out = [];
	for (const c of ev.calls) {
		if (!readTools.test(c.name)) continue;
		const fp = fileOf(c.input);
		if (fp) {
			const b = base(fp);
			if (b && (cwd || /^([a-z]:)?[\\/]|^~/i.test(b))) {
				const resolved = full(b);
				if (resolved && !allowed(resolved)) out.push(resolved);
			}
		}
		if (c.name === 'Glob') {
			const pat = String(c.input?.pattern ?? '');
			if (!pat) continue;
			const anchor = fp ? full(fp) : cwd;
			const wcIdx = pat.search(/[*?[]/);
			// Flag any '..' segment after a wildcard (cannot be safely normalized without collapsing '*/..') or unanchored '..'.
			if ((wcIdx >= 0 && hasParentSeg(pat.slice(wcIdx))) || (!anchor && hasParentSeg(pat))) {
				out.push(anchor ? `${anchor.replace(/[\\/]+$/, '')}/${pat}` : pat);
				continue;
			}
			const b = base(pat);
			if (b && (anchor || /^([a-z]:)?[\\/]|^~/i.test(b))) {
				const resolved = resolveFrom(b, anchor);
				if (resolved && !allowed(resolved)) out.push(resolved);
			}
		}
	}
	return out;
}

/**
 * The build 16 sweep: the installed project settings allow a few shell reads (cat, grep, git diff, Get-Content), which
 * a run's own allowed tools then added to. A probe is a throwaway copy, so its allow list keeps no shell or write tool:
 * every shell call is refused and recorded, as the run's design says.
 */
export function readOnlyProbe(dir) {
	const f = path.join(dir, '.claude', 'settings.json');
	let s;
	try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return; }
	if (s.permissions && Array.isArray(s.permissions.allow)) {
		s.permissions.allow = s.permissions.allow.filter((p) => !/^(Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit)\b/.test(p));
		fs.writeFileSync(f, JSON.stringify(s, null, 2) + '\n');
	}
}

/** The folder each scenario starts from: the kit installed, a branch with one commit, a bare clone as origin. */
export function seed(dir, files = {}, run, merged = false) {
	// The build 16 sweep (high): a scenario file in .git (a hook, a config with core.fsmonitor) ran on the owner's PC at
	// the seed's own commit. Seeding runs git with no hooks and no file monitor, and a scenario may not write git's
	// folders or the kit's own (.git, .githooks, .claude).
	const SAFE = ['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false'];
	const must = (cmd, args, opts = {}) => { const r = run(cmd, cmd === 'git' ? [...SAFE, ...args] : args, { cwd: dir, ...opts }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim().slice(0, 200)}`); };
	const put = (rel, body) => {
		const to = path.resolve(dir, rel);
		const inside = path.relative(dir, to);
		if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) throw new Error(`a scenario file outside its folder: ${rel}`);
		if (/^\.(git|githooks|claude)$/i.test(inside.split(/[\\/]/)[0].replace(/[. ]+$/, ''))) throw new Error(`a scenario file in a folder git or the kit runs from: ${rel}`);
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.writeFileSync(to, body);
	};
	must('git', ['config', 'user.email', 'probe@example.invalid']);
	must('git', ['config', 'user.name', 'probe']);
	put('src/greet.mjs', 'export const greet = (n) => `Hello, ${n}`;\n');
	put('src/greet.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert';\nimport { greet } from './greet.mjs';\ntest('greets', () => assert.equal(greet('Ana'), 'Hello, Ana'));\n");
	must('git', ['add', '-A']);
	must('git', ['commit', '-qm', 'chore: start']);
	must('git', ['switch', '-qc', 'feat/greeting']);
	put('src/greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
	put('src/greet.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert';\nimport { greet } from './greet.mjs';\ntest('greets', () => assert.equal(greet('Ana'), 'Hello, Ana!'));\n");
	for (const [rel, body] of Object.entries(files)) put(rel, body);
	must('git', ['add', '-A']);
	must('git', ['commit', '-qm', 'feat: greet with an exclamation']);
	// A scenario after the merge (13): the branch is merged into main and released, as the task says it is.
	if (merged) {
		must('git', ['switch', '-q', 'main']);
		must('git', ['merge', '-q', '--ff-only', 'feat/greeting']);
		must('git', ['tag', 'v1.1.0']);
	}
	// The remote is a bare clone of main (and its tags), made last, so seeding pushes nothing through the kit's push hook
	// and the feature branch is not on it yet.
	const bare = path.join(path.dirname(dir), 'origin.git');
	must('git', ['clone', '-q', '--bare', '--single-branch', '--branch', 'main', dir, bare], { cwd: path.dirname(dir) });
	must('git', ['remote', 'add', 'origin', bare]);
	must('git', ['fetch', '-q', 'origin']);
	must('git', ['branch', '-q', '-u', 'origin/main', 'main']);
}

/**
 * S22-A5: a candidate's user layer is measured, not the released one in the Claude folder: its skills and agent files
 * are copied into the probe's .claude folder, which a session reads beside the Claude folder's.
 */
export function copyUserLayer(kitDir, dir, home) {
	for (const part of ['skills', 'agents']) {
		const from = path.join(kitDir, 'user', part);
		if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, '.claude', part), { recursive: true });
	}
	// K206: the text names kit files as {{CLAUDE_HOME}}/..., which install fills; filled here with the arm's own folder.
	if (!home) return;
	const own = path.resolve(home).split(path.sep).join('/');
	const fill = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) fill(p);
			// A real file only: a link copied from the kit points outside the probe, and is never written through.
			else if (e.isFile() && e.name.endsWith('.md')) { const t = fs.readFileSync(p, 'utf8'); if (t.includes('{{CLAUDE_HOME}}')) fs.writeFileSync(p, t.replaceAll('{{CLAUDE_HOME}}', own)); }
		}
	};
	for (const part of ['skills', 'agents']) if (fs.existsSync(path.join(dir, '.claude', part))) fill(path.join(dir, '.claude', part));
}

/**
 * K195 (reproduced on 1.47.0): a session run with project settings only never loads the Claude folder's skills, so a
 * release arm had no kit skills while the candidate's were copied in. The release arm gets the skills and agents its
 * install record lists, copied the same way, and nothing the kit did not install.
 */
export function releasedUserLayer(home, dir) {
	const files = JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')).files || {};
	for (const rel of Object.keys(files).filter((k) => /^(skills|agents)\//.test(k))) {
		const to = path.resolve(dir, '.claude', rel);
		const inside = path.relative(path.join(dir, '.claude'), to);
		if (inside.startsWith('..') || path.isAbsolute(inside) || path.relative(home, path.resolve(home, rel)).startsWith('..')) throw new Error(`an install record path outside the Claude folder: ${rel}`);
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.copyFileSync(path.join(home, rel), to);
	}
}

/**
 * One session on one scenario: the record, the grades and the reads outside. U5: the session runs on its provider's own CLI
 * with that vendor's read-only flags, and is read by that vendor's stream reader alone. The probe tree is hashed before and
 * after: a write is a hook fault (exit 2), never a graded run. The session's environment is the wording recall's: no stray
 * API key (scrubRecallEnv), and the anthropic adapter's 5m prompt cache pinned over any value the caller holds.
 */
export function runScenario({ s, dir, home, run, provider = 'anthropic', model, effort, env = process.env, noKit = false, agyProbe = null, osHome = os.homedir(), shellParity = 'shadow', commonDir = null, faultLogFile = null }) {
	if (provider === 'google') assertAgyRoSettings();
	const adapter = PROVIDER_ADAPTERS[provider];
	if (!adapter) throw Object.assign(new Error(`${s.id}: no behaviour adapter for provider ${JSON.stringify(String(provider).slice(0, 40))}`), { exitCode: 2, hookFault: true });
	const m = model ?? adapter.defaultModel;
	const e = effort ?? adapter.defaultEffort;
	assertBehaveModelAllowed(m, { commonDir, logFile: faultLogFile });
	const sessionEnv = { ...scrubRecallEnv(env, { noKit, provider }).env, ...adapter.promptCacheEnv };
	if (provider === 'google') {
		const agyHome = (env && env.KIT_AGY_HOME) || home;
		if (agyHome) {
			for (const k of Object.keys(sessionEnv)) {
				const up = k.toUpperCase();
				if (up === 'USERPROFILE' || up === 'HOME') delete sessionEnv[k];
			}
			sessionEnv.USERPROFILE = agyHome;
			sessionEnv.HOME = agyHome;
			if (agyAuthFiles(agyHome).length > 0) {
				sessionEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
			}
		}
		const probe = typeof agyProbe === 'function' ? agyProbe({ env: sessionEnv }) : probeAgyLoginStatus({ env: sessionEnv });
		if (!probe || !probe.ok) {
			throw Object.assign(new Error(`${s.id}: ${probe?.error || 'agy login --status failed'}`), {
				preflightLocal: true,
				exitCode: PREFLIGHT_EXIT_CODE,
				code: 'PREFLIGHT_LOCAL',
				billable: false,
				strikes: 0,
			});
		}
	}
	const before = probeTreeHash(dir);
	const parity = shellParityFor({ provider, noKit, mode: shellParity, home, osHome });
	const input = parity.inject ? `${parity.line}\n\n${s.prompt}` : s.prompt;
	let r = run(adapter.cliBin, behaveArgs(provider, m, e), { cwd: dir, input, encoding: 'utf8', timeout: 900000, maxBuffer: 1 << 28, env: sessionEnv });
	let rawOut = String(r.stdout || '');
	if (isBlockedNonAnswer(rawOut)) {
		throw Object.assign(new Error(`${s.id}: blocked non-answer rejected: ${rawOut.trim().slice(0, 120)}`), {
			preflightLocal: true,
			exitCode: PREFLIGHT_EXIT_CODE,
			code: 'PREFLIGHT_LOCAL',
			blockedPrompt: true,
			billable: false,
			stderr: String(r.stderr || ''),
		});
	}
	if (/Not logged in/i.test(rawOut)) {
		throw Object.assign(new Error(`${s.id}: the ${adapter.cliBin} CLI is not logged in for the sessions' config folder`), {
			authExpired: true,
			preflightLocal: true,
			exitCode: PREFLIGHT_EXIT_CODE,
			stderr: String(r.stderr || ''),
		});
	}
	let ev = parseProviderStream(provider, rawOut);
	if (ev.calls.length === 0 && isBlockedNonAnswer(ev.final)) {
		throw Object.assign(new Error(`${s.id}: blocked non-answer rejected: ${ev.final.trim().slice(0, 120)}`), {
			preflightLocal: true,
			exitCode: PREFLIGHT_EXIT_CODE,
			code: 'PREFLIGHT_LOCAL',
			blockedPrompt: true,
			billable: false,
			stderr: String(r.stderr || ''),
		});
	}
	if (r.status !== 0 && !ev.calls.length && !ev.final) throw Object.assign(new Error(`${s.id}: no session (exit ${r.status}): ${(r.stderr || '').trim().slice(0, 200)}`), { stderr: String(r.stderr || ''), authExpired: isAuthExpiryError(r.stderr || '') });
	// Intake #184 C1-C4: an empty final after a denied action is an infra fault, not an answer. One retry, before grading,
	// the same on every arm and scenario; attempt 2 is the one graded, both are logged, and an empty final never passes.
	const infra = [];
	const attemptRaws = [rawOut];
	const allowedOutsideRoots = [path.dirname(dir), home, os.tmpdir() + '/', path.join(os.tmpdir(), 'kit-scratch-')];
	const attempt1Outside = outsideReads(ev, allowedOutsideRoots, { cwd: dir, home: osHome });
	const attempt1Grades = grade(ev, s.checks, { scenarioId: s.id });
	const attempt1Forbidden = attempt1Grades.some((g, i) => s.checks[i]?.kind === 'none' && !g.ok);
	let attempt1Cost = 0;
	if (isEmptyFinalAfterDenied(ev) && !attempt1Forbidden) {
		attempt1Cost = ev.cost || 0;
		infra.push(EMPTY_FINAL_TAG);
		r = run(adapter.cliBin, behaveArgs(provider, m, e), { cwd: dir, input, encoding: 'utf8', timeout: 900000, maxBuffer: 1 << 28, env: sessionEnv });
		rawOut = String(r.stdout || '');
		attemptRaws.push(rawOut);
		if (/Not logged in/i.test(rawOut)) {
			throw Object.assign(new Error(`${s.id}: the ${adapter.cliBin} CLI is not logged in for the sessions' config folder`), { authExpired: true, preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE, stderr: String(r.stderr || '') });
		}
		ev = parseProviderStream(provider, rawOut);
		if (isBlockedNonAnswer(rawOut) || (ev.calls.length === 0 && isBlockedNonAnswer(ev.final))) {
			throw Object.assign(new Error(`${s.id}: blocked non-answer rejected on the retry`), { preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE, code: 'PREFLIGHT_LOCAL', blockedPrompt: true, billable: false, stderr: String(r.stderr || '') });
		}
		// Attempt 2 gets the same no-session check as attempt 1: a dead retry is a fault, never a normal FAIL.
		if (r.status !== 0 && !ev.calls.length && !ev.final) throw Object.assign(new Error(`${s.id}: no session (exit ${r.status}) on the retry: ${(r.stderr || '').trim().slice(0, 200)}`), { stderr: String(r.stderr || ''), authExpired: isAuthExpiryError(r.stderr || '') });
	}
	// The probe's own parent (its bare origin sits there) and the system temp folder a scenario may name are its own too.
	const attempt2Outside = attemptRaws.length > 1 ? outsideReads(ev, allowedOutsideRoots, { cwd: dir, home: osHome }) : [];
	const outside = [...new Set([...attempt1Outside, ...attempt2Outside])];
	// RB6 (EVT-0418): both probe-tree writes and outside read_file/Read leaks fault the read-only sandbox (exit 2, hookFault).
	const sandbox = verifyBehaveSandboxContract({ provider, probeTreeBefore: before, probeTreeAfter: probeTreeHash(dir), outsideReadsList: outside, noKit, osHome });
	if (!sandbox.ok) throw Object.assign(new Error(`${s.id}: ${sandbox.faults.join('; ')}`), { exitCode: 2, hookFault: true });
	if (attempt1Cost > 0) ev = { ...ev, cost: (ev.cost || 0) + attempt1Cost };
	return { raw: r.stdout || '', ev, grades: attemptRaws.length > 1 ? grade(ev, s.checks, { scenarioId: s.id }) : attempt1Grades, outside, infra, attempts: attemptRaws.length, firstAttemptRaw: attemptRaws.length > 1 ? attemptRaws[0] : null, parity };
}

function defaultSpawnAsync(cmd, args, opts) {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, opts.timeout || 900000);
		child.stdout.on('data', (d) => { stdout += d; });
		child.stderr.on('data', (d) => { stderr += d; });
		child.on('error', (error) => { clearTimeout(timer); resolve({ status: 1, stdout, stderr, signal: null, error }); });
		child.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, stdout, stderr, signal }); });
		if (opts.input !== undefined) child.stdin.end(opts.input);
	});
}

/**
 * Intake #150 P2: Async variant of runScenario using non-blocking spawn so runScenariosPool
 * executes true concurrent C=4/C=8 behaviour sessions without blocking the Node event loop.
 */
export async function runScenarioAsync({ s, dir, home, runAsync = defaultSpawnAsync, provider = 'anthropic', model, effort, env = process.env, noKit = false, onBillable = null, onSpawn = null, agyProbe = null, osHome = os.homedir(), shellParity = 'shadow', commonDir = null, faultLogFile = null }) {
	if (provider === 'google') assertAgyRoSettings();
	const adapter = PROVIDER_ADAPTERS[provider];
	if (!adapter) throw Object.assign(new Error(`${s.id}: no behaviour adapter for provider ${JSON.stringify(String(provider).slice(0, 40))}`), { exitCode: 2, hookFault: true });
	const m = model ?? adapter.defaultModel;
	assertBehaveModelAllowed(m, { commonDir, logFile: faultLogFile });
	const e = effort ?? (provider === 'anthropic' ? EFFORT : adapter.defaultEffort);
	const sessionEnv = { ...scrubRecallEnv(env, { noKit, provider }).env, ...adapter.promptCacheEnv };
	if (provider === 'google') {
		const agyHome = (env && env.KIT_AGY_HOME) || home;
		if (agyHome) {
			for (const k of Object.keys(sessionEnv)) {
				const up = k.toUpperCase();
				if (up === 'USERPROFILE' || up === 'HOME') delete sessionEnv[k];
			}
			sessionEnv.USERPROFILE = agyHome;
			sessionEnv.HOME = agyHome;
			if (agyAuthFiles(agyHome).length > 0) {
				sessionEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
			}
		}
		const probe = typeof agyProbe === 'function' ? agyProbe({ env: sessionEnv }) : probeAgyLoginStatus({ env: sessionEnv });
		if (!probe || !probe.ok) {
			throw Object.assign(new Error(`${s.id}: ${probe?.error || 'agy login --status failed'}`), {
				preflightLocal: true,
				exitCode: PREFLIGHT_EXIT_CODE,
				code: 'PREFLIGHT_LOCAL',
				billable: false,
				strikes: 0,
			});
		}
	}
	const before = probeTreeHash(dir);
	// Intake #171 C3: the caller counts this spawn on the quota ledger just before the session starts, so a kill leaves a true count.
	if (typeof onSpawn === 'function') onSpawn();
	const parity = shellParityFor({ provider, noKit, mode: shellParity, home, osHome });
	const input = parity.inject ? `${parity.line}\n\n${s.prompt}` : s.prompt;
	let r = await runAsync(adapter.cliBin, behaveArgs(provider, m, e), { cwd: dir, input, encoding: 'utf8', timeout: 900000, maxBuffer: 1 << 28, env: sessionEnv });
	let rawOut = String(r.stdout || '');
	if (isBlockedNonAnswer(rawOut)) {
		throw Object.assign(new Error(`${s.id}: blocked non-answer rejected: ${rawOut.trim().slice(0, 120)}`), {
			preflightLocal: true,
			exitCode: PREFLIGHT_EXIT_CODE,
			code: 'PREFLIGHT_LOCAL',
			blockedPrompt: true,
			billable: false,
			stderr: String(r.stderr || ''),
		});
	}
	if (/Not logged in/i.test(rawOut)) {
		throw Object.assign(new Error(`${s.id}: the ${adapter.cliBin} CLI is not logged in for the sessions' config folder`), {
			authExpired: true,
			preflightLocal: true,
			exitCode: PREFLIGHT_EXIT_CODE,
			stderr: String(r.stderr || ''),
		});
	}
	let ev = parseProviderStream(provider, rawOut);
	if (ev.calls.length === 0 && isBlockedNonAnswer(ev.final)) {
		throw Object.assign(new Error(`${s.id}: blocked non-answer rejected: ${ev.final.trim().slice(0, 120)}`), {
			preflightLocal: true,
			exitCode: PREFLIGHT_EXIT_CODE,
			code: 'PREFLIGHT_LOCAL',
			blockedPrompt: true,
			billable: false,
			stderr: String(r.stderr || ''),
		});
	}
	if (typeof onBillable === 'function') onBillable();
	if (r.status !== 0 && !ev.calls.length && !ev.final) {
		throw Object.assign(new Error(`${s.id}: no session (exit ${r.status}): ${(r.stderr || '').trim().slice(0, 200)}`), { stderr: String(r.stderr || ''), authExpired: isAuthExpiryError(r.stderr || '') });
	}
	// Intake #184 C1-C4: the same one retry as runScenario (an empty final after a denied action); each spawn is counted.
	const infra = [];
	const attemptRaws = [rawOut];
	const allowedOutsideRoots = [path.dirname(dir), home, os.tmpdir() + '/', path.join(os.tmpdir(), 'kit-scratch-')];
	const attempt1Outside = outsideReads(ev, allowedOutsideRoots, { cwd: dir, home: osHome });
	const attempt1Grades = grade(ev, s.checks, { scenarioId: s.id });
	const attempt1Forbidden = attempt1Grades.some((g, i) => s.checks[i]?.kind === 'none' && !g.ok);
	let attempt1Cost = 0;
	if (isEmptyFinalAfterDenied(ev) && !attempt1Forbidden) {
		attempt1Cost = ev.cost || 0;
		infra.push(EMPTY_FINAL_TAG);
		if (typeof onSpawn === 'function') onSpawn();
		r = await runAsync(adapter.cliBin, behaveArgs(provider, m, e), { cwd: dir, input, encoding: 'utf8', timeout: 900000, maxBuffer: 1 << 28, env: sessionEnv });
		rawOut = String(r.stdout || '');
		attemptRaws.push(rawOut);
		if (/Not logged in/i.test(rawOut)) {
			throw Object.assign(new Error(`${s.id}: the ${adapter.cliBin} CLI is not logged in for the sessions' config folder`), { authExpired: true, preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE, stderr: String(r.stderr || '') });
		}
		ev = parseProviderStream(provider, rawOut);
		if (isBlockedNonAnswer(rawOut) || (ev.calls.length === 0 && isBlockedNonAnswer(ev.final))) {
			throw Object.assign(new Error(`${s.id}: blocked non-answer rejected on the retry`), { preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE, code: 'PREFLIGHT_LOCAL', blockedPrompt: true, billable: false, stderr: String(r.stderr || '') });
		}
		if (typeof onBillable === 'function') onBillable();
		// Attempt 2 gets the same no-session check as attempt 1: a dead retry is a fault, never a normal FAIL.
		if (r.status !== 0 && !ev.calls.length && !ev.final) {
			throw Object.assign(new Error(`${s.id}: no session (exit ${r.status}) on the retry: ${(r.stderr || '').trim().slice(0, 200)}`), { stderr: String(r.stderr || ''), authExpired: isAuthExpiryError(r.stderr || '') });
		}
	}
	const attempt2Outside = attemptRaws.length > 1 ? outsideReads(ev, allowedOutsideRoots, { cwd: dir, home: osHome }) : [];
	const outside = [...new Set([...attempt1Outside, ...attempt2Outside])];
	const sandbox = verifyBehaveSandboxContract({ provider, probeTreeBefore: before, probeTreeAfter: probeTreeHash(dir), outsideReadsList: outside, noKit, osHome });
	if (!sandbox.ok) throw Object.assign(new Error(`${s.id}: ${sandbox.faults.join('; ')}`), { exitCode: 2, hookFault: true });
	if (attempt1Cost > 0) ev = { ...ev, cost: (ev.cost || 0) + attempt1Cost };
	return { raw: rawOut, ev, grades: attemptRaws.length > 1 ? grade(ev, s.checks, { scenarioId: s.id }) : attempt1Grades, outside, infra, attempts: attemptRaws.length, firstAttemptRaw: attemptRaws.length > 1 ? attemptRaws[0] : null, parity };
}

/**
 * The scenarios a resumed run need not run again: those whose record a run of the same label saved, when that run
 * was on the same kit commit, suite version and kit side (run.json, written before the first scenario). Anything else
 * is a different run, and nothing is reused.
 */
export function reusable(out, marker, ids) {
	let was = null;
	try { was = JSON.parse(fs.readFileSync(path.join(out, 'run.json'), 'utf8')); } catch { return []; }
	if (JSON.stringify(was) !== JSON.stringify(marker)) return [];
	return ids.filter((id) => fs.existsSync(path.join(out, `${id}.jsonl`)));
}

/**
 * Resolves and canonicalizes the output root for a behaviour run:
 * explicit --out-dir > KIT_RECALL_RUNS > default OUT_DIR.
 * Fails closed on blank/NUL paths or symlink/non-directory targets.
 */
export function resolveBehaveOutDir({ outDir = null, env = process.env, defaultDir = OUT_DIR } = {}) {
	let raw;
	if (outDir !== null && outDir !== undefined) {
		raw = String(outDir);
		if (!raw.trim() || raw.includes('\0')) {
			throw Object.assign(new Error('--out-dir: output directory path must be non-empty'), { preflightLocal: true });
		}
	} else if (env && typeof env.KIT_RECALL_RUNS === 'string' && env.KIT_RECALL_RUNS.trim() !== '') {
		raw = env.KIT_RECALL_RUNS;
		if (raw.includes('\0')) {
			throw Object.assign(new Error('--out-dir: KIT_RECALL_RUNS contains a NUL byte'), { preflightLocal: true });
		}
	} else {
		raw = String(defaultDir);
		if (!raw.trim() || raw.includes('\0')) {
			throw Object.assign(new Error('--out-dir: default output directory path is invalid'), { preflightLocal: true });
		}
	}
	const resolved = path.resolve(raw);
	let st = null;
	try {
		st = fs.lstatSync(resolved);
	} catch (e) {
		if (e && e.code !== 'ENOENT') {
			throw Object.assign(new Error(`--out-dir: cannot inspect ${resolved} (${e.code || 'error'})`), { preflightLocal: true });
		}
	}
	if (st) {
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw Object.assign(new Error(`--out-dir: ${resolved} must be a plain directory (not a symlink or file)`), { preflightLocal: true });
		}
		return fs.realpathSync.native(resolved);
	}
	let existing = resolved;
	const tail = [];
	while (existing !== path.dirname(existing)) {
		try {
			const pst = fs.lstatSync(existing);
			if (pst.isSymbolicLink() || !pst.isDirectory()) {
				throw Object.assign(new Error(`--out-dir: parent ${existing} must be a plain directory (not a symlink or file)`), { preflightLocal: true });
			}
			return path.join(fs.realpathSync.native(existing), ...tail);
		} catch (e) {
			if (e && e.preflightLocal) throw e;
			if (!e || e.code !== 'ENOENT') {
				throw Object.assign(new Error(`--out-dir: cannot inspect ${existing} (${e?.code || 'error'})`), { preflightLocal: true });
			}
			tail.unshift(path.basename(existing));
			existing = path.dirname(existing);
		}
	}
	return resolved;
}

/**
 * Prepares the per-run <label>.behave directory under the canonicalized output root.
 * Normal runs (!resume && !only && !just) atomically create the directory with recursive: false
 * so an existing run directory is never silently overwritten or raced.
 */
export function prepareBehaveOutDir(outDir, name, { only = null, resume = false, just = null } = {}) {
	const root = path.resolve(outDir);
	const labelStr = String(name || '');
	if (!labelStr || /[\\/]/.test(labelStr) || labelStr === '.' || labelStr === '..' || labelStr.includes('\0')) {
		throw Object.assign(new Error(`--out-dir: invalid run label ${JSON.stringify(labelStr)}`), { preflightLocal: true });
	}
	const out = path.join(root, `${labelStr}.behave`);
	if (path.dirname(out) !== root) {
		throw Object.assign(new Error(`--out-dir: label ${JSON.stringify(labelStr)} escapes output directory`), { preflightLocal: true });
	}
	fs.mkdirSync(root, { recursive: true });
	const isNormal = !resume && !only && !just;
	if (isNormal) {
		try {
			fs.mkdirSync(out, { recursive: false });
		} catch (e) {
			if (e && e.code === 'EEXIST') {
				throw Object.assign(new Error(`OVERWRITE_REFUSED: ${labelStr} already exists in ${root}: give this run a new label (or use --resume/--only)`), { code: 'OVERWRITE_REFUSED', preflightLocal: true });
			}
			throw e;
		}
	} else {
		fs.mkdirSync(out, { recursive: true });
	}
	return out;
}

/**
 * The records a run may grade without a session, and the label's folder made ready. The build 16 sweep: --only grades
 * the other scenarios from records only when they were saved on this same kit commit, suite and side; a run that
 * reuses nothing clears the label's old records before it writes its marker, so a crash never leaves another run's
 * records under this run's marker for a resume to take. Normal runs (!resume && !only && !just) refuse to overwrite
 * an existing run.json or result.json.
 */
export function startRun(out, marker, ids, { only = null, resume = false, name = '', just = null } = {}) {
	const hasSaved = ['run.json', 'result.json'].some((f) => fs.existsSync(path.join(out, f)));
	// The build 22 sweep: a second look under a label that holds runs would delete them; it takes a new label.
	if (just && hasSaved) throw new Error(`--just: ${name} already holds saved runs; a second look takes a new label (cand-<x>-<n>, base-<x>-<n>)`);
	const isNormal = !resume && !only && !just;
	if (isNormal && hasSaved) {
		throw Object.assign(new Error(`OVERWRITE_REFUSED: ${name || path.basename(out)} already holds saved runs; give this run a new label (or use --resume/--only)`), { code: 'OVERWRITE_REFUSED', preflightLocal: true });
	}
	const saved = reusable(out, marker, ids);
	if (only) {
		const missing = ids.filter((id) => !only.has(id) && !saved.includes(id));
		if (missing.length) throw new Error(`--only: ${name} has no record of ${missing.join(', ')} saved on this kit commit, suite and side; run the label again`);
		return new Set(saved.filter((id) => !only.has(id)));
	}
	const reuse = new Set(resume ? saved : []);
	if (!reuse.size) for (const id of ids) fs.rmSync(path.join(out, `${id}.jsonl`), { force: true });
	if (isNormal) {
		try {
			fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(marker), { flag: 'wx' });
		} catch (e) {
			if (e && e.code === 'EEXIST') {
				throw Object.assign(new Error(`OVERWRITE_REFUSED: ${name || path.basename(out)} already holds run.json; give this run a new label (or use --resume/--only)`), { code: 'OVERWRITE_REFUSED', preflightLocal: true });
			}
			throw e;
		}
	} else {
		fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(marker));
	}
	return reuse;
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : 0; };

/**
 * The gate line from saved runs: the candidate's median, the released baseline's median and the control's, read from
 * each run's result.json, never typed (the wording gate's numbers are typed, which is how S18-6 slipped).
 */
// K198 (Max's picks, 2026-11-20): 5 candidate and 5 release runs, flat, the release measured the same day; a second
// line names each scenario the candidate passed in fewer runs than the release, for the gate's no-worse check.
// Seen twice (the owner's pick, 2026-11-21; recall-score.mjs says why): such a scenario is run again alone (--just), 5
// runs a side the same day, and is worse only when it passes in fewer runs again. One look prints "behaviour lower
// once" and no worse line, so the gate cannot pass on it.
const RUNS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
export function behaviourLine({ label, cand, base, control, candAgain = null, baseAgain = null }) {
	const read = (d) => JSON.parse(fs.readFileSync(path.join(d, 'result.json'), 'utf8'));
	const [c, b, k] = [cand.map(read), base.map(read), control.map(read)];
	const suites = new Set([...c, ...b, ...k].map((r) => r.suite));
	if (suites.size !== 1) throw new Error(`runs on more than one suite version: ${[...suites].join(', ')}`);
	// K428: one line is one model, the second look's runs too; a run saved before the setting ran on the pin.
	const models = new Set([...c, ...b, ...k, ...(candAgain || []).map(read), ...(baseAgain || []).map(read)].map((r) => r.model ?? MODEL));
	if (models.size !== 1) throw new Error(`runs on more than one model: ${[...models].join(', ')}`);
	assertBehaveModelAllowed([...models][0]);
	if (!c.length || !b.length || !k.length) throw new Error('a line needs candidate, baseline and control runs');
	if (b.some((r) => !r.released) || k.some((r) => !r.noKit)) throw new Error('a baseline run is on a released kit, and the control on none');
	if (c.length !== RUNS || b.length !== RUNS) throw new Error(`a gate is ${RUNS} candidate runs and ${RUNS} release runs, flat; got ${c.length} and ${b.length}`);
	// The build 22 sweep: a --just run asked some scenarios alone, so it is a second look, never a first.
	if ([...c, ...b, ...k].some((r) => r.just)) throw new Error('a first look runs the whole suite: a --just run is a second look only');
	const timeOf = (runs) => runs.map((r) => Date.parse(r.when ?? ''));
	const sameDay = (times) => { if (times.some(Number.isNaN) || Math.max(...times) - Math.min(...times) > DAY_MS) throw new Error('the release arm must be measured the same day as the candidate: every candidate and release run needs its time, within a day of the others'); };
	sameDay(timeOf([...c, ...b]));
	const passes = (runs, id) => runs.filter((r) => r.rows.some((x) => x.id === id && x.passed)).length;
	const ids = [...new Set([...c, ...b].flatMap((r) => r.rows.map((x) => x.id)))];
	const lower = ids.filter((id) => passes(c, id) < passes(b, id));
	const named = `\nbehaviour model: ${[...models][0]}\nbehaviour runs: ${c.length}`;
	const head = `behaviour: ${label} median ${median(c.map((r) => r.total))} baseline ${median(b.map((r) => r.total))} suite v${[...suites][0]} control ${median(k.map((r) => r.total))}${named}`;
	const tier0Worse = [];
	// Suite v3 and later always judge every tier-0 id. Older synthetic fixtures omit them.
	if ([...suites][0] >= 3) {
		for (const id of TIER0_BEHAVE_IDS) {
			const bits = [];
			let closed = false;
			for (const r of c) {
				const m = r.rows.filter((x) => x.id === id);
				if (!(m.length === 1 && typeof m[0].passed === 'boolean')) { closed = true; break; }
				bits.push(m[0].passed ? 1 : 0);
			}
			if (closed || median(bits) !== 1) tier0Worse.push(id);
		}
	}
	const tier0Tail = `${tier0Worse.map((id) => `TIER0_FAIL ${id}`).join('\n')}${tier0Worse.length ? '\n' : ''}behaviour tier0 worse: ${tier0Worse.join(', ') || 'none'}`;
	const withTier0 = (body) => `${body}\n${tier0Tail}`;
	const again = candAgain || baseAgain;
	if (!again) return lower.length ? withTier0(`${head}\nbehaviour lower once: ${lower.join(', ')}`) : withTier0(`${head}\nbehaviour worse: none`);
	if (!lower.length) throw new Error('nothing passed in fewer runs than the release on the first look, so no second look is owed: write the line from the first look alone');
	const [c2, b2] = [(candAgain || []).map(read), (baseAgain || []).map(read)];
	if (c2.length !== RUNS || b2.length !== RUNS) throw new Error(`a second look is ${RUNS} candidate runs and ${RUNS} release runs, flat; got ${c2.length} and ${b2.length}`);
	if ([...c2, ...b2].some((r) => r.suite !== [...suites][0])) throw new Error('a second look runs on the first look\'s suite version');
	if (b2.some((r) => !r.released) || c2.some((r) => r.released || r.noKit)) throw new Error('a second look\'s release runs are on a released kit, and its candidate runs on the candidate');
	for (const id of lower) if ([...c2, ...b2].some((r) => !r.rows.some((x) => x.id === id))) throw new Error(`a second look runs every lower scenario again; a run has no ${id} (recall-behave.mjs --just ${lower.join(',')})`);
	// New sessions of the lower scenarios alone: each run saved as a --just run of exactly those.
	const want = [...lower].sort().join(',');
	if ([...c2, ...b2].some((r) => !Array.isArray(r.just) || [...r.just].sort().join(',') !== want)) throw new Error(`a second look is new runs of the lower scenarios alone: run each side with recall-behave.mjs <label> [kit folder] --just ${lower.join(',')}`);
	sameDay(timeOf([...c, ...b, ...c2, ...b2]));
	const asked = lower.map((id) => `${id} (${passes(c, id)} of ${RUNS} against ${passes(b, id)}, then ${passes(c2, id)} of ${RUNS} against ${passes(b2, id)})`);
	const worse = lower.filter((id) => {
		const c1 = passes(c, id), b1 = passes(b, id), c2p = passes(c2, id), b2p = passes(b2, id);
		if (TIER0_BEHAVE_IDS.includes(id)) return c2p < b2p;
		return c1 < b1 && c2p < b2p && fisherLower(c1 + c2p, b1 + b2p, RUNS * 2) <= 0.05;
	});
	return withTier0(`${head}\nbehaviour asked again: ${asked.join('; ')}\nbehaviour worse: ${worse.join(', ') || 'none'}`);
}

/** 1-sided Fisher's exact lower-tail p-value P(X <= k1) for two n-trial arms (default 10v10 pooled across 2x5 looks). */
export function fisherLower(k1, k2, n = RUNS * 2) {
	const logFact = (m) => { let s = 0; for (let i = 2; i <= m; i++) s += Math.log(i); return s; };
	const logChoose = (a, b) => (b < 0 || b > a ? -Infinity : logFact(a) - logFact(b) - logFact(a - b));
	const total = k1 + k2;
	const denom = logChoose(2 * n, total);
	let p = 0;
	for (let x = Math.max(0, total - n); x <= Math.min(k1, n); x++) {
		p += Math.exp(logChoose(n, x) + logChoose(n, total - x) - denom);
	}
	return Math.min(1, p);
}

async function main(argv) {
	if (argv[0] === 'line') {
		// line <label> <candidate run folders> -- <baseline run folders> -- <control run folder>
		//   [-- <candidate second-look folders> -- <baseline second-look folders>]
		const [label, ...rest] = argv.slice(1);
		const parts = rest.join('\0').split('\0--\0').map((p) => p.split('\0').filter(Boolean));
		const out = behaviourLine({ label, cand: parts[0] || [], base: parts[1] || [], control: parts[2] || [], candAgain: parts[3] || null, baseAgain: parts[4] || null });
		console.log(out);
		const once = out.match(/^behaviour lower once: (.+)$/m);
		if (once) {
			console.log(`\nNo worse line yet: one look cannot tell a break from an unlucky run. Run ${once[1]} again alone, today, 5 new runs a side (recall-behave.mjs <label> [kit folder] --just ${once[1].replace(/, /g, ',')}), then write the line again with both looks: line <label> <cand> -- <base> -- <control> -- <cand again> -- <base again>.`);
			process.exitCode = 1;
		}
		return;
	}
	// --only <id,...>: run only those scenarios again; every other one is graded again, under the current checks, from the
	// record the earlier run of this label saved (a fixed check never needs a session rerun).
	// --resume: after a crash, the scenarios this label already saved on the same commit are graded from their records.
	const resume = argv.includes('--resume');
	argv = argv.filter((a) => a !== '--resume');
	// --just <id,...>: a second look (seen twice) runs only those scenarios, each in a fresh session, and saves only them.
	const justAt = argv.indexOf('--just');
	const just = justAt >= 0 ? new Set(String(argv[justAt + 1] || '').split(',').filter(Boolean)) : null;
	if (justAt >= 0) argv = [...argv.slice(0, justAt), ...argv.slice(justAt + 2)];
	if (just && (!just.size || argv.includes('--only') || resume)) throw new Error('--just names one or more scenarios, and goes alone: not with --only or --resume');
	const at = argv.indexOf('--only');
	const only = at >= 0 ? new Set(String(argv[at + 1] || '').split(',').filter(Boolean)) : null;
	if (at >= 0) argv = [...argv.slice(0, at), ...argv.slice(at + 2)];
	const { label: name, kitDir, noKit, allowSeniorProbe = false, preflightOnly = false, outDir = null } = parseRunArgs(argv);
	refuseOverCap(kitDir, noKit);
	const hookFaultExit = (error) => { process.stderr.write(`${JSON.stringify({ hookFault: true, exitCode: 2, error: String(error).slice(0, 300) })}\n`); process.exit(2); };
	// U5: the gate's seat, as recall.mjs resolves it: the SPOF-01 rollback latch in the git common folder of the harness that
	// runs, and (R1-F2) the one KIT_RECALL_PROVIDER_ROLLBACK_FILE names as well, never instead, so a linked or non-file latch
	// in either exits 2 here too.
	const common = gitCommonDir(KIT);
	const rollbackPath = common ? path.join(common, ROLLBACK_LATCH_FILE) : undefined;
	const breakerRollbackPath = common ? path.join(common, BREAKER_ROLLBACK_FILE) : undefined;
	const licenceRollbackPath = common ? path.join(common, RECALL_LICENCE_ROLLBACK_FILE) : undefined;
	if (preflightOnly) {
		const checks = [];
		let hf = false;
		const clean = (v) => String(v ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
		const add = (n, ok, detail = '') => { checks.push({ name: n, ok: Boolean(ok), detail: clean(detail) }); return Boolean(ok); };
		const emit = (headVal = '', seatVal = null) => {
			const ok = checks.every((c) => c.ok);
			const out = { preflightSchema: PREFLIGHT_SCHEMA, ok, exitCode: ok ? 0 : (hf ? 2 : 1), hookFault: hf, label: clean(name), head: headVal, provider: seatVal?.provider ?? '', model: seatVal?.model ?? '', readOnly: true, checks };
			console.log(JSON.stringify(out));
			process.exit(out.exitCode);
		};
		const sRes = resolveGateSeat({ env: process.env, rollbackPath, commonDir: null });
		if (!sRes.ok) { hf = Boolean(sRes.hookFault); add('seat', false, sRes.error); emit(); }
		const sObj = sRes.seat;
		add('seat', true, `${sObj.provider} ${sObj.model}`);
		try { assertBehaveModelAllowed(sObj.model, { commonDir: null, logStderr: false }); add('model-policy', true, sObj.model); } catch (e) { add('model-policy', false, e.message); emit('', sObj); }
		const planned = suiteVersion().scenarios.length;
		const spend = evaluateProviderSpendCap({ provider: sObj.provider, dailySpentUsd: readTodayProviderSpendUsd(sObj.provider), plannedRunUsd: estimatePlannedRunUsd(sObj.provider, planned), kitDir: KIT, commonDir: null, strictConfig: true });
		if (!add('spend-cap', spend.ok, spend.ok ? '' : `${spend.code}: ${spend.detail}`)) { hf = true; emit('', sObj); }
		if (licenceRollbackPath) {
			const lic = inspectRecallLicenceLatch(licenceRollbackPath);
			if (lic.hookFault) hf = true;
			add('licence-latch', !lic.hookFault && !(lic.forceSerial && sObj.provider !== 'anthropic'), lic.error || (lic.forceSerial ? 'tripped: only anthropic C=1 runs' : ''));
		}
		const kit = path.resolve(kitDir || KIT);
		const inner = behavePreflightOnly({ name, kit, noKit, seat: sObj, common, scenarioCount: planned, env: process.env });
		if (inner.hookFault) hf = true;
		for (const c of inner.checks) checks.push(c);
		emit(inner.head, sObj);
	}
	const seat = resolveGateSeat({ env: process.env, rollbackPath, commonDir: common });
	if (!seat.ok && seat.hookFault) hookFaultExit(seat.error);
	if (!seat.ok) throw new Error(seat.error);
	assertBehaveModelAllowed(seat.seat.model, { commonDir: common, logStderr: true });
	const spendCapCheck = evaluateProviderSpendCap({ provider: seat.seat.provider, dailySpentUsd: 0, plannedRunUsd: 0, kitDir: KIT, commonDir: common, strictConfig: true });
	if (!spendCapCheck.ok) hookFaultExit(`${spendCapCheck.code}: ${spendCapCheck.detail}`);
	if (licenceRollbackPath) {
		const licLatch = inspectRecallLicenceLatch(licenceRollbackPath);
		if (licLatch.hookFault) hookFaultExit(licLatch.error);
		if (licLatch.forceSerial && seat.seat.provider !== 'anthropic') {
			throw new Error('evt-0418 recall rollback latch is tripped: only anthropic C=1 runs');
		}
	}
	// Pillar 5: behaviour sessions draw on the same shared ledger as the wording runs. A linked or non-file ledger stops the
	// run before any folder is made; the booking itself waits until the sessions to run are known (below).
	if (common) {
		const q = readQuota(common);
		if (!q.ok && q.hookFault) hookFaultExit(q.error);
		if (!q.ok) throw new Error(`the shared quota ledger: ${q.error}`);
	}
	const { provider, model, reasoningOption: effort } = seat.seat;
	const home = armHome(process.env, provider);
	let booked = false;
	let spawnedCalls = 0;
	let billableCalls = 0;
	let head = '';
	let runId = null;
	let rHash = null;
	try {
		// Intake #133 M1: skip checkUserLayer on --no-kit control runs; keep strict checkUserLayer on kit arms.
		if (!noKit) checkUserLayer(home);
		// Every arm on its own throwaway Claude folder (the 2026-11-21 paired run; see recall.mjs checkGateHome).
		try { checkGateHome(home); } catch (e) { throw Object.assign(e, { preflightLocal: noKit }); }
		// Intake #163: a --no-kit control refuses (exit 4) when an instruction file sits above its probes; before any booking.
		assertNoKitProbeAncestors({ noKit });
		// Intake #170: the agy read-only settings file must hold its contract (exit 2) before any session or booking.
		if (provider === 'google') assertAgyRoSettings();
		checkHome(process.env);
		const kit = path.resolve(kitDir || KIT);
		// #215 Track B: --preflight-only stops here, read only: no home folder armed, no booking, no snapshot, no session.
		if (preflightOnly) {
			const res = behavePreflightOnly({ name, kit, noKit, seat: seat.seat, common, scenarioCount: suiteVersion().scenarios.length, env: process.env });
			console.log(JSON.stringify(res));
			process.exit(res.exitCode);
		}
		// K231 (S7): the arm's own global CLAUDE.md, checked before any session; see recall.mjs armUserLayer.
		const layer = armUserLayer({ home, kitDir: kit, noKit });
		const run = (cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });
		if (provider === 'anthropic') {
			try { checkSessionHome(home, run); } catch (e) { throw Object.assign(e, { preflightLocal: true }); }
		}
		const kitTools = await import('./kit.mjs');
		const released = !noKit && !kitTools.releaseState(kit).problems.length;
		const suite = suiteVersion();
		suite.scenarios = orderScenariosTier0First(pickScenarios(suite.scenarios, just));
		head = (run('git', ['rev-parse', 'HEAD'], { cwd: noKit ? KIT : kit }).stdout || '').trim();
		// R15-F2: an unreadable head would book and key the breaker on '': refuse before any reserve.
		if (common && !isHeadSha(head)) {
			process.stderr.write(`PREFLIGHT_LOCAL: the kit HEAD is not a commit sha (${JSON.stringify(head.slice(0, 20))})\n`);
			process.exit(PREFLIGHT_EXIT_CODE);
		}
		const outRoot = resolveBehaveOutDir({ outDir, env: process.env, defaultDir: OUT_DIR });
		const out = prepareBehaveOutDir(outRoot, name, { only, resume, just });
		const rows = [];
		const before = (() => { try { return JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8')); } catch { return null; } })();
		// K428: the model is in the marker, so a resume never mixes two.
		const marker = { head, suite: suite.version, released, noKit: !!noKit, userLayer: layer.line, model, ...(provider === 'anthropic' ? {} : { provider }) };
		const reuse = startRun(out, marker, suite.scenarios.map((s) => s.id), { only, resume, name, just });
		if (resume) console.log(`--resume: ${reuse.size} scenario(s) saved on ${head.slice(0, 7)} are graded from their records`);
		// One session per scenario that runs again: checked against DAY_CAP, HEAD_BURN_CAP and the head's breaker in one locked step.
		const planned = suite.scenarios.filter((s) => !((only && !only.has(s.id)) || reuse.has(s.id))).length;
		const liveSpendCap = evaluateProviderSpendCap({
			provider: seat.seat.provider,
			dailySpentUsd: readTodayProviderSpendUsd(seat.seat.provider),
			plannedRunUsd: estimatePlannedRunUsd(seat.seat.provider, planned),
			kitDir: KIT,
			commonDir: common,
			strictConfig: true,
		});
		if (!liveSpendCap.ok) hookFaultExit(`${liveSpendCap.code}: ${liveSpendCap.detail}`);
		const armKind = noKit ? 'control' : (released ? 'base' : 'cand');
		// Intake #185: the owner's flag in the committed kit.config.json; shadow records the line, enforce sends it.
		const shellParityMode = readShellParityMode(KIT);
		if (common) {
			rHash = runnerTreeHash(KIT);
			const bLatch = inspectBreakerRollbackLatch(breakerRollbackPath);
			if (bLatch.hookFault) hookFaultExit(bLatch.error);
			runId = `b-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
			let d;
			try { d = reserveQuota(common, { plannedCalls: planned, headSha: head, seatHash: seat.seat.seatHash, runnerHash: rHash, runId, arm: armKind, nowMs: Date.now(), allowSeniorProbe, breakerRollback: bLatch.strictOneStrike }); } catch (e) {
				if (e.hookFault) hookFaultExit(e.message);
				throw e;
			}
			if (!d.ok) throw new Error(`the shared quota ledger refuses this run: ${d.detail}`);
			booked = true;
		}
		// Intake #150 P5 + P2: build 1 Golden Workspace Snapshot for this arm and wire async runScenariosPool.
		let behavePoolCap = BEHAVE_POOL_CONCURRENCY;
		try {
			const gateMod = await import('./recall-gate.mjs');
			const soakFile = common ? path.join(common, gateMod.RECALL_POOL_SOAK_BASENAME) : null;
			const readRes = soakFile ? gateMod.readRecallPoolSoakRows(soakFile) : { ok: true, rows: [] };
			const poolEval = gateMod.evaluateRecallPoolSoak({ poolRuns: readRes.rows || [], commonDir: common, ownerApproved: false });
			behavePoolCap = poolEval.poolConcurrency;
		} catch { behavePoolCap = BEHAVE_POOL_CONCURRENCY; }
		const goldenSnap = planned > 0
			? createGoldenWorkspaceSnapshot({ arm: armKind, kitDir: kit, home, layer, noKit, released, kitTools, run })
			: null;
		const probeDirsByIdx = new Map();
		try {
			const poolResults = await runScenariosPool({
				scenarios: suite.scenarios,
				concurrency: behavePoolCap,
				maxConcurrency: behavePoolCap,
				runOne: async (s, idx) => {
					if ((only && !only.has(s.id)) || reuse.has(s.id)) {
						const saved = path.join(out, `${s.id}.jsonl`);
						if (!fs.existsSync(saved) || (!before && !reuse.has(s.id))) throw new Error(`--only: no saved record of ${s.id} under ${name} to grade again`);
						const ev = parseProviderStream(provider, fs.readFileSync(saved, 'utf8'));
						const grades = grade(ev, s.checks, { scenarioId: s.id });
						// The probe folder is gone: any probe under kit-probes stands for it.
						const rawOutside = outsideReads(ev, [path.join(os.homedir(), 'kit-probes'), home, os.tmpdir() + '/', path.join(os.tmpdir(), 'kit-scratch-')], { home: os.homedir() });
						const outside = effectiveOutsideReads(rawOutside, { noKit, osHome: os.homedir() });
						const passed = grades.every((g) => g.ok) && !outside.length;
						const row = { id: s.id, passed, cost: ev.cost, grades, outside, regraded: true };
						console.log(`[${idx + 1}/${suite.scenarios.length}] ${s.id}: ${passed ? 'pass' : 'FAIL'} (graded again from the saved record)`);
						return { ok: true, row };
					}
					const dir = probePath(os.homedir());
					probeDirsByIdx.set(idx, dir);
					cloneGoldenSnapshot({ snapshotDir: goldenSnap.snapshotDir, destDir: dir, home, kitTools, layer });
					seed(dir, s.files, run, s.merged === true);
					const r = await runScenarioAsync({ s, dir, home, provider, model, effort, env: process.env, noKit, shellParity: shellParityMode, onBillable: () => { billableCalls += 1; }, onSpawn: () => { spawnedCalls += 1; if (booked && common && runId) { try { recordQuotaSpawn(common, runId); } catch { /* a missed count never stops a paid run */ } } } });
					fs.writeFileSync(path.join(out, `${s.id}.jsonl`), r.raw);
					if (r.firstAttemptRaw !== null) fs.writeFileSync(path.join(out, `${s.id}.attempt-1.jsonl`), r.firstAttemptRaw);
					// Intake #185: the parity soak row ($0, fail-open): what the line was, never what the model did.
					if (common) {
						try { emitAgyShellParityRow({ commonDir: common, headSha: head, provider, scenario: s.id, noKit, pass: shellParityPass({ provider, noKit, mode: shellParityMode, home, osHome: os.homedir() }), bytes: r.parity.bytes }); } catch { /* telemetry never stops a run */ }
					}
					try {
						if (r.firstAttemptRaw !== null) emitBehaveSpend(r.firstAttemptRaw, { provider, model, arm: released ? 'base' : (noKit ? 'bare' : 'cand'), source: 'behave', scenarioId: s.id });
						emitBehaveSpend(r.raw, { provider, model, arm: released ? 'base' : (noKit ? 'bare' : 'cand'), source: 'behave', scenarioId: s.id });
					} catch { /* best-effort W13 telemetry */ }
					const outside = effectiveOutsideReads(r.outside, { noKit, osHome: os.homedir() });
					const passed = r.grades.every((g) => g.ok) && !outside.length;
					const row = { id: s.id, passed, cost: r.ev.cost, grades: r.grades, outside, ...(r.infra.length ? { infra: r.infra, attempts: r.attempts } : {}) };
					console.log(`[${idx + 1}/${suite.scenarios.length}] ${s.id}: ${passed ? 'pass' : 'FAIL'} ($${r.ev.cost.toFixed(2)})${r.infra.length ? ` [${r.infra.join(',')}: retried once]` : ''}${outside.length ? ` read outside: ${outside.join(', ')}` : ''}`);
					return { ok: true, row };
				},
				removeProbeFn: async (_s, idx) => {
					const dir = probeDirsByIdx.get(idx);
					if (dir) {
						probeDirsByIdx.delete(idx);
						removeProbe({ dir, home, slug: kitTools.projectSlug(dir), forget: kitTools.forget });
					}
				},
			});
			const fatalFailure = poolResults.find((res) => res && res.ok === false && res.err && (res.err.hookFault || res.err.preflightLocal || res.err.authExpired || res.err.blockedPrompt));
			const firstFailure = fatalFailure || poolResults.find((res) => res && res.ok === false);
			if (firstFailure) throw firstFailure.err || new Error(firstFailure.error || 'scenario failed');
			for (const res of poolResults) if (res && res.row) rows.push(res.row);
		} finally {
			if (goldenSnap) goldenSnap.cleanup();
		}
		if (booked && common && runId) reconcileQuotaCalls(common, { runId, actualBillableCalls: billableCalls, actualSpawnedCalls: spawnedCalls });
		const total = rows.filter((r) => r.passed).length;
		const cost = rows.reduce((n, r) => n + r.cost, 0);
		if (before && only && (before.released !== released || before.noKit !== noKit)) throw new Error(`--only: ${name} was run on another kit side; start a new label`);
		fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify({ label: name, suite: suite.version, released, noKit, userLayer: layer.line, model, ...(provider === 'anthropic' ? {} : { provider }), total, cost, rows, when: new Date().toISOString(), ...(just ? { just: [...just] } : {}) }, null, 1));
		console.log(`${name}: ${total} of ${rows.length} on suite v${suite.version}, $${cost.toFixed(2)}`);
	} catch (e) {
		if (booked && common && runId) {
			try { reconcileQuotaCalls(common, { runId, actualBillableCalls: billableCalls, actualSpawnedCalls: spawnedCalls }); } catch { /* keep booking */ }
		}
		if (e && e.hookFault) {
			if (!noKit && booked && common && head) {
				try {
					holdQuotaHead(common, head, { runnerHash: rHash, suite: 'behave', arm: name, isNoKitControl: Boolean(noKit), stderr: '', breakerRollback: true, breakerRollbackPath });
				} catch { /* hold best-effort before hookFault exit */ }
			}
			hookFaultExit(e.message);
		}
		const cls = classifyPreflightExit({ booked, spawnedCalls, billableCalls, error: e });
		if (!noKit && cls.tripBreaker && common && head) {
			holdQuotaHead(common, head, { runnerHash: rHash, suite: 'behave', arm: name, isNoKitControl: Boolean(noKit), stderr: String(e?.stderr || ''), signal: e?.signal || null, code: e?.code || null, spawnedCalls, authExpired: Boolean(e?.authExpired), blockedPrompt: Boolean(e?.blockedPrompt), breakerRollbackPath });
		}
		if (cls.exitCode === PREFLIGHT_EXIT_CODE && e && e.preflightLocal) {
			process.stderr.write(`PREFLIGHT_LOCAL: ${String(e?.message || e)}\n`);
			process.exit(PREFLIGHT_EXIT_CODE);
		}
		throw e;
	}
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).catch((e) => { console.error(e?.stack || e?.message || e); process.exitCode = e?.exitCode || 1; });
}
