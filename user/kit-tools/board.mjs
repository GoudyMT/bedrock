#!/usr/bin/env node
// Build 6 U4: the Build Dashboard. It reads docs/ledger/{runs,findings,list-moves,asks}.jsonl and the fence-expand rows
// of <git common>/kit-events.jsonl, and nothing else. A server starts only behind the visual lock, and only on 127.0.0.1.
//   node user/kit-tools/board.mjs summary | report [--json | --csv] | ensure [--auto] | stop | ui  [--root <dir>] [--port <n>]
//   node user/kit-tools/board.mjs ensure --wave0 --build-key <id> [--open] [--reopen] | mark-opened | dismiss --build-key <id>
// ensure --wave0 is a build's first start: it needs no open loop run, prints a dashboard_ready line, and opens a browser at
// most once per build key (.kit/dashboard-state.json). KIT_NO_DASHBOARD=1 turns it off.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import safeSpawn from './safe-spawn.cjs';
import { claimOpen, releaseOpen, readSharedBuilds, updateSharedBuild } from './build-key.mjs';
import { LEDGER_FILES, readLedger } from './ledger.mjs';
import { fenceExpandSummary } from './plan-drift.mjs';

let streamRegistryMod = null;
let eventLogMod = null;
let safeReadMod = null;
let memoryCoreMod = null;
let memoryKillMod = null;
let contractsMod = null;
let liveSnapshotMod = null;
let driftDetailMod = null;
let streamReadersMod = null;
let gapTelemetryMod = null;
let boardUiMod = null;
let agentFeedMod = null;
let memoryContribMod = null;
let stageScorecardMod = null;
try { streamRegistryMod = await import('./stream-registry.mjs'); } catch { /* optional sibling */ }
try { eventLogMod = await import('./event-log.mjs'); } catch { /* optional sibling */ }
try { safeReadMod = await import('./safe-read.mjs'); } catch { /* optional sibling */ }
try { memoryCoreMod = await import('./memory-core.mjs'); } catch { /* optional sibling */ }
try { memoryKillMod = await import('./memory-kill.mjs'); } catch { /* optional sibling */ }
try { contractsMod = await import('./contracts.mjs'); } catch { /* optional sibling */ }
try { liveSnapshotMod = await import('./live-snapshot.mjs'); } catch { /* optional sibling */ }
try { driftDetailMod = await import('./drift-detail.mjs'); } catch { /* optional sibling */ }
try { streamReadersMod = await import('./stream-readers.mjs'); } catch { /* optional sibling */ }
try { gapTelemetryMod = await import('./gap-telemetry.mjs'); } catch { /* optional sibling */ }
try { boardUiMod = await import('./board-ui.mjs'); } catch { /* optional sibling */ }
try { agentFeedMod = await import('./agent-feed.mjs'); } catch { /* optional sibling */ }
try { memoryContribMod = await import('./memory-contrib.mjs'); } catch { /* optional sibling */ }
try { stageScorecardMod = await import('./stage-scorecard.mjs'); } catch { /* optional sibling */ }

export const DASHBOARD_TITLE = 'Build Dashboard';
export const FORBIDDEN_TELEMETRY_FILES = Object.freeze(['triage-spans.jsonl', 'b5b-shadow.jsonl']);
export const BUILD_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const LAUNCH_CONFIG_FILE = 'board-launch-config.json';
export const LAUNCH_CONFIG_MAX_BYTES = 2048;
export const BOARD_SCHEMA_VERSION = 1;
export const SSE_MAX_CLIENTS = streamRegistryMod?.SSE_MAX_CLIENTS ?? 8;
export const SSE_PING_MS = streamRegistryMod?.SSE_PING_MS ?? 15000;
export const SSE_DRAIN_TIMEOUT_MS = streamRegistryMod?.SSE_DRAIN_TIMEOUT_MS ?? 5000;
export const IDLE_SNAPSHOT_FILE = 'kit-idle.json';
export const IDLE_SNAPSHOT_MAX_BYTES = 64 * 1024;
export const MEM_EVENTS_FILE = 'mem-events.jsonl';
export const MEM_EVENTS_ROT_FILE = 'mem-events.1.jsonl';
export const MEM_FEED_READ_CAP_BYTES = 512 * 1024;
export const MEM_FEED_RECENT_CAP = 100;
export const ALLOWED_MEMORY_ADAPTERS = Object.freeze(['claude', 'agy', 'codex', 't3', 'generic']);
export const VISUALS_CSP_HEADER = "default-src 'none'; sandbox";
export const BOARD_V266_STREAM_NAMES = Object.freeze([
	'agents',
	'build',
	'sweep',
	'ci',
	'release',
	'drift',
	'scorecard',
	'gapTelemetry',
	'driftDetail',
]);
export const BOARD_SSE_EVENT_NAMES = Object.freeze([
	...BOARD_V266_STREAM_NAMES.map((s) => `stream:${s}`),
	'stream:agentFeed',
	'build-stage',
	'unit-close',
	'kit-events',
	'mem:check',
	'mem:pull',
	'mem:use',
	'mem:miss',
	'mem:abstain',
	'mem:hit',
	'mem:update',
	'mem:promote',
	'mem:dream_start',
	'mem:dream_done',
	'memory:fault',
	'memory:reset',
]);
const KNOWN_BOARD_STREAMS = new Set([
	...BOARD_V266_STREAM_NAMES,
	'agentFeed',
	'events',
	'memory',
	'idle',
]);
const MAX_STREAM_QUERY_ITEMS = 20;
const VISUAL_DIR_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const VISUAL_SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;
const STREAM_SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;
const KID_RE = /^k\d+$/;
const SCRUB_LOCAL_MAX_BYTES = 16 * 1024;
const PROHIBITED_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const OPEN_RDONLY_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

const FORBIDDEN_BUILD_KEYS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const LAUNCH_CONFIG_KEYS = Object.freeze(['execPath', 'boardScript', 'port', 'buildKey', 'repoRoot', 'commonDir']);
const UNSAFE_LAUNCH_CHARS = /["'`$%^&|<>;!*?\x00-\x1f\x7f]|[^\x20-\x7e]/;
const PRINTABLE_ASCII_TEXT = /^[\x20-\x7e\r\n]*$/;
const WMI_PS_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	'$p = $env:KIT_BOARD_LAUNCH_CONFIG',
	'if (-not $p -or -not (Test-Path -LiteralPath $p -PathType Leaf)) { exit 3 }',
	'$it = Get-Item -LiteralPath $p -Force',
	'if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 4 }',
	'if ($it.Length -gt 2048) { exit 5 }',
	'$c = Get-Content -LiteralPath $p -Raw -Encoding Ascii | ConvertFrom-Json',
	'if (-not $c.execPath -or -not $c.boardScript -or -not $c.repoRoot -or -not $c.port) { exit 6 }',
	'$port = [int]$c.port',
	'if ($port -lt 1 -or $port -gt 65535) { exit 7 }',
	'$cmd = \'"\' + $c.execPath + \'" "\' + $c.boardScript + \'" ui --root "\' + $c.repoRoot + \'" --port \' + $port',
	"$sc = [System.Management.ManagementClass]'\\\\.\\root\\cimv2:Win32_ProcessStartup'",
	'$si = $sc.CreateInstance()',
	'$si.ShowWindow = 0',
	"$r = ([System.Management.ManagementClass]'\\\\.\\root\\cimv2:Win32_Process').Create($cmd, $c.repoRoot, $si)",
	'if ($r.ReturnValue -ne 0) { exit (10 + [int]$r.ReturnValue) }',
	'Write-Output $r.ProcessId',
].join('\n');
export const WMI_ENCODED_COMMAND = Buffer.from(WMI_PS_SCRIPT, 'utf16le').toString('base64');

const STATE_FILE = 'kit-dashboard.json';
const DEFAULT_PORT = 4718;
const LAST_PORT = 4799;
const DEFAULT_STREAK_TARGET = 10;
const START_WAIT_MS = 5000;
const DEFAULT_GRACE_MS = 30 * 60 * 1000;
const OPENED_FILE = 'kit-dashboard-opened.json';
const IDLE_CHECK_MS = 60 * 1000;
const FORMULA_LEAD = /^[\s|=+\-@]/;
const CSV_COLUMNS = ['ver', 'build', 'ts', 'evRef', 'cleanRun', 'cleanChecksTotal', 'streak', 'repN', 'repUsd', 'repPct', 'hookP50', 'hookP95', 'contractFaults', 'stage', 'kneeMaxPct', 'airbags', 'handoffs', 'singleFamilyRoots', 'redRejectedFp', 'add', 'del', 'codeAdd', 'testAdd', 'auth', 'apiUsd', 'subEqUsd', 'tokTurn', 'callTurn', 'shChars', 'subHitPct', 'subCwTok', 'exp', 'l4'];

// The real path of target when it stays inside root, else null (a missing file, or a link that leads out).
function containedPath(root, target) {
	let realRoot;
	let real;
	try {
		realRoot = fs.realpathSync.native(root);
		real = fs.realpathSync.native(path.resolve(realRoot, target));
	} catch {
		return null;
	}
	const rel = path.relative(realRoot, real);
	const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
	return inside ? real : null;
}

const normPath = (p) => {
	let s = String(p).replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\/, '');
	return process.platform === 'win32' ? s.toLowerCase() : s;
};
const kitToolsDirOf = (opts = {}) => opts.kitToolsDir ?? path.join(opts.homeDir ?? os.homedir(), '.claude', 'kit-tools');
const jsonAt = (file) => {
	try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};
const boardConfig = (root) => jsonAt(path.join(root, 'kit.config.json'))?.board || {};
const isValidPort = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;

// A repo is a kit source checkout only when the out-of-repo installer record matches both this script's path and the repo's git common dir.
// This script may be the source checkout's copy, the installed copy in the kit-tools folder, or the copy in the root's own
// worktree of that checkout (which shares its git common dir, checked below).
function isKitRepoRoot(root, opts = {}) {
	if (typeof opts.isKitRepo === 'boolean') return opts.isKitRepo;
	const at = containedPath(kitToolsDirOf(opts), 'kit-source.json');
	const src = at === null ? null : jsonAt(at);
	if (!src || typeof src.sourceRoot !== 'string' || src.sourceRoot === '' || typeof src.gitCommonDir !== 'string' || src.gitCommonDir === '') return false;
	const common = commonDirOf(root);
	if (common === null) return false;
	try {
		const selfReal = fs.realpathSync.native(fileURLToPath(import.meta.url));
		const real = (p) => { try { return normPath(fs.realpathSync.native(p)); } catch { return null; } };
		const expected = [path.join(src.sourceRoot, 'user', 'kit-tools', 'board.mjs'), path.join(kitToolsDirOf(opts), 'board.mjs'), path.join(root, 'user', 'kit-tools', 'board.mjs')].map(real);
		if (!expected.includes(normPath(selfReal))) return false;
		return normPath(fs.realpathSync.native(common)) === normPath(fs.realpathSync.native(src.gitCommonDir));
	} catch {
		return false;
	}
}

/**
 * Whether the owner's visual lock is approved. A kit source checkout reads its kit.config.json board block and needs the
 * named spec file inside the root; another project reads ~/.claude/kit-tools/visual-lock-approved.json outside the repo.
 *
 * Args:
 *     root: the project folder
 *     opts.isKitRepo: explicit override for kit vs consumer repo
 *     opts.homeDir: home folder holding .claude/kit-tools (for tests)
 *
 * Returns:
 *     { ok } or { ok: false, reason }
 */
export function checkVisualLock(root, opts = {}) {
	const kit = isKitRepoRoot(root, opts);
	const at = kit ? containedPath(root, 'kit.config.json') : containedPath(kitToolsDirOf(opts), 'visual-lock-approved.json');
	const data = at === null ? null : jsonAt(at);
	const board = (kit ? data?.board : data) || {};
	if (board.visualLockApproved !== true) return { ok: false, reason: 'the visual lock is not approved' };
	const expectedSha = board.visualSpecSha256;
	const verifySha = (specPath) => {
		if (typeof expectedSha === 'string' && expectedSha !== '') {
			if (!specPath || !fs.statSync(specPath).isFile()) return { ok: false, reason: 'the visual lock spec file is missing for sha256 check' };
			// A checkout with autocrlf holds the spec with CRLF endings: the pin is over its LF text, or its bytes as they are.
			const bytes = fs.readFileSync(specPath);
			const hashes = [bytes, Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')].map((b) => crypto.createHash('sha256').update(b).digest('hex'));
			if (!hashes.includes(expectedSha.toLowerCase())) return { ok: false, reason: 'the visual lock spec sha256 mismatch' };
		}
		return null;
	};
	if (!kit) {
		if (boardConfig(root).visualLockApproved === false) return { ok: false, reason: 'the visual lock is turned off in repo config' };
		if (typeof expectedSha === 'string' && expectedSha !== '') {
			const cRef = board.visualSpecRef || boardConfig(root).visualSpecRef;
			const cSpec = typeof cRef === 'string' && cRef !== '' && !path.isAbsolute(cRef) && !cRef.split(/[\\/]/).includes('..') ? containedPath(root, cRef) : null;
			const bad = verifySha(cSpec);
			if (bad) return bad;
		}
		return { ok: true };
	}
	const ref = board.visualSpecRef;
	if (typeof ref !== 'string' || ref === '' || path.isAbsolute(ref) || ref.split(/[\\/]/).includes('..')) return { ok: false, reason: 'the visual lock names no spec file inside the project' };
	const spec = containedPath(root, ref);
	if (spec === null || !fs.statSync(spec).isFile()) return { ok: false, reason: 'the visual lock spec file is missing or outside the project' };
	const bad = verifySha(spec);
	if (bad) return bad;
	return { ok: true };
}

/** One CSV cell: text a spreadsheet would run as a formula gets a leading quote mark. */
export function csvCell(value) {
	let text = value === null || value === undefined ? '' : String(value);
	if (typeof value === 'string' && FORMULA_LEAD.test(text)) text = `'${text}`;
	return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// The rows of one ledger file inside the root; a shadow file, a file outside it or a faulty row throws.
function ledgerRows(file, root, kind) {
	const refuse = (name) => {
		if (FORBIDDEN_TELEMETRY_FILES.includes(name)) throw new Error(`board: ${name} is shadow telemetry and is never read`);
	};
	refuse(path.basename(file));
	const real = containedPath(root, file);
	if (real === null) throw new Error(`board: ${path.basename(file)} is outside the project root, or cannot be read`);
	refuse(path.basename(real));
	const read = readLedger(real, kind);
	if (!read.ok) throw new Error(`board: ${path.basename(file)}: ${read.errors[0]}`);
	return read.rows;
}

/** The number of things a ledger records: each row's count, or 1 when it has none. */
export function streamCount(file, { root, kind }) {
	return ledgerRows(file, root, kind).reduce((n, row) => n + (Number.isInteger(row.count) ? row.count : 1), 0);
}

function commonDirOf(root) {
	const r = safeSpawn.gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	return r.status === 0 ? path.resolve(root, r.stdout.trim()) : null;
}

function branchOf(root) {
	try {
		const r = safeSpawn.gitRead(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
		if (r && r.status === 0 && typeof r.stdout === 'string') {
			const b = r.stdout.trim();
			if (b && b !== 'HEAD') return b;
		}
	} catch { /* ignore */ }
	return 'main';
}

function readEventRows(common) {
	if (common === null) return [];
	const file = path.join(common, 'kit-events.jsonl');
	let st;
	try { st = fs.lstatSync(file); } catch { return []; }
	if (st.isSymbolicLink() || !st.isFile()) return [];
	let text = '';
	try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
	const rows = [];
	text.slice(0, text.lastIndexOf('\n') + 1).split('\n').forEach((line) => {
		if (!line.trim()) return;
		try {
			const row = JSON.parse(line);
			if (isObject(row)) rows.push(row);
		} catch { /* corrupt row skipped */ }
	});
	return rows;
}

function liveStageFromEvents(common) {
	const rows = readEventRows(common);
	let best = null;
	let bestTs = -Infinity;
	for (const row of rows) {
		if (row.kind !== 'build-stage' && row.kind !== 'unit-close') continue;
		const parsed = typeof row.at === 'string' ? Date.parse(row.at) : Number.NaN;
		const ts = Number.isNaN(parsed) ? bestTs : parsed;
		if (best !== null && ts < bestTs) continue;
		bestTs = ts;
		if (row.kind === 'build-stage') {
			const build = typeof row.buildKey === 'string' && row.buildKey ? row.buildKey : (typeof row.build === 'string' && row.build ? row.build : null);
			best = {
				kind: 'build-stage',
				buildKey: build,
				build,
				stage: typeof row.stage === 'string' && row.stage ? row.stage : 'S0',
				detail: typeof row.detail === 'string' ? row.detail : (typeof row.msg === 'string' ? row.msg : ''),
				src: typeof row.src === 'string' ? row.src : null,
				at: typeof row.at === 'string' ? row.at : null,
			};
		} else {
			const build = typeof row.buildKey === 'string' && row.buildKey ? row.buildKey : (typeof row.build === 'string' && row.build ? row.build : (typeof row.unit === 'string' && row.unit ? row.unit : 'live'));
			best = {
				kind: 'unit-close',
				buildKey: typeof row.buildKey === 'string' ? row.buildKey : (typeof row.build === 'string' ? row.build : null),
				build,
				unit: typeof row.unit === 'string' ? row.unit : null,
				stage: typeof row.unit === 'string' && row.unit ? `unit-close ${row.unit}` : 'unit-close',
				detail: typeof row.head === 'string' && row.head ? `head ${row.head.slice(0, 7)}` : '',
				src: 'unit',
				at: typeof row.at === 'string' ? row.at : null,
			};
		}
	}
	return best;
}

function formatElapsed(ms) {
	if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'not started';
	const totalSec = Math.floor(ms / 1000);
	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	const s = totalSec % 60;
	if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
	if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
	return `${s}s`;
}

function realTimeFromState(common, live, latest, nowMs) {
	const safeNow = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
	const latestTs = latest && typeof latest.ts === 'string' ? Date.parse(latest.ts) : Number.NaN;
	const liveTs = live && typeof live.at === 'string' ? Date.parse(live.at) : Number.NaN;
	const liveIsNewer = Boolean(live) && (!Number.isFinite(latestTs) || (Number.isFinite(liveTs) && liveTs > latestTs));
	if (liveIsNewer) {
		const targetBuild = live.buildKey || live.build || null;
		let startMs = Infinity;
		for (const row of readEventRows(common)) {
			if (row.kind !== 'build-stage') continue;
			const rowBuild = typeof row.buildKey === 'string' && row.buildKey ? row.buildKey : (typeof row.build === 'string' && row.build ? row.build : null);
			if (targetBuild && rowBuild !== targetBuild) continue;
			const parsed = typeof row.at === 'string' ? Date.parse(row.at) : Number.NaN;
			if (Number.isFinite(parsed) && parsed < startMs) startMs = parsed;
		}
		if (!Number.isFinite(startMs) && typeof live.at === 'string') {
			const parsed = Date.parse(live.at);
			if (Number.isFinite(parsed)) startMs = parsed;
		}
		const hasStart = Number.isFinite(startMs);
		const elapsedMs = hasStart ? Math.max(0, safeNow - startMs) : null;
		return {
			status: 'active',
			phase: typeof live.stage === 'string' && live.stage ? live.stage : 'S0',
			build: typeof live.build === 'string' && live.build ? live.build : targetBuild,
			detail: typeof live.detail === 'string' ? live.detail : '',
			startedAt: hasStart ? new Date(startMs).toISOString() : null,
			elapsedMs,
			elapsed: formatElapsed(elapsedMs),
		};
	}
	if (latest) {
		const parsedTs = typeof latest.ts === 'string' ? Date.parse(latest.ts) : Number.NaN;
		return {
			status: 'idle',
			phase: typeof latest.stage === 'string' && latest.stage ? latest.stage : 'complete',
			build: typeof latest.build === 'string' && latest.build ? latest.build : null,
			detail: typeof latest.evRef === 'string' ? latest.evRef : '',
			startedAt: Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : null,
			elapsedMs: null,
			elapsed: 'not started',
		};
	}
	return {
		status: 'waiting',
		phase: 'Waiting for first Stage 0 event',
		build: null,
		detail: '',
		startedAt: null,
		elapsedMs: null,
		elapsed: 'not started',
	};
}

function hasBuildStage(common, buildKey) {
	return readEventRows(common).some((row) => row.kind === 'build-stage' && (row.buildKey === buildKey || row.build === buildKey));
}

async function emitBuildStageBestEffort(common, row) {
	try {
		if (eventLogMod && typeof eventLogMod.appendEventBestEffort === 'function') {
			return eventLogMod.appendEventBestEffort(common, row);
		}
	} catch { /* optional sibling */ }
	return { ok: false, skipped: true };
}

/**
 * What the page shows, read from the committed ledgers and the fence-expand events.
 *
 * Args:
 *     root: the project folder
 *     opts.isKitRepo: as checkVisualLock takes it
 *
 * Returns:
 *     the summary object; a ledger that cannot be read is named in needsYou
 */
export function buildSummary(root, opts = {}) {
	const kit = isKitRepoRoot(root, opts);
	const config = boardConfig(root);
	const needsYou = [];
	const read = (kind) => {
		const file = path.join(root, 'docs', 'ledger', LEDGER_FILES[kind]);
		if (!fs.existsSync(file)) return [];
		try { return ledgerRows(file, root, kind); } catch (e) { needsYou.push(e.message); return []; }
	};
	const runs = read('runs');
	const findings = read('findings');
	const listMoves = read('list-moves');
	const asks = read('asks');
	let drift = { plannedCount: 0, expandedCount: 0, expandedFiles: [] };
	let live = null;
	let common = null;
	try {
		common = commonDirOf(root);
		if (common !== null) {
			const { plannedCount, expandedCount, expandedFiles } = fenceExpandSummary(common);
			drift = { plannedCount, expandedCount, expandedFiles };
			live = liveStageFromEvents(common);
		}
	} catch (e) {
		needsYou.push(e.message);
	}
	const latest = runs.length ? runs[runs.length - 1] : null;
	const realTime = realTimeFromState(common, live, latest, opts.now);
	const total = (rows) => rows.reduce((n, r) => n + (Number.isInteger(r.count) ? r.count : 1), 0);
	const simple = config.viewMode === 'simple' || (config.viewMode !== 'developer' && !kit);
	return {
		title: DASHBOARD_TITLE,
		branch: branchOf(root),
		view: simple ? 'simple' : 'developer',
		streakTarget: config.cleanRunStreakTarget ?? DEFAULT_STREAK_TARGET,
		runs,
		latest,
		live,
		realTime,
		counts: { findings: total(findings), listMoves: total(listMoves), asks: total(asks) },
		drift,
		needsYou,
	};
}

/** The runs rows as CSV, one line per build. */
export function renderCsv(summary) {
	const columns = [...new Set([...CSV_COLUMNS, ...summary.runs.flatMap((row) => Object.keys(row))])];
	return [columns, ...summary.runs.map((row) => columns.map((c) => row[c]))].map((cells) => `${cells.map(csvCell).join(',')}\n`).join('');
}

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ENTITIES[c]);
const shown = (value, unit = '') => (value === null || value === undefined ? 'not measured' : `${value}${unit}`);
const INLINE_VIEW_SCRIPT = "\nfor (const b of document.querySelectorAll('button[data-set]')) b.addEventListener('click', () => { document.body.dataset.view = b.dataset.set; });\n";
const INLINE_SCRIPT_HASH = crypto.createHash('sha256').update(INLINE_VIEW_SCRIPT, 'utf8').digest('base64');
const V270_SCRIPT_HASH = boardUiMod && typeof boardUiMod.V270_SCRIPT_HASH === 'string' ? boardUiMod.V270_SCRIPT_HASH : '';
// Dual-hash CSP: legacy INLINE_SCRIPT_HASH first, V270_SCRIPT_HASH second, img-src 'self', connect-src 'self' (no frame-ancestors 'none').
export const BOARD_CSP_HEADER = "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-" + INLINE_SCRIPT_HASH + "'" + (V270_SCRIPT_HASH ? " 'sha256-" + V270_SCRIPT_HASH + "'" : '') + "; img-src 'self'; connect-src 'self'";

/**
 * The page: Needs you, the four cards, the four health pills, planned against expanded files and the Simple | Dev switch.
 * Every value from a ledger is escaped.
 */
export function renderHtml(summary, opts = {}) {
	const view = opts.viewMode ?? summary.view;
	const latest = summary.latest || {};
	const live = summary.live || null;
	const both = (dev, simple) => `<span class="dev">${dev}</span><span class="simple">${simple}</span>`;
	const card = (label, value, note) => `<section class="card"><h2>${label}</h2><p class="big">${esc(value)}</p><p class="note">${esc(note)}</p></section>`;
	const pill = (label, value) => `<li>${label}: <b>${esc(value)}</b></li>`;
	const spent = summary.latest ? `$${((latest.apiUsd || 0) + (latest.subEqUsd || 0)).toFixed(2)}` : 'not measured';
	const clean = summary.latest ? (latest.cleanRun ? 'clean' : 'not clean') : (live ? live.stage : 'Waiting for first Stage 0 event');
	const cleanNote = summary.latest ? `Clean-run streak ${latest.streak ?? 0} of ${summary.streakTarget}` : (live ? (live.detail || `live (${live.kind})`) : `Clean-run streak 0 of ${summary.streakTarget}`);
	const headerBuild = latest.build ?? (live ? (live.build || live.stage) : 'Waiting for first Stage 0 event');
	const rt = summary.realTime || {};
	const rtPhase = typeof rt.phase === 'string' && rt.phase ? rt.phase : (live?.stage || latest.stage || 'Waiting for first Stage 0 event');
	const rtStatus = typeof rt.status === 'string' && rt.status ? rt.status : (live ? 'active' : (summary.latest ? 'idle' : 'waiting'));
	const rtElapsed = typeof rt.elapsedMs === 'number' && Number.isFinite(rt.elapsedMs) && rt.elapsedMs >= 0
		? formatElapsed(rt.elapsedMs)
		: (typeof rt.elapsed === 'string' && rt.elapsed ? rt.elapsed : 'not started');
	const rtNote = `phase: ${rtPhase} | status: ${rtStatus}`;
	const needs = summary.needsYou.length
		? `<ol>${summary.needsYou.map((line) => `<li>${esc(line)}</li>`).join('')}</ol>`
		: '<p class="quiet">&#10003; Nothing is waiting on you</p>';
	const files = summary.drift.expandedFiles.map((f) => `<li>${esc(f)}</li>`).join('');
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${BOARD_CSP_HEADER}">
<title>${DASHBOARD_TITLE}</title>
<style>
:root { color-scheme: dark; --bg: #0f1216; --panel: #181d24; --text: #e6e9ee; --muted: #9aa4b2; --line: #2a313b; }
body { margin: 0; padding: 16px; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, sans-serif; }
header, .cards, .pills { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
.card, .box { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin: 6px 0; }
.card, .card-realtime { flex: 1 1 180px; }
.big { font-size: 24px; margin: 4px 0; }
.note, .quiet { color: var(--muted); margin: 0; }
.needs { max-height: 160px; overflow: auto; }
.pills { list-style: none; padding: 0; }
h1 { font-size: 20px; margin: 0; }
h2 { font-size: 13px; margin: 0; color: var(--muted); }
button { background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; }
body[data-view="developer"] .simple, body[data-view="simple"] .dev:not(button) { display: none; }
</style>
</head>
<body data-view="${view === 'simple' ? 'simple' : 'developer'}">
<header><h1>${DASHBOARD_TITLE}</h1><span class="note">${esc(headerBuild)}</span><span><button type="button" data-set="simple">Simple</button> | <button type="button" data-set="developer">Dev</button></span></header>
<section class="box needs"><h2>Needs you</h2>${needs}</section>
<div class="cards">
${card(both('Accuracy', 'Quality'), clean, cleanNote)}
${card('Time', 'not measured', 'elapsed against plan')}
<section class="card card-realtime" data-card="real-time"><h2>Real Time</h2><p class="big">${esc(rtElapsed)}</p><p class="note">${esc(rtNote)}</p></section>
${card(both('Cost', 'Spent'), spent, `tokens per turn: ${shown(latest.tokTurn)}`)}
${card(both('Drift', 'On Track'), summary.drift.expandedCount, 'files added to the plan')}
</div>
<ul class="pills box">
${pill('Unplanned stops', shown(latest.airbags))}
${pill('Idle re-read waste', 'not measured')}
${pill('Busy shared slots', 'not measured')}
${pill('Asks the rules required', summary.counts.asks)}
</ul>
<section class="box"><h2>Planned against expanded files</h2><p>planned: ${esc(summary.drift.plannedCount || 'not recorded')} | expanded: ${esc(summary.drift.expandedCount)}</p><ul>${files}</ul></section>
<p class="note">from kit-events.jsonl and docs/ledger; confirmed findings and moves on record: ${esc(summary.counts.findings)} and ${esc(summary.counts.listMoves)}</p>
<script>${INLINE_VIEW_SCRIPT}</script>
</body>
</html>
`;
}

// The health reply of a server on this port, or null.
function health(port) {
	return new Promise((resolve) => {
		const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1000 }, (res) => {
			let body = '';
			res.on('data', (d) => { body += d; });
			res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
		});
		req.on('timeout', () => req.destroy());
		req.on('error', () => resolve(null));
	});
}

/**
 * Whether the browser may open by itself: only when board.autoOpenBrowser is on, never under CI, a test run or with no
 * terminal, and at most once per loop run (openedRunId is the run that already opened it).
 * Returns { open, reason }.
 */
export function openDecision({ autoOpenBrowser, env = {}, isTTY, runId, openedRunId }) {
	if (autoOpenBrowser !== true) return { open: false, reason: 'board.autoOpenBrowser is not true' };
	if (env.CI || env.GITHUB_ACTIONS) return { open: false, reason: 'a CI run' };
	if (env.NODE_TEST_CONTEXT) return { open: false, reason: 'a test run' };
	if (!isTTY) return { open: false, reason: 'no terminal' };
	if (typeof runId !== 'string' || runId === '') return { open: false, reason: 'no build run is open' };
	if (runId === openedRunId) return { open: false, reason: 'already opened for this run' };
	return { open: true, reason: '' };
}

/** The post-closeout idle exit: the server stops once no run is open and nothing asked for the page for the grace time. */
export function idleExitDue({ runOpen, idleMs, graceMs }) {
	return runOpen !== true && idleMs >= graceMs;
}

// The loop driver's log: the run open now (or null) and whether any run was ever started here.
function loopRuns(common) {
	const state = { runId: null, everRan: false };
	if (common === null) return state;
	let text = '';
	try { text = fs.readFileSync(path.join(common, 'kit-loop.jsonl'), 'utf8'); } catch { return state; }
	for (const line of text.split('\n')) {
		if (!line) continue;
		let e = null;
		try { e = JSON.parse(line); } catch { continue; }
		if (e && e.kind === 'start' && typeof e.run === 'string') { state.runId = e.run; state.everRan = true; }
		else if (e && e.kind === 'close') state.runId = null;
	}
	return state;
}

const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/$/;
// What a browser needs to start. Everything else stays behind, so no token, key or database address reaches it.
const BROWSER_ENV = /^(?:PATH|PATHEXT|HOME|USER|LOGNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|LANG|LC_[A-Z_]+|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_[A-Z_]+|DBUS_SESSION_BUS_ADDRESS|WSL_DISTRO_NAME|WSL_INTEROP)$/i;

/** True for a path that starts like a network share, in any mix of the two slashes. */
export function isUncPath(p) {
	return /^[\\/]{2}/.test(String(p));
}

/**
 * How to open this dashboard's page on a desktop, whether or not there is a terminal.
 *
 * Args:
 *     url: this server's loopback address
 *     platform: process.platform
 *     env: the environment to read
 *
 * Returns:
 *     { cmd, args, env } to start with no shell, or null: another address, a CI or test run, KIT_NO_DASHBOARD=1, a remote
 *     or headless machine, or a Windows folder that is not a local path
 */
export function launchPlan({ url, platform, env = {} }) {
	const match = LOOPBACK_URL.exec(String(url));
	if (!match) return null;
	const port = Number(match[1]);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	const names = Object.keys(env);
	const get = (name) => env[names.find((k) => k.toUpperCase() === name.toUpperCase())];
	if (env.CI || env.GITHUB_ACTIONS || env.NODE_TEST_CONTEXT || env.KIT_NO_DASHBOARD === '1') return null;
	const display = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
	// A Windows desktop never has DISPLAY: its own console or remote-desktop session, or the T3 Code desktop host, is the proof.
	const desktop = platform === 'win32' && (/^(?:Console|RDP-Tcp#\d+)$/i.test(String(get('SESSIONNAME') ?? '')) || Boolean(get('T3CODE_DESKTOP_HOST_SCOPE')));
	if ((env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) && !display && !desktop) return null;
	const clean = Object.fromEntries(names.filter((k) => BROWSER_ENV.test(k)).map((k) => [k, env[k]]));
	if (platform === 'win32') {
		// The system's own rundll32 by its full path, never one found by name in a project folder.
		const system = get('SystemRoot') || get('windir');
		if (!system || isUncPath(system) || !/^[A-Za-z]:[\\/]/.test(system) || system.split(/[\\/]/).includes('..')) return null;
		return { cmd: path.win32.join(system, 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', url], env: clean };
	}
	if (platform === 'darwin') return { cmd: '/usr/bin/open', args: [url], env: clean };
	// wslview runs a Windows program, so it needs WSL's interop; without it only a display can open a page.
	if (env.WSL_DISTRO_NAME && env.WSL_INTEROP) return { cmd: 'wslview', args: [url], env: clean };
	return display ? { cmd: 'xdg-open', args: [url], env: clean } : null;
}

// Opens the page in the default browser: one detached spawn with no shell and no pipes, from node's own folder. The result
// is { ok, reason }: ok when the program started, else why not ("no_launch_plan" or "spawn_error").
function tryOpen(url) {
	const plan = launchPlan({ url, platform: process.platform, env: process.env });
	if (plan === null) return Promise.resolve({ ok: false, reason: 'no_launch_plan' });
	return new Promise((resolve) => {
		try {
			const child = spawn(plan.cmd, plan.args, { env: plan.env, cwd: path.dirname(process.execPath), detached: true, stdio: 'ignore', windowsHide: true });
			child.once('error', () => resolve({ ok: false, reason: 'spawn_error' }));
			child.once('spawn', () => {
				child.unref();
				resolve({ ok: true, reason: '' });
			});
		} catch {
			resolve({ ok: false, reason: 'spawn_error' });
		}
	});
}
const openBrowser = async (url) => (await tryOpen(url)).ok;

const BUILD_STATE = ['.kit', 'dashboard-state.json'];
const BUILD_STATE_CAP = 16 * 1024;
const BUILD_STATE_READ_MAX = 1024 * 1024;
const LOCK_WAIT_MS = 10000;
const LOCK_STALE_MS = 5000;
const SHADOW_ROW_MAX = 400;
const DASHBOARD_SHADOW_BASENAME = 'shadow-evt-0434-dashboard-feed.jsonl';
export const DASHBOARD_SHADOW_CONFIG = Object.freeze({
	basename: DASHBOARD_SHADOW_BASENAME,
	rollbackLatchPath: null,
	maxBytes: SHADOW_ROW_MAX,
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
/** Fail-open Tier-0 shadow telemetry emitter for shadow-evt-0434-dashboard-feed.jsonl (rollbackLatchPath: null). */
export function emitDashboardShadow(common, record = {}, opts = {}) {
	let fd = null;
	try {
		const override = opts.filePath || process.env.KIT_BOARD_SHADOW_PATH || '';
		if (process.env.NODE_TEST_CONTEXT && !override) return { ok: true, skipped: true, hookFault: false };
		const file = override || (common ? path.join(common, 'shadow', DASHBOARD_SHADOW_BASENAME) : '');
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
			buildKey: shadowRedact(record.buildKey, 48, 'default'),
			event: shadowRedact(record.event, 24, 'ensure'),
			method: shadowRedact(record.method, 16, 'detached'),
			alive60: record.alive60 !== false,
			flash: Number.isInteger(record.flash) ? record.flash : 0,
			orphans: Number.isInteger(record.orphans) ? record.orphans : 0,
			fpNoBuild: Number.isInteger(record.fpNoBuild) ? record.fpNoBuild : 0,
			lostRows: Number.isInteger(record.lostRows) ? record.lostRows : 0,
			corruptRows: Number.isInteger(record.corruptRows) ? record.corruptRows : 0,
			hookFault: Boolean(record.hookFault),
		};
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16, 8]) {
			const trial = {
				...clean,
				buildKey: clean.buildKey.slice(0, cap),
				event: clean.event.slice(0, Math.min(24, cap)),
				method: clean.method.slice(0, Math.min(16, cap)),
			};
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
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const realOrResolved = (p) => {
	const full = path.resolve(String(p));
	try { return fs.realpathSync.native(full); } catch { return full; }
};

/** Strict build-key validator: /^[A-Za-z0-9._-]{1,64}$/, refusing prototype keys, traversal, and leading dash. */
export function isValidBuildKey(key) {
	if (typeof key !== 'string' || !BUILD_KEY_RE.test(key)) return false;
	if (FORBIDDEN_BUILD_KEYS.has(key) || key.includes('..') || key.startsWith('-')) return false;
	return true;
}

function isSafeLaunchPath(p, platform = process.platform) {
	if (typeof p !== 'string' || p === '' || isUncPath(p) || UNSAFE_LAUNCH_CHARS.test(p)) return false;
	if (p.split(/[\\/]/).includes('..')) return false;
	if (/[\\/]$/.test(p)) return false;
	return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/');
}

/**
 * Validates board-launch-config.json: pinned execPath and board.mjs, integer port 1..65535, strict buildKey,
 * safe local paths, pure ASCII JSON <= 2048 B.
 */
export function validateLaunchConfig(cfg, opts = {}) {
	if (!isObject(cfg)) return { ok: false, errors: ['launch config is not an object'], config: null };
	const platform = opts.platform ?? process.platform;
	const errors = [];
	for (const k of Object.keys(cfg)) if (!LAUNCH_CONFIG_KEYS.includes(k)) errors.push(`unknown launch config key ${k}`);
	const expectedExec = realOrResolved(opts.execPath ?? process.execPath);
	const expectedBoard = realOrResolved(opts.boardScript ?? fileURLToPath(import.meta.url));
	const samePath = (a, b) => normPath(realOrResolved(a)) === normPath(realOrResolved(b));
	if (!isSafeLaunchPath(cfg.execPath, platform) || !samePath(cfg.execPath, expectedExec)) errors.push('execPath is not pinned to process.execPath');
	if (!isSafeLaunchPath(cfg.boardScript, platform) || !samePath(cfg.boardScript, expectedBoard)) errors.push('boardScript is not pinned to resolved board.mjs');
	if (!isValidPort(cfg.port)) errors.push('port must be an integer between 1 and 65535');
	if (!isValidBuildKey(cfg.buildKey)) errors.push('buildKey failed strict validation');
	if (!isSafeLaunchPath(cfg.repoRoot, platform)) errors.push('repoRoot is not a safe local path');
	if (!isSafeLaunchPath(cfg.commonDir, platform)) errors.push('commonDir is not a safe local path');
	const clean = {
		execPath: cfg.execPath,
		boardScript: cfg.boardScript,
		port: cfg.port,
		buildKey: cfg.buildKey,
		repoRoot: cfg.repoRoot,
		commonDir: cfg.commonDir,
	};
	const text = `${JSON.stringify(clean)}\n`;
	if (!PRINTABLE_ASCII_TEXT.test(text)) errors.push('launch config holds non-ASCII text');
	if (Buffer.byteLength(text, 'utf8') > LAUNCH_CONFIG_MAX_BYTES) errors.push(`launch config exceeds ${LAUNCH_CONFIG_MAX_BYTES} bytes`);
	return { ok: errors.length === 0, errors, config: errors.length === 0 ? clean : null };
}

/** Writes board-launch-config.json atomically as a regular <= 2048 B ASCII file in commonDir, refusing symlinks. */
export function writeLaunchConfig(common, cfg, opts = {}) {
	const v = validateLaunchConfig(cfg, opts);
	if (!v.ok) return { ok: false, errors: v.errors, file: null };
	let dirSt;
	try { dirSt = fs.lstatSync(common); } catch (e) { return { ok: false, errors: [`commonDir unreadable (${e.code || e.message})`], file: null }; }
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { ok: false, errors: ['commonDir is not a plain folder'], file: null };
	const file = path.join(common, LAUNCH_CONFIG_FILE);
	const existing = fs.lstatSync(file, { throwIfNoEntry: false });
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		return { ok: false, errors: [`${LAUNCH_CONFIG_FILE} is a symlink or not a plain file`], file: null };
	}
	const text = `${JSON.stringify(v.config)}\n`;
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
		for (let i = 0; ; i++) {
			try {
				const before = fs.lstatSync(file, { throwIfNoEntry: false });
				if (before && (before.isSymbolicLink() || !before.isFile())) {
					fs.rmSync(tmp, { force: true });
					return { ok: false, errors: [`${LAUNCH_CONFIG_FILE} is a symlink or not a plain file`], file: null };
				}
				fs.renameSync(tmp, file);
				break;
			} catch (e) {
				if (i >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
					fs.rmSync(tmp, { force: true });
					return { ok: false, errors: [`cannot write ${LAUNCH_CONFIG_FILE} (${e.code || e.message})`], file: null };
				}
				sleepMs(15 * (i + 1));
			}
		}
		const after = fs.lstatSync(file);
		if (after.isSymbolicLink() || !after.isFile() || after.size > LAUNCH_CONFIG_MAX_BYTES) {
			return { ok: false, errors: [`${LAUNCH_CONFIG_FILE} failed post-write verification`], file: null };
		}
		return { ok: true, errors: [], file, config: v.config };
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		return { ok: false, errors: [`cannot write ${LAUNCH_CONFIG_FILE} (${e.code || e.message})`], file: null };
	}
}

/** Silent Windows WMI PowerShell launch plan using constant -EncodedCommand and JSON launch config path in env. */
export function wmiLaunchPlan({ configFile, platform = process.platform, env = process.env } = {}) {
	if (platform !== 'win32') return null;
	if (!isSafeLaunchPath(configFile, 'win32')) return null;
	const names = Object.keys(env || {});
	const get = (name) => env[names.find((k) => k.toUpperCase() === name.toUpperCase())];
	const system = get('SystemRoot') || get('windir');
	if (!system || !isSafeLaunchPath(system, 'win32')) return null;
	const clean = Object.fromEntries(names.filter((k) => BROWSER_ENV.test(k)).map((k) => [k, env[k]]));
	clean.KIT_BOARD_LAUNCH_CONFIG = configFile;
	return {
		cmd: path.win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
		args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', WMI_ENCODED_COMMAND],
		env: clean,
	};
}

/** Server start method: 'wmi' on Windows unless board.startMethod is 'detached', else 'detached'. */
export function startMethodOf(root, platform = process.platform) {
	if (platform !== 'win32') return 'detached';
	return boardConfig(root).startMethod === 'detached' ? 'detached' : 'wmi';
}

/** Which surface shows the dashboard: kit.config.json dashboardSurface "t3" or "os", else "auto". */
export function dashboardSurface(root, opts = null) {
	const value = jsonAt(path.join(root, 'kit.config.json'))?.dashboardSurface;
	const configured = value === 't3' || value === 'os' ? value : 'auto';
	if (opts && opts.probe === true) return probeDashboardSurface(root, opts);
	return configured;
}

/**
 * #132 T3 iframe / dashboardSurface probe: evaluates kit.config.json dashboardSurface ("t3" | "os" | "auto"),
 * T3 host/iframe environment signals, loopback URL, headless/CI/KIT_NO_DASHBOARD=1 suppression, and OS launch
 * availability without gating desktop browser launch on isTTY.
 */
export function probeDashboardSurface(root, opts = {}) {
	const env = opts && opts.env ? opts.env : process.env;
	const platform = opts && opts.platform ? opts.platform : process.platform;
	const url = opts && typeof opts.url === 'string' && opts.url ? opts.url : `http://127.0.0.1:${DEFAULT_PORT}/`;
	const configured = dashboardSurface(root);
	const names = Object.keys(env || {});
	const get = (name) => {
		const k = names.find((x) => x.toUpperCase() === name.toUpperCase());
		return k === undefined ? '' : String(env[k] ?? '');
	};
	const disabledByEnv = get('KIT_NO_DASHBOARD') === '1';
	const isCi = Boolean(get('CI') || get('GITHUB_ACTIONS'));
	const isTest = Boolean(get('NODE_TEST_CONTEXT'));
	const hasDesktopScope = Boolean(get('T3CODE_DESKTOP_HOST_SCOPE'));
	const hasT3Thread = Boolean(get('T3CODE_THREAD_ID') || get('T3_THREAD_ID') || get('T3_ACP_MCP_NODE') || get('T3_ACP_MCP_CALL'));
	const t3HostDetected = hasDesktopScope || hasT3Thread || Boolean(get('T3CODE_HOST') || get('T3_CODE_HOST'));
	const rawIframe = get('T3CODE_IFRAME') || get('T3_CODE_IFRAME') || get('T3CODE_PREVIEW_IFRAME');
	const iframeExplicitOn = rawIframe === '1' || rawIframe.toLowerCase() === 'true';
	const iframeExplicitOff = rawIframe === '0' || rawIframe.toLowerCase() === 'false';
	const iframeSupported = !iframeExplicitOff && iframeExplicitOn;
	const osLaunchAvailable = launchPlan({ url, platform, env }) !== null;
	const headless = !osLaunchAvailable && !iframeSupported;
	const loopbackOnly = LOOPBACK_URL.test(String(url));
	let resolved;
	let reason;
	if (disabledByEnv) {
		resolved = 'none';
		reason = 'kit_no_dashboard';
	} else if (configured === 't3') {
		resolved = 't3';
		reason = iframeSupported ? 'configured_t3_iframe' : (t3HostDetected ? 'configured_t3_host' : 'configured_t3');
	} else if (configured === 'os') {
		resolved = osLaunchAvailable ? 'os' : 'none';
		reason = osLaunchAvailable ? 'configured_os' : (isCi ? 'ci' : (isTest ? 'test' : 'headless'));
	} else if (iframeSupported && !isCi && !isTest) {
		resolved = 't3';
		reason = 'auto_t3_iframe';
	} else if (osLaunchAvailable) {
		resolved = 'os';
		reason = t3HostDetected ? 'auto_os_in_t3_host' : 'auto_os';
	} else {
		resolved = 'none';
		reason = isCi ? 'ci' : (isTest ? 'test' : 'headless');
	}
	return {
		configured,
		resolved,
		surface: resolved === 't3' ? 't3' : (resolved === 'os' ? 'os' : configured),
		reason,
		t3HostDetected,
		iframeSupported,
		osLaunchAvailable,
		headless,
		isCi,
		isTest,
		disabledByEnv,
		loopbackOnly,
		gatedOnTty: false,
	};
}

// The state is written only as a plain file in a real .kit folder: a link is never followed or replaced.
function absentOr(file, kind) {
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	return !st || (!st.isSymbolicLink() && st[kind]());
}

// The builds the state file holds. A missing, oversized or damaged file holds none.
function readBuilds(root) {
	let doc = null;
	try {
		const file = path.join(root, ...BUILD_STATE);
		const st = fs.lstatSync(file);
		if (st.isFile() && st.size <= BUILD_STATE_READ_MAX) doc = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch { /* none */ }
	const builds = isObject(doc) && isObject(doc.builds) ? Object.entries(doc.builds) : [];
	return new Map(builds.filter(([key, entry]) => isValidBuildKey(key) && isObject(entry)));
}

// Writes the builds whole (temp file, then rename), dropping the oldest entries until the file is within the cap.
function writeBuilds(root, builds, keep) {
	const serialize = () => `${JSON.stringify({ builds: Object.fromEntries(builds) })}\n`;
	const ageOf = (e) => Math.max(0, ...[e.openedAt, e.dismissedAt, e.updatedAt].map((t) => Date.parse(t) || 0));
	let text = serialize();
	if (Buffer.byteLength(text) > BUILD_STATE_CAP) {
		for (const key of [...builds.keys()].filter((k) => k !== keep).sort((a, b) => ageOf(builds.get(a)) - ageOf(builds.get(b)))) {
			builds.delete(key);
			text = serialize();
			if (Buffer.byteLength(text) <= BUILD_STATE_CAP) break;
		}
	}
	const file = path.join(root, ...BUILD_STATE);
	const tmp = `${file}.${process.pid}.tmp`;
	fs.rmSync(tmp, { force: true });
	fs.writeFileSync(tmp, text, { flag: 'wx' });
	for (let tries = 0; ; tries++) {
		try {
			fs.renameSync(tmp, file);
			return;
		} catch (e) {
			// Windows refuses a rename over a file another process is reading; it lets go within moments.
			if (tries >= 100 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
				fs.rmSync(tmp, { force: true });
				throw e;
			}
			sleepMs(20);
		}
	}
}

// Runs fn while this process alone holds the state's lock file; null when the lock cannot be taken.
function withStateLock(root, fn) {
	const lock = `${path.join(root, ...BUILD_STATE)}.lock`;
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	let fd = null;
	for (let waited = 0; fd === null && waited < LOCK_WAIT_MS; waited += 20) {
		try {
			fd = fs.openSync(lock, 'wx');
		} catch (e) {
			if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
			// A lock left by a process that died is taken over.
			try {
				if (Date.now() - fs.lstatSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
			} catch { /* gone already */ }
			sleepMs(20);
		}
	}
	if (fd === null) return null;
	try {
		return fn();
	} finally {
		fs.closeSync(fd);
		try { fs.rmSync(lock, { force: true }); } catch { /* the next writer takes it over once stale */ }
	}
}

// Changes one build's entry and returns it, or null when the state cannot be written.
function updateBuild(root, key, change) {
	try {
		// The folder is checked before the lock is made inside it; the file is checked while the lock is held.
		if (!absentOr(path.join(root, BUILD_STATE[0]), 'isDirectory')) return null;
		return withStateLock(root, () => {
			if (!absentOr(path.join(root, ...BUILD_STATE), 'isFile')) return null;
			const builds = readBuilds(root);
			const held = builds.get(key) || {};
			const stamp = (v) => (typeof v === 'string' && v.length <= 40 ? v : null);
			const whole = (v) => (Number.isInteger(v) ? v : null);
			const surface = ['t3', 'os', 'auto'].includes(held.surface) ? held.surface : null;
			const entry = { openedAt: stamp(held.openedAt), dismissedAt: stamp(held.dismissedAt), port: whole(held.port), pid: whole(held.pid), surface };
			change(entry);
			entry.updatedAt = new Date().toISOString();
			builds.set(key, entry);
			writeBuilds(root, builds, key);
			return entry;
		});
	} catch {
		return null;
	}
}

/**
 * The rows of one shadow telemetry file, triage-spans.jsonl or b5b-shadow.jsonl. The dashboard never shows them.
 *
 * Args:
 *     file: the path of the file; any other name throws
 *
 * Returns:
 *     { rows, faults }: a row is read only as JSON of at most 400 ASCII bytes with no evRef key; a linked file gives none
 */
export function readShadowRows(file) {
	const name = path.basename(file);
	if (!FORBIDDEN_TELEMETRY_FILES.includes(name)) throw new Error(`board: ${name} is no shadow telemetry file`);
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return { rows: [], faults: [] };
	if (st.isSymbolicLink() || !st.isFile()) return { rows: [], faults: [`${name} is a link or not a plain file`] };
	const hasEvRef = (v) => v !== null && typeof v === 'object' && (Object.hasOwn(v, 'evRef') || Object.values(v).some(hasEvRef));
	const rows = [];
	const faults = [];
	// latin1 keeps one character per byte, so the length below is the byte length and any byte past ASCII is seen.
	fs.readFileSync(file, 'latin1').split('\n').forEach((raw, n) => {
		const line = raw.replace(/\r$/, '');
		if (!line) return;
		const fault = (why) => faults.push(`${name} line ${n + 1} ${why}`);
		if (line.length > SHADOW_ROW_MAX) return fault(`is over ${SHADOW_ROW_MAX} bytes`);
		if (!/^[\x20-\x7e\t]+$/.test(line)) return fault('is not ASCII');
		let row = null;
		try { row = JSON.parse(line); } catch { /* faulted below */ }
		if (!isObject(row)) return fault('is not a JSON object');
		if (hasEvRef(row)) return fault('carries an evRef');
		rows.push(row);
	});
	return { rows, faults };
}

function sameProjectHealth(reply, realRoot, realCommon) {
	if (!reply || reply.ok !== true) return false;
	if (realCommon && typeof reply.commonDir === 'string' && reply.commonDir !== '') {
		return normPath(reply.commonDir) === normPath(realCommon);
	}
	return typeof reply.root === 'string' && normPath(reply.root) === normPath(realRoot);
}

// The recorded server of this project, keyed on commonDirOf so sibling worktrees reuse one server.
export async function running(root, common) {
	if (common === null || common === undefined) return null;
	const state = jsonAt(path.join(common, STATE_FILE));
	if (!state || !Number.isInteger(state.port) || !Number.isInteger(state.pid)) return null;
	const reply = await health(state.port);
	const realRoot = realOrResolved(root);
	const realCommon = realOrResolved(common);
	return reply && reply.pid === state.pid && sameProjectHealth(reply, realRoot, realCommon) ? state : null;
}

/**
 * The port a repo falls back to when the configured one is held: the same for the same folder on every run.
 *
 * Args:
 *     root: the project folder
 *
 * Returns:
 *     A port in 4718..4799.
 */
export function fallbackPort(root) {
	const hash = crypto.createHash('sha256').update(normPath(path.resolve(root))).digest();
	return DEFAULT_PORT + (hash.readUInt32BE(0) % (LAST_PORT - DEFAULT_PORT + 1));
}

/** True if any HTTP request header is Forwarded or X-Forwarded-* (case-insensitive). */
export function hasForwardedHeader(headers) {
	if (!headers || typeof headers !== 'object') return false;
	for (const key of Object.keys(headers)) {
		const lower = key.toLowerCase();
		if (lower === 'forwarded' || lower.startsWith('x-forwarded-')) return true;
	}
	return false;
}

function scrubBoardString(raw, localPatterns = [], maxLen = 256) {
	let s = String(raw ?? '');
	if (safeReadMod && typeof safeReadMod.scrubText === 'function') {
		s = safeReadMod.scrubText(s);
	}
	for (const re of SHADOW_SECRET_PATTERNS) {
		re.lastIndex = 0;
		s = s.replace(re, '[redacted]');
	}
	for (const pat of localPatterns) {
		if (typeof pat === 'string' && pat.length >= 3 && s.includes(pat)) {
			s = s.split(pat).join('[redacted]');
		}
	}
	s = s.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
	return Number.isFinite(maxLen) && maxLen >= 0 && s.length > maxLen ? s.slice(0, maxLen) : s;
}

/** Recursively scrubs secret tokens and host paths from values emitted over JSON/SSE (:4719 scrub). */
export function scrubBoardValue(value, opts = {}, depth = 0) {
	if (depth > 8) return null;
	const localPatterns = Array.isArray(opts.localPatterns) ? opts.localPatterns : [];
	const maxLen = Number.isFinite(opts.maxLen) ? opts.maxLen : 256;
	if (value === null || value === undefined) return value;
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'bigint') return String(value);
	if (typeof value === 'string') return scrubBoardString(value, localPatterns, maxLen);
	if (Array.isArray(value)) return value.map((item) => scrubBoardValue(item, opts, depth + 1));
	if (isObject(value)) {
		const out = Object.create(null);
		for (const k of Object.keys(value)) {
			if (PROHIBITED_PROTO_KEYS.has(k)) continue;
			const safeKey = scrubBoardString(k, localPatterns, 64);
			if (!safeKey || PROHIBITED_PROTO_KEYS.has(safeKey)) continue;
			out[safeKey] = scrubBoardValue(value[k], opts, depth + 1);
		}
		return out;
	}
	return null;
}

function loadLocalScrubPatternsSafe(memDir, repoRoot, absCommon) {
	const candidates = [];
	if (memDir && absCommon) candidates.push({ file: path.join(memDir, 'scrub.local.json'), stopAt: absCommon });
	if (repoRoot) {
		candidates.push({ file: path.join(repoRoot, '.claude', 'scrub.local.json'), stopAt: repoRoot });
		candidates.push({ file: path.join(repoRoot, 'scrub.local.json'), stopAt: repoRoot });
	}
	const seen = new Set();
	const patterns = new Set();
	for (const { file, stopAt } of candidates) {
		const k = process.platform === 'win32' ? file.toLowerCase() : file;
		if (seen.has(k)) continue;
		seen.add(k);
		if (!safeReadMod || typeof safeReadMod.readBoundedText !== 'function') {
			return { ok: false, fault: 'SAFE_READ_UNAVAILABLE', patterns: [] };
		}
		let text;
		try {
			text = safeReadMod.readBoundedText(file, { maxBytes: SCRUB_LOCAL_MAX_BYTES, stopAt });
		} catch (err) {
			if (err && err.code === 'MISSING_FILE') continue;
			return { ok: false, fault: 'SCRUB_CONFIG_FAULT', patterns: [] };
		}
		let parsed;
		try { parsed = JSON.parse(text); } catch { return { ok: false, fault: 'SCRUB_CONFIG_FAULT', patterns: [] }; }
		let list = null;
		if (Array.isArray(parsed)) {
			list = parsed;
		} else if (isObject(parsed)) {
			if (parsed.patterns !== undefined && !Array.isArray(parsed.patterns)) return { ok: false, fault: 'SCRUB_CONFIG_FAULT', patterns: [] };
			if (parsed.words !== undefined && !Array.isArray(parsed.words)) return { ok: false, fault: 'SCRUB_CONFIG_FAULT', patterns: [] };
			list = [...(parsed.patterns || []), ...(parsed.words || [])];
		} else {
			return { ok: false, fault: 'SCRUB_CONFIG_FAULT', patterns: [] };
		}
		for (const item of list) {
			if (typeof item === 'string' && item.length >= 3 && item.length <= 128) {
				patterns.add(item);
				if (patterns.size >= 64) break;
			}
		}
	}
	return { ok: true, fault: null, patterns: [...patterns] };
}

/**
 * Read-only reader for <common>/kit-idle.json via safe-read.mjs (O_NOFOLLOW, lstat/fstat dev/ino + nlink===1
 * + hasSymlinkAncestor). Returns parsed scrubbed object when valid, null when absent (ENOENT), and fail-closed
 * ok: false + fault code when symlink/hardlink/oversize/corrupt.
 */
export function readIdleSnapshot(common, opts = {}) {
	if (!common && !opts.filePath) {
		return { ok: true, present: false, idle: null, data: null, fault: null };
	}
	if (!safeReadMod || typeof safeReadMod.readBoundedText !== 'function') {
		return { ok: false, present: false, idle: null, data: null, fault: 'SAFE_READ_UNAVAILABLE' };
	}
	const absCommon = common ? path.resolve(String(common)) : null;
	const file = opts.filePath ? path.resolve(String(opts.filePath)) : path.join(absCommon, IDLE_SNAPSHOT_FILE);
	const stopAt = opts.stopAt !== undefined ? opts.stopAt : absCommon;
	const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0
		? Math.min(opts.maxBytes, IDLE_SNAPSHOT_MAX_BYTES)
		: IDLE_SNAPSHOT_MAX_BYTES;
	let text;
	try {
		text = safeReadMod.readBoundedText(file, { maxBytes, stopAt });
	} catch (err) {
		if (err && err.code === 'MISSING_FILE') {
			return { ok: true, present: false, idle: null, data: null, fault: null };
		}
		const code = (err && typeof err.code === 'string' && err.code) || 'READ_FAULT';
		return { ok: false, present: false, idle: null, data: null, fault: code };
	}
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, present: false, idle: null, data: null, fault: 'CORRUPT_IDLE_JSON' };
	}
	if (!isObject(parsed)) {
		return { ok: false, present: false, idle: null, data: null, fault: 'INVALID_IDLE_JSON' };
	}
	const clean = scrubBoardValue(parsed, { maxLen: 256 });
	return { ok: true, present: true, idle: clean, data: clean, fault: null };
}

/** Loads the 32-byte red-run signing key for memory verification (read-only; never invents a fallback key). */
export function loadSigningKey(repoRoot, commonDir = null, claudeHome = null) {
	if (!contractsMod || typeof contractsMod.readRedRunKey !== 'function') return null;
	try {
		const dirs = [];
		if (commonDir && path.basename(String(commonDir)) === '.git') dirs.push(path.dirname(path.resolve(String(commonDir))));
		if (repoRoot) dirs.push(path.resolve(String(repoRoot)));
		const uniqueDirs = [...new Set(dirs)];
		if (uniqueDirs.length === 0) return null;
		const keyOpts = typeof claudeHome === 'string' && claudeHome !== '' ? { claudeHome } : {};
		return contractsMod.readRedRunKey(uniqueDirs, keyOpts);
	} catch {
		return null;
	}
}

function emptyMemoryCounts() {
	return {
		byKind: Object.create(null),
		byAdapter: Object.create(null),
		byLayer: Object.create(null),
		byCardId: Object.create(null),
	};
}

function cloneNullMap(map) {
	const out = Object.create(null);
	if (!map) return out;
	for (const k of Object.keys(map)) {
		if (PROHIBITED_PROTO_KEYS.has(k)) continue;
		out[k] = map[k];
	}
	return out;
}

function bumpNullMap(map, key) {
	if (typeof key !== 'string' || key === '' || PROHIBITED_PROTO_KEYS.has(key)) return;
	map[key] = (map[key] || 0) + 1;
}

function statSafeMemFile(filePath, stopAt) {
	if (!safeReadMod || typeof safeReadMod.hasSymlinkAncestor !== 'function') {
		return { ok: false, missing: false, st: null, fault: 'SAFE_READ_UNAVAILABLE' };
	}
	if (safeReadMod.hasSymlinkAncestor(filePath, stopAt)) {
		return { ok: false, missing: false, st: null, fault: 'SYMLINK_REJECTED' };
	}
	let st;
	try {
		st = fs.lstatSync(filePath, { bigint: true });
	} catch (err) {
		if (err && err.code === 'ENOENT') return { ok: true, missing: true, st: null, fault: null };
		return { ok: false, missing: false, st: null, fault: 'READ_FAULT' };
	}
	if (st.isSymbolicLink()) return { ok: false, missing: false, st: null, fault: 'SYMLINK_REJECTED' };
	if (!st.isFile()) return { ok: false, missing: false, st: null, fault: 'NOT_REGULAR_FILE' };
	if (st.nlink !== 1n) return { ok: false, missing: false, st: null, fault: 'HARDLINK_REJECTED' };
	return { ok: true, missing: false, st, fault: null };
}

function readSafeMemRange(filePath, stopAt, expectedSt, startOffset, maxRemainingBytes, maxFileBytes) {
	let fd;
	try {
		fd = fs.openSync(filePath, OPEN_RDONLY_NOFOLLOW);
	} catch (err) {
		if (err && err.code === 'ENOENT') return { ok: true, missing: true, lines: [], newOffset: 0, bytesRead: 0, fault: null, heldTornTail: false };
		if (err && ['ELOOP', 'EMLINK', 'EINVAL'].includes(err.code)) {
			return { ok: false, missing: false, lines: [], newOffset: startOffset, bytesRead: 0, fault: 'SYMLINK_REJECTED', heldTornTail: false };
		}
		return { ok: false, missing: false, lines: [], newOffset: startOffset, bytesRead: 0, fault: 'READ_FAULT', heldTornTail: false };
	}
	try {
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile()) return { ok: false, missing: false, lines: [], newOffset: startOffset, bytesRead: 0, fault: 'NOT_REGULAR_FILE', heldTornTail: false };
		if (fst.nlink !== 1n) return { ok: false, missing: false, lines: [], newOffset: startOffset, bytesRead: 0, fault: 'HARDLINK_REJECTED', heldTornTail: false };
		if (fst.dev !== expectedSt.dev || fst.ino !== expectedSt.ino) {
			return { ok: false, missing: false, lines: [], newOffset: startOffset, bytesRead: 0, fault: 'FILE_CHANGED', heldTornTail: false };
		}
		if (safeReadMod.hasSymlinkAncestor(filePath, stopAt)) {
			return { ok: false, missing: false, lines: [], newOffset: startOffset, bytesRead: 0, fault: 'SYMLINK_REJECTED', heldTornTail: false };
		}
		const actualSize = Number(fst.size);
		if (maxFileBytes !== null && actualSize > maxFileBytes) {
			return { ok: false, missing: false, lines: [], newOffset: startOffset, bytesRead: 0, fault: 'LOG_OVERSIZE', heldTornTail: false };
		}
		const from = startOffset > actualSize ? 0 : Math.max(0, startOffset);
		const unread = actualSize - from;
		if (unread > maxRemainingBytes) {
			return { ok: false, missing: false, lines: [], newOffset: from, bytesRead: 0, fault: 'READ_CAP_EXCEEDED', heldTornTail: false };
		}
		if (unread === 0) {
			return { ok: true, missing: false, lines: [], newOffset: from, bytesRead: 0, fault: null, heldTornTail: false };
		}
		const buf = Buffer.allocUnsafe(unread);
		let got = 0;
		while (got < unread) {
			const n = fs.readSync(fd, buf, got, unread - got, from + got);
			if (n <= 0) break;
			got += n;
		}
		const slice = buf.subarray(0, got);
		const lastNl = slice.lastIndexOf(0x0a);
		if (lastNl === -1) {
			return { ok: true, missing: false, lines: [], newOffset: from, bytesRead: got, fault: null, heldTornTail: true };
		}
		const complete = slice.subarray(0, lastNl + 1);
		const lines = complete.toString('utf8').split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)).filter((l) => l.length > 0);
		return { ok: true, missing: false, lines, newOffset: from + lastNl + 1, bytesRead: got, fault: null, heldTornTail: (lastNl + 1) < got };
	} finally {
		try { fs.closeSync(fd); } catch { /* ignore close error */ }
	}
}

/**
 * Stateful read-only #208 memory feed reader with .1.jsonl rotation drain, <= 512 KiB per-poll read cap,
 * torn trailing line hold, NULL_KEY fail-closed, HMAC + contract re-verification, Object.create(null) maps,
 * RO loadShelf() join, :4719 scrubbing, kill-switch awareness, and memory:reset recovery.
 */
export function createMemoryFeedReader(opts = {}) {
	const repoRoot = opts.repoRoot ? path.resolve(String(opts.repoRoot)) : null;
	const commonDir = opts.commonDir ? path.resolve(String(opts.commonDir)) : (repoRoot ? commonDirOf(repoRoot) : null);
	const hasExplicitKey = Object.prototype.hasOwnProperty.call(opts, 'key');
	const explicitKey = hasExplicitKey ? opts.key : undefined;
	const claudeHome = typeof opts.claudeHome === 'string' && opts.claudeHome !== '' ? opts.claudeHome : null;
	const killPath = typeof opts.killPath === 'string' && opts.killPath !== '' ? opts.killPath : null;
	const maxReadBytes = Number.isInteger(opts.maxReadBytes) && opts.maxReadBytes > 0
		? Math.min(opts.maxReadBytes, MEM_FEED_READ_CAP_BYTES)
		: MEM_FEED_READ_CAP_BYTES;
	const maxFileBytes = Number.isInteger(opts.maxFileBytes) && opts.maxFileBytes > 0
		? Math.min(opts.maxFileBytes, MEM_FEED_READ_CAP_BYTES)
		: null;
	const recentCap = Number.isInteger(opts.recentCap) && opts.recentCap > 0 ? Math.min(opts.recentCap, 1000) : MEM_FEED_RECENT_CAP;
	const shelfCap = Number.isInteger(opts.shelfCap) && opts.shelfCap > 0 ? Math.min(opts.shelfCap, 1000) : 250;
	const includeArchive = opts.includeArchive !== false;
	const defaultBaselineMetricsPath = typeof opts.baselineMetricsPath === 'string' && opts.baselineMetricsPath.trim() !== ''
		? opts.baselineMetricsPath.trim()
		: null;

	const state = {
		lastDev: null,
		lastIno: null,
		offset: 0,
		drainedArchIno: null,
		drainedArchOffset: 0,
		streamFault: null,
		verifiedRows: [],
		rawVerifiedUseEvents: [],
		totalVerified: 0,
		totalRejected: 0,
		counts: emptyMemoryCounts(),
		lastResetAt: null,
		heldTornTail: false,
		ringBytes: 0,
		dream: { merged: 0, pruned: 0, freedBytes: 0 },
		dreamingActive: false,
		lastDreamAt: null,
	};

	const ALLOWED_BRIDGE_KINDS = new Set([
		'mem:check', 'mem:pull', 'mem:use', 'mem:miss', 'mem:abstain', 'mem:dream_start', 'mem:dream_done', 'mem:hit', 'mem:update', 'mem:promote',
	]);

	function resolveBaselineMetricsPath(pollOpts) {
		const raw = (pollOpts && typeof pollOpts.baselineMetricsPath === 'string' && pollOpts.baselineMetricsPath.trim())
			|| defaultBaselineMetricsPath
			|| (repoRoot && typeof boardConfig(repoRoot).baselineMetricsPath === 'string' && boardConfig(repoRoot).baselineMetricsPath.trim())
			|| (typeof process.env.KIT_BASELINE_METRICS_PATH === 'string' && process.env.KIT_BASELINE_METRICS_PATH.trim())
			|| null;
		return raw || null;
	}

	function tryReadBaselineMetricsFallback(metricsPath, killState) {
		if (!metricsPath || !safeReadMod || typeof safeReadMod.readBoundedText !== 'function') return null;
		let text;
		try {
			text = safeReadMod.readBoundedText(metricsPath, { maxBytes: maxReadBytes });
		} catch {
			return null;
		}
		const counts = emptyMemoryCounts();
		const rows = [];
		let dreamMerged = 0;
		let dreamPruned = 0;
		let dreamFreedBytes = 0;
		let dreamingActive = false;
		let lastDreamAt = null;
		const lines = text.split(/\r?\n/);
		for (const line of lines) {
			if (!line.trim()) continue;
			let parsed;
			try { parsed = JSON.parse(line); } catch { continue; }
			if (!isObject(parsed)) continue;
			const rawKind = typeof parsed.kind === 'string' ? parsed.kind : (typeof parsed.event === 'string' ? parsed.event : '');
			if (!ALLOWED_BRIDGE_KINDS.has(rawKind)) continue;
			const cleanRow = {
				at: scrubBoardString(parsed.at || parsed.ts || new Date().toISOString(), [], 40),
				kind: rawKind,
				sk: typeof parsed.sk === 'string' ? parsed.sk : null,
				sessionId: typeof parsed.sessionId === 'string' ? scrubBoardString(parsed.sessionId, [], 64) : null,
				adapter: typeof parsed.adapter === 'string' && ALLOWED_MEMORY_ADAPTERS.includes(parsed.adapter) ? parsed.adapter : 'generic',
				mode: typeof parsed.mode === 'string' ? scrubBoardString(parsed.mode, [], 24) : 'bridge',
				kid: null,
				verified: false,
				cardId: typeof parsed.cardId === 'string' ? scrubBoardString(parsed.cardId, [], 64) : null,
				layer: typeof parsed.layer === 'string' && !PROHIBITED_PROTO_KEYS.has(parsed.layer) ? scrubBoardString(parsed.layer, [], 32) : null,
				score: Number.isFinite(parsed.score) ? parsed.score : null,
				bytes: Number.isFinite(parsed.bytes) ? parsed.bytes : null,
				stage: typeof parsed.stage === 'string' ? scrubBoardString(parsed.stage, [], 32) : null,
				reason: typeof parsed.reason === 'string' ? scrubBoardString(parsed.reason, [], 64) : null,
				turnId: typeof parsed.turnId === 'string' ? scrubBoardString(parsed.turnId, [], 64) : null,
				role: typeof parsed.role === 'string' ? scrubBoardString(parsed.role, [], 32) : null,
				onShelf: false,
				cardKind: null,
				cardClass: null,
				cardCue: typeof parsed.cardCue === 'string' ? scrubBoardString(parsed.cardCue, [], 160) : (typeof parsed.title === 'string' ? scrubBoardString(parsed.title, [], 160) : null),
			};
			bumpNullMap(counts.byKind, cleanRow.kind);
			if (cleanRow.adapter) bumpNullMap(counts.byAdapter, cleanRow.adapter);
			if (cleanRow.layer) bumpNullMap(counts.byLayer, cleanRow.layer);
			if (cleanRow.cardId) bumpNullMap(counts.byCardId, cleanRow.cardId);
			if (cleanRow.kind === 'mem:dream_start') dreamingActive = true;
			else if (cleanRow.kind === 'mem:dream_done') {
				dreamingActive = false;
				lastDreamAt = cleanRow.at;
				if (Number.isFinite(parsed.merged)) dreamMerged += Math.floor(parsed.merged);
				if (Number.isFinite(parsed.pruned)) dreamPruned += Math.floor(parsed.pruned);
				if (Number.isFinite(parsed.freedBytes)) dreamFreedBytes += Math.floor(parsed.freedBytes);
			}
			rows.push(cleanRow);
		}
		const bounded = rows.slice(-recentCap);
		const ringBytes = Buffer.byteLength(text, 'utf8');
		const shelfSummary = {
			totalCards: 0,
			byLayer: Object.create(null),
			tombstonedCount: 0,
			supersededCount: 0,
			rejectedCount: 0,
			quarantined: false,
			cards: [],
			l0: 0,
			l1: 0,
			l1Cap: 32,
			l1BytesCap: 64 * 1024,
			l2Bytes: 0,
			l2CapBytes: 256 * 1024,
			l2Notes: 0,
			l3Sessions: 0,
			l3SessionsCap: 20,
			l3Notes: 0,
		};
		return {
			ok: true,
			enabled: true,
			bridgeSource: 'baseline-metrics',
			schemaVersion: BOARD_SCHEMA_VERSION,
			killed: false,
			killState: killState.mode && killState.mode !== 'off' ? killState.mode : 'armed',
			killMode: killState.mode,
			killEpoch: killState.epoch,
			hmacOk: false,
			drops: 0,
			ringBytes,
			ringCapBytes: maxReadBytes,
			dream: { merged: dreamMerged, pruned: dreamPruned, freedBytes: dreamFreedBytes },
			dreamingActive,
			lastDreamAt,
			streamFault: null,
			rotatedDrained: false,
			rows: bounded,
			newRows: [],
			totalVerified: 0,
			totalRejected: 0,
			counts: {
				byKind: cloneNullMap(counts.byKind),
				byAdapter: cloneNullMap(counts.byAdapter),
				byLayer: cloneNullMap(counts.byLayer),
				byCardId: cloneNullMap(counts.byCardId),
			},
			shelf: shelfSummary,
			contributions: null,
			cursor: snapshotCursor(),
			lastResetAt: state.lastResetAt,
		};
	}

	const snapshotCursor = () => ({
		dev: state.lastDev !== null ? String(state.lastDev) : null,
		ino: state.lastIno !== null ? String(state.lastIno) : null,
		offset: state.offset,
		drainedArchIno: state.drainedArchIno !== null ? String(state.drainedArchIno) : null,
		heldTornTail: state.heldTornTail,
	});

	const cloneCounts = () => ({
		byKind: cloneNullMap(state.counts.byKind),
		byAdapter: cloneNullMap(state.counts.byAdapter),
		byLayer: cloneNullMap(state.counts.byLayer),
		byCardId: cloneNullMap(state.counts.byCardId),
	});

	const failResult = (fault, extra = {}) => ({
		ok: false,
		enabled: true,
		schemaVersion: BOARD_SCHEMA_VERSION,
		killed: Boolean(extra.killed),
		killState: extra.killed ? 'killed' : (extra.killMode && extra.killMode !== 'off' ? extra.killMode : 'armed'),
		killMode: extra.killMode || 'off',
		killEpoch: extra.killEpoch ?? 0,
		hmacOk: state.totalRejected === 0,
		drops: state.totalRejected,
		ringBytes: state.ringBytes,
		ringCapBytes: maxReadBytes,
		dream: { ...state.dream },
		dreamingActive: state.dreamingActive,
		lastDreamAt: state.lastDreamAt,
		streamFault: fault,
		coldStartUnkeyed: Boolean(extra.coldStartUnkeyed),
		rows: [],
		newRows: [],
		totalVerified: state.totalVerified,
		totalRejected: state.totalRejected,
		counts: cloneCounts(),
		shelf: null,
		contributions: null,
		cursor: snapshotCursor(),
		lastResetAt: state.lastResetAt,
	});

	function reset(resetOpts = {}) {
		const clearedFault = state.streamFault;
		state.lastDev = null;
		state.lastIno = null;
		state.offset = 0;
		state.drainedArchIno = null;
		state.drainedArchOffset = 0;
		state.streamFault = null;
		state.verifiedRows = [];
		state.rawVerifiedUseEvents = [];
		state.totalVerified = 0;
		state.totalRejected = 0;
		state.counts = emptyMemoryCounts();
		state.heldTornTail = false;
		state.ringBytes = 0;
		state.dream = { merged: 0, pruned: 0, freedBytes: 0 };
		state.dreamingActive = false;
		state.lastDreamAt = null;
		state.lastResetAt = new Date().toISOString();
		if (resetOpts && resetOpts.seekToEnd === true && commonDir && safeReadMod) {
			const absCommon = path.resolve(commonDir);
			const memDir = path.join(absCommon, 'kit-memory');
			if (!safeReadMod.hasSymlinkAncestor(memDir, absCommon)) {
				const activeStat = statSafeMemFile(path.join(memDir, MEM_EVENTS_FILE), absCommon);
				const archStat = statSafeMemFile(path.join(memDir, MEM_EVENTS_ROT_FILE), absCommon);
				if (archStat.ok && !archStat.missing) {
					state.drainedArchIno = archStat.st.ino;
					state.drainedArchOffset = Number(archStat.st.size);
				}
				if (activeStat.ok && !activeStat.missing) {
					state.lastDev = activeStat.st.dev;
					state.lastIno = activeStat.st.ino;
					state.offset = Number(activeStat.st.size);
				}
			}
		}
		return {
			ok: true,
			event: 'memory:reset',
			schemaVersion: BOARD_SCHEMA_VERSION,
			clearedFault,
			at: state.lastResetAt,
			cursor: snapshotCursor(),
		};
	}

	function poll(pollOpts = {}) {
		const checkConfig = pollOpts.checkConfig !== false;
		if (checkConfig && repoRoot && boardConfig(repoRoot).memoryTab === 'off') {
			return {
				ok: true,
				enabled: false,
				schemaVersion: BOARD_SCHEMA_VERSION,
				killed: false,
				killMode: 'off',
				killEpoch: 0,
				streamFault: null,
				rows: [],
				newRows: [],
				totalVerified: 0,
				totalRejected: 0,
				counts: emptyMemoryCounts(),
				shelf: null,
				contributions: null,
				cursor: snapshotCursor(),
				lastResetAt: state.lastResetAt,
			};
		}

		// 1. Check Carbon kill-switch state fail-closed.
		let killState = { killed: false, mode: 'off', epoch: 0 };
		if (memoryKillMod && typeof memoryKillMod.readKillState === 'function') {
			try {
				const kOpts = {};
				const effKillPath = pollOpts.killPath || killPath;
				if (effKillPath) kOpts.killPath = effKillPath;
				else if (repoRoot) kOpts.repoRoot = repoRoot;
				if (claudeHome) kOpts.claudeHome = claudeHome;
				const ks = memoryKillMod.readKillState(kOpts);
				if (ks && typeof ks === 'object') {
					killState = { killed: Boolean(ks.killed), mode: ks.mode || 'off', epoch: ks.epoch || 0 };
				}
			} catch (err) {
				const code = (err && typeof err.code === 'string' && err.code) || 'KILL_FAULT';
				return failResult(code, { killed: true, killMode: 'fault' });
			}
		}
		if (killState.killed) {
			return {
				ok: true,
				enabled: true,
				schemaVersion: BOARD_SCHEMA_VERSION,
				killed: true,
				killMode: killState.mode,
				killEpoch: killState.epoch,
				streamFault: null,
				rows: [],
				newRows: [],
				totalVerified: 0,
				totalRejected: 0,
				counts: emptyMemoryCounts(),
				shelf: null,
				contributions: null,
				cursor: snapshotCursor(),
				lastResetAt: state.lastResetAt,
			};
		}

		// 2. Load signing key (NULL_KEY fail-closed, 0 rows, never invent a fallback).
		//    If mem-events.jsonl is absent AND baselineMetricsPath is explicitly configured, allow RO Method-Kit bridge.
		const hasPollKey = Object.prototype.hasOwnProperty.call(pollOpts, 'key');
		const resolvedKey = hasPollKey
			? pollOpts.key
			: (hasExplicitKey ? explicitKey : loadSigningKey(repoRoot, commonDir, claudeHome));
		const baselineMetricsPath = resolveBaselineMetricsPath(pollOpts);
		if (!resolvedKey) {
			const absC = commonDir ? path.resolve(commonDir) : null;
			const activePath = absC ? path.join(absC, 'kit-memory', MEM_EVENTS_FILE) : null;
			const rotPath = absC ? path.join(absC, 'kit-memory', MEM_EVENTS_ROT_FILE) : null;
			const isAbsentOrEmpty = (p) => {
				if (!p) return true;
				try {
					const st = fs.lstatSync(p);
					return st.isFile() && st.size === 0;
				} catch {
					return true;
				}
			};
			const activeAbsent = isAbsentOrEmpty(activePath);
			const rotAbsent = isAbsentOrEmpty(rotPath);
			if (baselineMetricsPath && activeAbsent) {
				const bridged = tryReadBaselineMetricsFallback(baselineMetricsPath, killState);
				if (bridged) return bridged;
			}
			return failResult('NULL_KEY', {
				killMode: killState.mode,
				killEpoch: killState.epoch,
				coldStartUnkeyed: Boolean(activeAbsent && rotAbsent),
			});
		}

		// 3. Respect sticky READ_CAP_EXCEEDED / LOG_OVERSIZE fault until memory:reset clears it
		//    (auto-recovers if external CLI memory:reset truncated both log files to 0 bytes).
		if (state.streamFault === 'READ_CAP_EXCEEDED' || state.streamFault === 'LOG_OVERSIZE') {
			let externallyCleared = false;
			if (commonDir && safeReadMod) {
				const absC = path.resolve(commonDir);
				const mDir = path.join(absC, 'kit-memory');
				if (!safeReadMod.hasSymlinkAncestor(mDir, absC)) {
					const aSt = statSafeMemFile(path.join(mDir, MEM_EVENTS_FILE), absC);
					const rSt = statSafeMemFile(path.join(mDir, MEM_EVENTS_ROT_FILE), absC);
					const aEmpty = aSt.ok && (aSt.missing || Number(aSt.st.size) === 0);
					const rEmpty = rSt.ok && (rSt.missing || Number(rSt.st.size) === 0);
					if (aEmpty && rEmpty) {
						reset();
						externallyCleared = true;
					}
				}
			}
			if (!externallyCleared) {
				return failResult(state.streamFault, { killMode: killState.mode, killEpoch: killState.epoch });
			}
		}

		if (!contractsMod || !memoryCoreMod || !safeReadMod) {
			return failResult('MEMORY_MODULES_UNAVAILABLE', { killMode: killState.mode, killEpoch: killState.epoch });
		}

		const absCommon = commonDir ? path.resolve(commonDir) : null;
		const memDir = absCommon ? path.join(absCommon, 'kit-memory') : null;
		if (memDir && safeReadMod.hasSymlinkAncestor(memDir, absCommon)) {
			return failResult('SYMLINK_REJECTED', { killMode: killState.mode, killEpoch: killState.epoch });
		}

		// 4. Optional local scrub patterns (fail-closed on symlink/hardlink/corrupt).
		const scrubCfg = loadLocalScrubPatternsSafe(memDir, repoRoot, absCommon);
		if (!scrubCfg.ok) {
			return failResult(scrubCfg.fault, { killMode: killState.mode, killEpoch: killState.epoch });
		}
		const localPatterns = scrubCfg.patterns;

		// 5. Load shelf RO and build Object.create(null) lookup tables.
		let shelf;
		try {
			shelf = memoryCoreMod.loadShelf({
				repoRoot: repoRoot || process.cwd(),
				commonDir: absCommon || undefined,
				key: resolvedKey,
				l1Path: opts.l1Path,
				l2Path: opts.l2Path,
				l3Path: opts.l3Path,
			});
		} catch (err) {
			const code = (err && typeof err.code === 'string' && err.code) || 'SHELF_FAULT';
			return failResult(code, { killMode: killState.mode, killEpoch: killState.epoch });
		}

		const cardsById = Object.create(null);
		const shelfByLayer = Object.create(null);
		const shelfCards = [];
		let l2Bytes = 0;
		const l3SessionSet = new Set();
		for (const c of Array.isArray(shelf.cards) ? shelf.cards : []) {
			if (!isObject(c) || typeof c.id !== 'string' || c.id === '' || PROHIBITED_PROTO_KEYS.has(c.id)) continue;
			cardsById[c.id] = c;
			const layer = typeof c._layer === 'string' ? c._layer : 'unknown';
			bumpNullMap(shelfByLayer, layer);
			if (layer === 'L2') {
				try { l2Bytes += Buffer.byteLength(JSON.stringify(c), 'utf8'); } catch { /* ignore */ }
			} else if (layer === 'L3') {
				if (typeof c.sessionId === 'string' && c.sessionId) l3SessionSet.add(c.sessionId);
			}
			if (shelfCards.length < shelfCap) {
				shelfCards.push({
					id: scrubBoardString(c.id, localPatterns, 64),
					layer,
					kind: typeof c.kind === 'string' ? c.kind : null,
					class: scrubBoardString(c.class || '', localPatterns, 64),
					cue: scrubBoardString(c.cue || c.do || '', localPatterns, 160),
				});
			}
		}
		const l0Count = Number(shelfByLayer.L0 || 0);
		const l1Count = Number(shelfByLayer.L1 || 0);
		const l2Count = Number(shelfByLayer.L2 || 0);
		const l3Count = Number(shelfByLayer.L3 || 0);
		let l0Bytes = null;
		if (repoRoot) {
			try {
				const agentsMd = path.join(path.resolve(repoRoot), 'AGENTS.md');
				const st = fs.lstatSync(agentsMd);
				if (st.isFile() && !st.isSymbolicLink() && Number.isFinite(st.size) && st.size > 0) {
					l0Bytes = st.size;
				}
			} catch { /* optional AGENTS.md */ }
		}
		const shelfSummary = {
			totalCards: Array.isArray(shelf.cards) ? shelf.cards.length : 0,
			byLayer: shelfByLayer,
			tombstonedCount: Array.isArray(shelf.tombstonedIds) ? shelf.tombstonedIds.length : 0,
			supersededCount: Array.isArray(shelf.supersededIds) ? shelf.supersededIds.length : 0,
			rejectedCount: Array.isArray(shelf.rejected) ? shelf.rejected.length : 0,
			quarantined: Boolean(shelf.quarantined),
			cards: shelfCards,
			l0: l0Count,
			l0Bytes,
			l0CapBytes: 24 * 1024,
			l1: l1Count,
			l1Cap: 32,
			l1BytesCap: 64 * 1024,
			l2Bytes,
			l2CapBytes: 256 * 1024,
			l2Notes: l2Count,
			l3Sessions: l3SessionSet.size > 0 ? l3SessionSet.size : (l3Count > 0 ? 1 : 0),
			l3SessionsCap: 20,
			l3Notes: l3Count,
		};

		// 6. Read mem-events.jsonl and .1.jsonl archive RO with rotation drain & read cap.
		const rawLines = [];
		let rotatedDrained = false;
		if (memDir) {
			const activePath = path.join(memDir, MEM_EVENTS_FILE);
			const archPath = path.join(memDir, MEM_EVENTS_ROT_FILE);
			const activeStat = statSafeMemFile(activePath, absCommon);
			if (!activeStat.ok) {
				return failResult(activeStat.fault, { killMode: killState.mode, killEpoch: killState.epoch });
			}
			const archStat = statSafeMemFile(archPath, absCommon);
			if (!archStat.ok) {
				return failResult(archStat.fault, { killMode: killState.mode, killEpoch: killState.epoch });
			}
			state.ringBytes = (activeStat.missing ? 0 : Number(activeStat.st.size))
				+ (archStat.missing ? 0 : Number(archStat.st.size));
			if (activeStat.missing && archStat.missing && baselineMetricsPath) {
				const bridged = tryReadBaselineMetricsFallback(baselineMetricsPath, killState);
				if (bridged) {
					return { ...bridged, shelf: shelfSummary };
				}
			}

			// Enforce optional per-file oversize check before reading.
			if (maxFileBytes !== null) {
				if ((!activeStat.missing && Number(activeStat.st.size) > maxFileBytes)
					|| (!archStat.missing && Number(archStat.st.size) > maxFileBytes)) {
					state.streamFault = 'LOG_OVERSIZE';
					return failResult('LOG_OVERSIZE', { killMode: killState.mode, killEpoch: killState.epoch });
				}
			}

			let drainArchFrom = null;
			let readActiveFrom = null;
			const sameActive = !activeStat.missing && state.lastIno !== null
				&& activeStat.st.ino === state.lastIno && activeStat.st.dev === state.lastDev;
			const archMatchesLast = !archStat.missing && state.lastIno !== null
				&& archStat.st.ino === state.lastIno && archStat.st.dev === state.lastDev;

			if (state.lastIno === null) {
				// Cold start or post-reset: drain archive first (when present & enabled), then active from 0.
				if (includeArchive && !archStat.missing) {
					if (state.drainedArchIno !== archStat.st.ino) drainArchFrom = 0;
					else if (Number(archStat.st.size) > state.drainedArchOffset) drainArchFrom = state.drainedArchOffset;
				}
				if (!activeStat.missing) readActiveFrom = 0;
			} else if (sameActive) {
				const activeSize = Number(activeStat.st.size);
				readActiveFrom = activeSize < state.offset ? 0 : state.offset;
			} else if (activeStat.missing) {
				// Active rotated away and new active not yet created: drain archive tail from cursor.offset.
				if (archMatchesLast && Number(archStat.st.size) > state.offset) {
					drainArchFrom = state.offset;
				}
			} else {
				// Active inode changed: rotation happened! Drain .1.jsonl tail BEFORE reading active from 0.
				if (archMatchesLast) {
					drainArchFrom = state.offset;
				}
				readActiveFrom = 0;
			}

			const archUnread = drainArchFrom !== null ? Math.max(0, Number(archStat.st.size) - drainArchFrom) : 0;
			const activeUnread = readActiveFrom !== null ? Math.max(0, Number(activeStat.st.size) - readActiveFrom) : 0;
			if (archUnread + activeUnread > maxReadBytes) {
				state.streamFault = 'READ_CAP_EXCEEDED';
				return failResult('READ_CAP_EXCEEDED', { killMode: killState.mode, killEpoch: killState.epoch });
			}

			let remainingBudget = maxReadBytes;
			let heldTorn = false;

			if (drainArchFrom !== null) {
				const archRead = readSafeMemRange(archPath, absCommon, archStat.st, drainArchFrom, remainingBudget, maxFileBytes);
				if (!archRead.ok) {
					if (archRead.fault === 'READ_CAP_EXCEEDED' || archRead.fault === 'LOG_OVERSIZE') {
						state.streamFault = archRead.fault;
					}
					return failResult(archRead.fault, { killMode: killState.mode, killEpoch: killState.epoch });
				}
				remainingBudget -= archRead.bytesRead;
				for (const line of archRead.lines) rawLines.push(line);
				rotatedDrained = true;
				state.drainedArchIno = archStat.st.ino;
				state.drainedArchOffset = archRead.newOffset;
				if (activeStat.missing) {
					state.offset = archRead.newOffset;
					heldTorn = heldTorn || archRead.heldTornTail;
				}
			}

			if (readActiveFrom !== null) {
				const activeRead = readSafeMemRange(activePath, absCommon, activeStat.st, readActiveFrom, remainingBudget, maxFileBytes);
				if (!activeRead.ok) {
					if (activeRead.fault === 'READ_CAP_EXCEEDED' || activeRead.fault === 'LOG_OVERSIZE') {
						state.streamFault = activeRead.fault;
					}
					return failResult(activeRead.fault, { killMode: killState.mode, killEpoch: killState.epoch });
				}
				for (const line of activeRead.lines) rawLines.push(line);
				state.lastDev = activeStat.st.dev;
				state.lastIno = activeStat.st.ino;
				state.offset = activeRead.newOffset;
				heldTorn = activeRead.heldTornTail;
			}
			state.heldTornTail = heldTorn;
		}

		// 7. Re-verify every row (validateMemoryOutcomeRow + verifyMemoryOutcomeRow + adapter/cardId/kid pins),
		//    join with RO shelf, scrub strings, and aggregate into Object.create(null) maps.
		const newRows = [];
		for (const line of rawLines) {
			let parsed;
			try { parsed = JSON.parse(line); } catch { state.totalRejected += 1; continue; }
			if (!isObject(parsed)) { state.totalRejected += 1; continue; }
			if (!contractsMod.validateMemoryOutcomeRow(parsed).ok) { state.totalRejected += 1; continue; }
			if (!contractsMod.verifyMemoryOutcomeRow(parsed, resolvedKey).ok) { state.totalRejected += 1; continue; }
			if (parsed.adapter !== undefined && (PROHIBITED_PROTO_KEYS.has(parsed.adapter) || !ALLOWED_MEMORY_ADAPTERS.includes(parsed.adapter))) {
				state.totalRejected += 1;
				continue;
			}
			if (parsed.kid !== undefined && !KID_RE.test(parsed.kid)) {
				state.totalRejected += 1;
				continue;
			}
			if (parsed.cardId !== undefined && (PROHIBITED_PROTO_KEYS.has(parsed.cardId) || parsed.cardId.length > 64)) {
				state.totalRejected += 1;
				continue;
			}

			const card = parsed.cardId && Object.hasOwn(cardsById, parsed.cardId) ? cardsById[parsed.cardId] : null;
			const resolvedLayer = card && typeof card._layer === 'string'
				? card._layer
				: (typeof parsed.layer === 'string' && !PROHIBITED_PROTO_KEYS.has(parsed.layer) ? scrubBoardString(parsed.layer, localPatterns, 32) : null);

			const cleanRow = {
				at: scrubBoardString(parsed.at, localPatterns, 40),
				kind: parsed.kind,
				sk: typeof parsed.sk === 'string' ? parsed.sk : null,
				sessionId: typeof parsed.sessionId === 'string' ? scrubBoardString(parsed.sessionId, localPatterns, 64) : null,
				adapter: typeof parsed.adapter === 'string' ? parsed.adapter : null,
				mode: typeof parsed.mode === 'string' ? parsed.mode : null,
				kid: typeof parsed.kid === 'string' ? parsed.kid : null,
				verified: true,
				cardId: typeof parsed.cardId === 'string' ? scrubBoardString(parsed.cardId, localPatterns, 64) : null,
				layer: resolvedLayer,
				score: Number.isFinite(parsed.score) ? parsed.score : null,
				bytes: Number.isFinite(parsed.bytes) ? parsed.bytes : null,
				stage: typeof parsed.stage === 'string' ? scrubBoardString(parsed.stage, localPatterns, 32) : null,
				reason: typeof parsed.reason === 'string' ? scrubBoardString(parsed.reason, localPatterns, 64) : null,
				turnId: typeof parsed.turnId === 'string' ? scrubBoardString(parsed.turnId, localPatterns, 64) : null,
				role: typeof parsed.role === 'string' ? scrubBoardString(parsed.role, localPatterns, 32) : null,
				onShelf: Boolean(card),
				cardKind: card && typeof card.kind === 'string' ? card.kind : null,
				cardClass: card ? scrubBoardString(card.class || '', localPatterns, 64) : null,
				cardCue: card ? scrubBoardString(card.cue || card.do || '', localPatterns, 160) : null,
			};

			bumpNullMap(state.counts.byKind, cleanRow.kind);
			if (cleanRow.adapter) bumpNullMap(state.counts.byAdapter, cleanRow.adapter);
			if (cleanRow.layer) bumpNullMap(state.counts.byLayer, cleanRow.layer);
			if (cleanRow.cardId) bumpNullMap(state.counts.byCardId, cleanRow.cardId);
			if (cleanRow.kind === 'mem:dream_start') {
				state.dreamingActive = true;
			} else if (cleanRow.kind === 'mem:dream_done') {
				state.dreamingActive = false;
				state.lastDreamAt = cleanRow.at;
				if (Number.isFinite(parsed.merged)) state.dream.merged += Math.floor(parsed.merged);
				if (Number.isFinite(parsed.pruned)) state.dream.pruned += Math.floor(parsed.pruned);
				if (Number.isFinite(parsed.freedBytes)) state.dream.freedBytes += Math.floor(parsed.freedBytes);
			}

			state.totalVerified += 1;
			state.verifiedRows.push(cleanRow);
			if (state.verifiedRows.length > recentCap) state.verifiedRows.shift();
			if (parsed.kind === 'mem:use') {
				state.rawVerifiedUseEvents.push(parsed);
				if (state.rawVerifiedUseEvents.length > recentCap) state.rawVerifiedUseEvents.shift();
			}
			newRows.push(cleanRow);
		}

		let contributions = null;
		if (memoryContribMod && typeof memoryContribMod.summarizeContributions === 'function') {
			try {
				const contribRes = memoryContribMod.summarizeContributions({
					cards: Array.isArray(shelf.cards) ? shelf.cards : [],
					events: state.rawVerifiedUseEvents,
					tombstonedIds: Array.isArray(shelf.tombstonedIds) ? shelf.tombstonedIds : [],
					key: resolvedKey,
					requireSigned: true,
				});
				if (contribRes && contribRes.ok) {
					contributions = {
						ok: true,
						byRole: contribRes.byRole,
						byCard: contribRes.byCard,
						totals: contribRes.totals,
						rollbackLatchPath: null,
					};
				}
			} catch {
				contributions = null;
			}
		}

		// Enrich contributions.byRole with pulled/used/access from verified memory stream (0-CRIT, no memory-contrib.mjs edit).
		const roleStats = Object.create(null);
		for (const vr of state.verifiedRows) {
			const rName = (vr && typeof vr.role === 'string' && vr.role.trim())
				? vr.role.trim()
				: ((vr && typeof vr.adapter === 'string' && vr.adapter.trim()) ? vr.adapter.trim() : null);
			if (!rName || PROHIBITED_PROTO_KEYS.has(rName)) continue;
			if (!roleStats[rName]) roleStats[rName] = { role: rName, access: 'Read-only', pulled: 0, used: 0 };
			if (vr.kind === 'mem:hit' || vr.kind === 'mem:pull') roleStats[rName].pulled += 1;
			else if (vr.kind === 'mem:use') roleStats[rName].used += 1;
		}
		const roleStatKeys = Object.keys(roleStats);
		if (contributions && contributions.byRole && typeof contributions.byRole === 'object' && !Array.isArray(contributions.byRole)) {
			const enriched = { ...contributions.byRole };
			for (const rk of roleStatKeys) {
				const prev = (enriched[rk] && typeof enriched[rk] === 'object') ? enriched[rk] : {};
				enriched[rk] = {
					...prev,
					role: prev.role || rk,
					access: prev.access || 'Read-only',
					pulled: Number.isFinite(prev.pulled) ? prev.pulled : roleStats[rk].pulled,
					used: Number.isFinite(prev.used) ? prev.used : roleStats[rk].used,
				};
			}
			contributions = { ...contributions, byRole: enriched };
		} else if (!contributions && roleStatKeys.length > 0) {
			contributions = {
				ok: true,
				byRole: roleStats,
				byCard: {},
				totals: { contributed: 0, reused: 0 },
				rollbackLatchPath: null,
			};
		}

		return {
			ok: true,
			enabled: true,
			schemaVersion: BOARD_SCHEMA_VERSION,
			killed: false,
			killState: killState.mode && killState.mode !== 'off' ? killState.mode : 'armed',
			killMode: killState.mode,
			killEpoch: killState.epoch,
			hmacOk: state.totalRejected === 0,
			drops: state.totalRejected,
			ringBytes: state.ringBytes,
			ringCapBytes: maxReadBytes,
			dream: { ...state.dream },
			dreamingActive: state.dreamingActive,
			lastDreamAt: state.lastDreamAt,
			streamFault: null,
			rotatedDrained,
			rows: [...state.verifiedRows],
			newRows,
			totalVerified: state.totalVerified,
			totalRejected: state.totalRejected,
			counts: cloneCounts(),
			shelf: shelfSummary,
			contributions,
			cursor: snapshotCursor(),
			lastResetAt: state.lastResetAt,
		};
	}

	return {
		poll,
		reset,
		getState: () => ({
			streamFault: state.streamFault,
			totalVerified: state.totalVerified,
			totalRejected: state.totalRejected,
			cursor: snapshotCursor(),
			lastResetAt: state.lastResetAt,
		}),
	};
}

/** One-shot RO memory feed reader (creates a temporary reader unless opts.reader is provided). */
export function readMemoryFeed(opts = {}) {
	const reader = opts && opts.reader && typeof opts.reader.poll === 'function'
		? opts.reader
		: createMemoryFeedReader(opts);
	return reader.poll(opts);
}

const OPEN_WRONLY_NOFOLLOW = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);

function truncateMemLogsSafe(commonDir) {
	if (!commonDir || !safeReadMod) return { truncated: [], fault: null };
	const absCommon = path.resolve(commonDir);
	const memDir = path.join(absCommon, 'kit-memory');
	if (safeReadMod.hasSymlinkAncestor(memDir, absCommon)) return { truncated: [], fault: 'SYMLINK_REJECTED' };
	const truncated = [];
	for (const name of [MEM_EVENTS_FILE, MEM_EVENTS_ROT_FILE]) {
		const filePath = path.join(memDir, name);
		const stRes = statSafeMemFile(filePath, absCommon);
		if (!stRes.ok) return { truncated, fault: stRes.fault };
		if (stRes.missing) continue;
		let fd = null;
		try {
			fd = fs.openSync(filePath, OPEN_WRONLY_NOFOLLOW);
			const fst = fs.fstatSync(fd, { bigint: true });
			if (!fst.isFile()) return { truncated, fault: 'NOT_REGULAR_FILE' };
			if (fst.nlink !== 1n) return { truncated, fault: 'UNSAFE_FILE' };
			if (fst.dev !== stRes.st.dev || fst.ino !== stRes.st.ino) return { truncated, fault: 'SWAP_DETECTED' };
			if (safeReadMod.hasSymlinkAncestor(filePath, absCommon)) return { truncated, fault: 'SYMLINK_REJECTED' };
			fs.ftruncateSync(fd, 0);
			truncated.push(name);
		} catch (err) {
			if (err && err.code === 'ELOOP') return { truncated, fault: 'SYMLINK_REJECTED' };
			if (err && err.code !== 'ENOENT') return { truncated, fault: err.code || 'TRUNCATE_FAULT' };
		} finally {
			if (fd !== null) {
				try { fs.closeSync(fd); } catch { /* ignore close errors */ }
			}
		}
	}
	return { truncated, fault: null };
}

/** Handles memory:reset by clearing reader cursor/fault state (including READ_CAP_EXCEEDED/LOG_OVERSIZE) and broadcasting SSE reset if attached. */
export function resetMemoryFeed(target, opts = {}) {
	let truncated = [];
	if (opts && opts.truncate === true && opts.common) {
		const truncRes = truncateMemLogsSafe(opts.common);
		if (truncRes.fault) {
			return {
				ok: false,
				event: 'memory:reset',
				schemaVersion: BOARD_SCHEMA_VERSION,
				clearedFault: null,
				fault: truncRes.fault,
				truncated: truncRes.truncated,
				at: new Date().toISOString(),
			};
		}
		truncated = truncRes.truncated;
	}
	let res;
	if (target && typeof target.reset === 'function') {
		res = target.reset(opts);
	} else if (isObject(target)) {
		const clearedFault = target.streamFault || null;
		target.lastDev = null;
		target.lastIno = null;
		target.offset = 0;
		target.drainedArchIno = null;
		target.drainedArchOffset = 0;
		target.streamFault = null;
		target.heldTornTail = false;
		if (Array.isArray(target.verifiedRows)) target.verifiedRows.length = 0;
		res = {
			ok: true,
			event: 'memory:reset',
			schemaVersion: BOARD_SCHEMA_VERSION,
			clearedFault,
			at: new Date().toISOString(),
		};
	} else {
		res = {
			ok: true,
			event: 'memory:reset',
			schemaVersion: BOARD_SCHEMA_VERSION,
			clearedFault: null,
			at: new Date().toISOString(),
		};
	}
	if (opts && opts.truncate === true) res = { ...res, truncated };
	const registry = (opts && opts.registry) || (target && target.registry) || null;
	if (registry && typeof registry.broadcast === 'function') {
		registry.broadcast({
			kind: 'memory:reset',
			stream: 'memory',
			schemaVersion: BOARD_SCHEMA_VERSION,
			clearedFault: res.clearedFault,
			at: res.at,
		}, { stream: 'memory', eventName: 'memory:reset' });
	}
	return res;
}

function normalizeVisualsDir(raw) {
	if (typeof raw !== 'string') return null;
	let s = raw.trim();
	if (!s || s.includes('\\') || /[\x00-\x1f\x7f]/.test(s)) return null;
	if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
	if (s.startsWith('docs/visuals/')) s = s.slice('docs/visuals/'.length);
	s = s.replace(/\/+$/, '');
	if (!s) return null;
	const parts = s.split('/');
	if (parts.length < 1 || parts.length > 3) return null;
	for (const seg of parts) {
		if (!seg || seg === '.' || seg === '..' || !VISUAL_DIR_SEGMENT_RE.test(seg)) return null;
	}
	return parts.join('/');
}

function isPlainDirInside(baseDir, relDir) {
	try {
		const absBase = path.resolve(baseDir);
		const target = path.resolve(absBase, relDir);
		if (safeReadMod && typeof safeReadMod.hasSymlinkAncestor === 'function' && safeReadMod.hasSymlinkAncestor(target, absBase)) {
			return false;
		}
		const st = fs.lstatSync(target);
		if (st.isSymbolicLink() || !st.isDirectory()) return false;
		const realBase = fs.realpathSync.native(absBase);
		const realTarget = fs.realpathSync.native(target);
		const rel = path.relative(normPath(realBase), normPath(realTarget));
		return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
	} catch {
		return false;
	}
}

function readRepoVersionSafe(root) {
	if (typeof root !== 'string' || !root.trim()) return null;
	const absRoot = path.resolve(root);
	const verFile = path.join(absRoot, 'VERSION');
	let text = '';
	try {
		if (safeReadMod && typeof safeReadMod.readBoundedText === 'function') {
			text = safeReadMod.readBoundedText(verFile, { maxBytes: 256, stopAt: absRoot });
		} else {
			const st = fs.lstatSync(verFile);
			if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 256) return null;
			text = fs.readFileSync(verFile, 'utf8');
		}
	} catch {
		return null;
	}
	const trimmed = text.trim();
	return VISUAL_SEMVER_RE.test(trimmed) ? trimmed : null;
}

/**
 * Resolves the allowed current-PR visuals subdirectory under docs/visuals/.
 * Explicit currentPrDir / allowedVisualsDir / allowedDir options take precedence (and fail closed if invalid);
 * otherwise derives safely from repo VERSION or current git branch, failing closed to null when unset.
 */
export function resolveCurrentPrVisualsDir(root, opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const hasExplicit = Object.prototype.hasOwnProperty.call(cfg, 'currentPrDir')
		|| Object.prototype.hasOwnProperty.call(cfg, 'allowedVisualsDir')
		|| Object.prototype.hasOwnProperty.call(cfg, 'allowedDir');
	if (hasExplicit) {
		const raw = cfg.currentPrDir !== undefined
			? cfg.currentPrDir
			: (cfg.allowedVisualsDir !== undefined ? cfg.allowedVisualsDir : cfg.allowedDir);
		return normalizeVisualsDir(raw);
	}
	const bCfg = boardConfig(root);
	if (typeof bCfg.currentPrVisualsDir === 'string' && bCfg.currentPrVisualsDir.trim() !== '') {
		return normalizeVisualsDir(bCfg.currentPrVisualsDir);
	}
	if (typeof bCfg.currentPrDir === 'string' && bCfg.currentPrDir.trim() !== '') {
		return normalizeVisualsDir(bCfg.currentPrDir);
	}
	const visualsBase = path.join(root, 'docs', 'visuals');
	const ver = readRepoVersionSafe(root);
	if (ver) {
		if (isPlainDirInside(visualsBase, `v${ver}`)) return `v${ver}`;
		if (isPlainDirInside(visualsBase, ver)) return ver;
	}
	const br = safeSpawn.gitRead(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
	if (br && br.status === 0 && typeof br.stdout === 'string') {
		const branchDir = normalizeVisualsDir(br.stdout.trim());
		if (branchDir && branchDir !== 'HEAD' && isPlainDirInside(visualsBase, branchDir)) {
			return branchDir;
		}
	}
	return ver ? `v${ver}` : null;
}

/** Validates and resolves the owner-act passkey URL (http://localhost:47831 or https://<host>.ts.net). */
export function resolveBoardOwnerActUrl(root, opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const bCfg = boardConfig(root);
	const needsYou = isObject(cfg.needsYou) ? cfg.needsYou : {};
	const port = Number.isInteger(cfg.approvePort)
		? cfg.approvePort
		: (Number.isInteger(needsYou.port) ? needsYou.port : (Number.isInteger(bCfg.approvePort) ? bCfg.approvePort : undefined));
	const tailscaleHost = typeof cfg.tailscaleHost === 'string'
		? cfg.tailscaleHost
		: (typeof needsYou.tailscaleHost === 'string'
			? needsYou.tailscaleHost
			: (typeof bCfg.tailscaleHost === 'string' ? bCfg.tailscaleHost : undefined));
	const approveConfigDir = typeof cfg.approveConfigDir === 'string'
		? cfg.approveConfigDir
		: (typeof needsYou.approveConfigDir === 'string' ? needsYou.approveConfigDir : undefined);
	const hasExplicitUrl = Object.prototype.hasOwnProperty.call(cfg, 'ownerActUrl')
		|| Object.prototype.hasOwnProperty.call(needsYou, 'url')
		|| Object.prototype.hasOwnProperty.call(bCfg, 'ownerActUrl');
	const explicitUrl = Object.prototype.hasOwnProperty.call(cfg, 'ownerActUrl')
		? cfg.ownerActUrl
		: (Object.prototype.hasOwnProperty.call(needsYou, 'url') ? needsYou.url : bCfg.ownerActUrl);

	if (!gapTelemetryMod || typeof gapTelemetryMod.resolveOwnerActUrl !== 'function') {
		return {
			ok: false,
			url: null,
			origin: null,
			mode: null,
			reason: 'gap-telemetry unavailable',
		};
	}

	const resolveOpts = {
		...(port !== undefined ? { port } : {}),
		...(tailscaleHost !== undefined ? { tailscaleHost } : {}),
		...(approveConfigDir !== undefined ? { approveConfigDir } : {}),
	};
	if (hasExplicitUrl && explicitUrl !== undefined) {
		const checked = typeof gapTelemetryMod.validateOwnerActUrl === 'function'
			? gapTelemetryMod.validateOwnerActUrl(explicitUrl, port !== undefined ? { port } : {})
			: { ok: false, url: null, origin: null, mode: null, reason: 'validator unavailable' };
		const resolved = gapTelemetryMod.resolveOwnerActUrl({ ...resolveOpts, url: typeof explicitUrl === 'string' ? explicitUrl : '' });
		if (!checked.ok) {
			return {
				...resolved,
				ok: false,
				url: null,
				origin: null,
				mode: null,
				reason: checked.reason || resolved.reason || 'invalid owner-act URL',
			};
		}
		return {
			...resolved,
			ok: true,
			url: checked.url,
			origin: checked.origin,
			mode: checked.mode,
			reason: '',
		};
	}
	return gapTelemetryMod.resolveOwnerActUrl(resolveOpts);
}

function mapVisualRejectCode(status, reason) {
	if (status === 400) return 'INVALID_VISUAL_PATH';
	if (status === 404) return 'VISUAL_NOT_FOUND';
	if (status === 413) return 'VISUAL_TOO_LARGE';
	if (status === 415) return 'VISUAL_NOT_SVG';
	const r = typeof reason === 'string' ? reason.toLowerCase() : '';
	if (r.includes('outside current pr') || r.includes('allowed visual dir')) return 'VISUAL_OUTSIDE_SCOPE';
	if (r.includes('symlink') || r.includes('hardlink') || r.includes('regular file')) return 'VISUAL_LINK_REJECTED';
	if (r.includes('active content')) return 'VISUAL_ACTIVE_CONTENT_BLOCKED';
	return 'VISUAL_REJECTED';
}

function readShadowRowsSafe(common, opts = {}) {
	if (!common || !liveSnapshotMod || typeof liveSnapshotMod.readSafeJsonl !== 'function') return [];
	const absCommon = path.resolve(common);
	const shadowDir = path.join(absCommon, 'shadow');
	let entries = [];
	try {
		const st = fs.lstatSync(shadowDir);
		if (st.isSymbolicLink() || !st.isDirectory()) return [];
		entries = fs.readdirSync(shadowDir).filter((n) => n.endsWith('.jsonl') && !FORBIDDEN_TELEMETRY_FILES.includes(n)).sort();
	} catch {
		return [];
	}
	const rows = [];
	for (const name of entries) {
		const res = liveSnapshotMod.readSafeJsonl(path.join(shadowDir, name), {
			stopAt: absCommon,
			maxBytes: 128 * 1024,
			tailOnOversize: true,
			...(opts.platform ? { platform: opts.platform } : {}),
			...(opts.fs ? { fs: opts.fs } : {}),
		});
		if (res && Array.isArray(res.rows)) {
			for (const r of res.rows) rows.push(r);
		}
		if (rows.length >= 200) break;
	}
	return rows.slice(-200);
}

function readSweepRulesSafe(common, opts = {}) {
	if (!common || !liveSnapshotMod || typeof liveSnapshotMod.readSafeJson !== 'function') return null;
	const absCommon = path.resolve(common);
	const res = liveSnapshotMod.readSafeJson(path.join(absCommon, 'kit-sweep-rules.json'), {
		stopAt: absCommon,
		maxBytes: 16 * 1024,
		...(opts.platform ? { platform: opts.platform } : {}),
		...(opts.fs ? { fs: opts.fs } : {}),
	});
	if (!res || !res.present || res.readError || res.symlinkBlocked || !isObject(res.data)) return null;
	const d = res.data;
	return {
		roles: Number.isInteger(d.roles) ? d.roles : (Array.isArray(d.roles) ? d.roles.length : null),
		reviewers: Number.isInteger(d.reviewers) ? d.reviewers : null,
		splitLines: Number.isInteger(d.splitLines) ? d.splitLines : null,
		callCap: Number.isInteger(d.callCap) ? d.callCap : null,
	};
}

function readGuardLatencySafe(common, opts = {}) {
	if (!common || !liveSnapshotMod || typeof liveSnapshotMod.readSafeJsonl !== 'function') return null;
	const absCommon = path.resolve(common);
	const res = liveSnapshotMod.readSafeJsonl(path.join(absCommon, 'kit-guard-latency.log'), {
		stopAt: absCommon,
		maxBytes: 128 * 1024,
		tailOnOversize: true,
		...(opts.platform ? { platform: opts.platform } : {}),
		...(opts.fs ? { fs: opts.fs } : {}),
	});
	if (!res || !Array.isArray(res.rows) || res.rows.length === 0) return null;
	const samples = [];
	for (const r of res.rows) {
		const v = Number.isFinite(r.ms) ? r.ms : (Number.isFinite(r.elapsedMs) ? r.elapsedMs : (Number.isFinite(r.durationMs) ? r.durationMs : null));
		if (v !== null && v >= 0) samples.push(v);
	}
	if (samples.length === 0) return null;
	samples.sort((a, b) => a - b);
	const p50 = samples[Math.floor((samples.length - 1) * 0.5)];
	const p95 = samples[Math.floor((samples.length - 1) * 0.95)];
	return { hookP50: Math.round(p50), hookP95: Math.round(p95), sampleCount: samples.length };
}

function buildV266Streams(root, common, opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const currentPrDir = Object.prototype.hasOwnProperty.call(cfg, '_resolvedVisualsDir')
		? cfg._resolvedVisualsDir
		: resolveCurrentPrVisualsDir(root, cfg);
	const ownerAct = resolveBoardOwnerActUrl(root, cfg);
	const bCfg = boardConfig(root);
	const cfgNeedsYou = isObject(cfg.needsYou) ? cfg.needsYou : {};

	let liveSnapshot = null;
	if (liveSnapshotMod && typeof liveSnapshotMod.readLiveSnapshot === 'function') {
		if (cfg.liveSnapshot && typeof liveSnapshotMod.isLiveSnapshot === 'function' && liveSnapshotMod.isLiveSnapshot(cfg.liveSnapshot)) {
			liveSnapshot = cfg.liveSnapshot;
		} else {
			liveSnapshot = liveSnapshotMod.readLiveSnapshot({
				commonDir: common,
				...(cfg.nowMs !== undefined ? { nowMs: cfg.nowMs } : {}),
				...(cfg.platform ? { platform: cfg.platform } : {}),
				...(cfg.fs ? { fs: cfg.fs } : {}),
				...(isObject(cfg.liveSnapshotOpts) ? cfg.liveSnapshotOpts : {}),
			});
		}
	}

	// Single-pass reads for kit-guard-open.log, docs/ledger/findings.jsonl, and docs/ledger/asks.jsonl.
	const guardLog = (common && liveSnapshotMod && typeof liveSnapshotMod.readSafeJsonl === 'function')
		? liveSnapshotMod.readSafeJsonl(path.join(path.resolve(common), 'kit-guard-open.log'), {
			stopAt: path.resolve(common),
			tailOnOversize: true,
			scrub: false,
			...(cfg.platform ? { platform: cfg.platform } : {}),
			...(cfg.fs ? { fs: cfg.fs } : {}),
		})
		: { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null, bytes: 0 };

	const ledgerReadOpts = {
		...(cfg.platform ? { platform: cfg.platform } : {}),
		...(cfg.fs ? { fs: cfg.fs } : {}),
	};
	const findingsRes = (streamReadersMod && typeof streamReadersMod.readLedgerSafe === 'function')
		? streamReadersMod.readLedgerSafe(root, 'findings', undefined, ledgerReadOpts)
		: { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };
	const asksRes = (streamReadersMod && typeof streamReadersMod.readLedgerSafe === 'function')
		? streamReadersMod.readLedgerSafe(root, 'asks', undefined, ledgerReadOpts)
		: { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };

	// Build driftDetail first so streamReaders can reuse it and close drift.slippedThrough.
	let driftDetail = null;
	if (driftDetailMod && typeof driftDetailMod.buildDriftDetail === 'function') {
		const findingsErrors = (findingsRes.skippedLines || 0) + (findingsRes.readError || findingsRes.symlinkBlocked ? 1 : 0);
		const asksErrors = (asksRes.skippedLines || 0) + (asksRes.readError || asksRes.symlinkBlocked ? 1 : 0);
		driftDetail = driftDetailMod.buildDriftDetail({
			root,
			common,
			guardOpen: guardLog,
			findings: findingsRes.rows,
			findingsErrors,
			findingsTruncated: Boolean(findingsRes.truncated),
			findingsSymlinkBlocked: Boolean(findingsRes.symlinkBlocked),
			findingsReadError: findingsRes.readError || (findingsRes.symlinkBlocked ? 'SYMLINK_REJECTED' : null),
			asks: asksRes.rows,
			asksErrors,
			asksTruncated: Boolean(asksRes.truncated),
			asksSymlinkBlocked: Boolean(asksRes.symlinkBlocked),
			asksReadError: asksRes.readError || (asksRes.symlinkBlocked ? 'SYMLINK_REJECTED' : null),
			...(isObject(cfg.driftDetailOpts) ? cfg.driftDetailOpts : {}),
		});
	}

	const shadowRows = Array.isArray(cfg.shadowRows)
		? cfg.shadowRows
		: readShadowRowsSafe(common, cfg);
	const isKitRepo = isKitRepoRoot(root, cfg);
	let streamReaders = null;
	if (streamReadersMod && typeof streamReadersMod.buildStreamReadersSnapshot === 'function') {
		streamReaders = streamReadersMod.buildStreamReadersSnapshot({
			root,
			common,
			isKitRepo,
			...(liveSnapshot ? { snapshot: liveSnapshot } : {}),
			...(shadowRows.length > 0 ? { shadowRows } : {}),
			guardLog,
			findingsRes,
			asksRes,
			...(driftDetail ? { driftDetail } : {}),
			...(stageScorecardMod && typeof stageScorecardMod.readStageScorecard === 'function'
				? { readStageScorecard: stageScorecardMod.readStageScorecard }
				: {}),
			...(cfg.nowMs !== undefined ? { nowMs: cfg.nowMs } : {}),
			...(cfg.env ? { env: cfg.env } : {}),
			...(cfg.platform ? { platform: cfg.platform } : {}),
			...(cfg.fs ? { fs: cfg.fs } : {}),
			...(isObject(cfg.streamReadersOpts) ? cfg.streamReadersOpts : {}),
		});
	}

	let gapTelemetry = null;
	if (gapTelemetryMod && typeof gapTelemetryMod.buildGapTelemetry === 'function') {
		const needsYouOpts = { ...cfgNeedsYou };
		const hasExplicitUrl = Object.prototype.hasOwnProperty.call(cfg, 'ownerActUrl')
			|| Object.prototype.hasOwnProperty.call(cfgNeedsYou, 'url')
			|| Object.prototype.hasOwnProperty.call(bCfg, 'ownerActUrl');
		const explicitUrl = Object.prototype.hasOwnProperty.call(cfg, 'ownerActUrl')
			? cfg.ownerActUrl
			: (Object.prototype.hasOwnProperty.call(cfgNeedsYou, 'url') ? cfgNeedsYou.url : bCfg.ownerActUrl);
		if (ownerAct && ownerAct.ok && ownerAct.url) {
			needsYouOpts.url = ownerAct.url;
		} else if (hasExplicitUrl && explicitUrl !== undefined) {
			needsYouOpts.url = typeof explicitUrl === 'string' ? explicitUrl : '';
		} else {
			delete needsYouOpts.url;
		}
		if (ownerAct && Number.isInteger(ownerAct.port) && needsYouOpts.port === undefined) {
			needsYouOpts.port = ownerAct.port;
		}
		const resolvedTailscaleHost = typeof cfg.tailscaleHost === 'string'
			? cfg.tailscaleHost
			: (typeof cfgNeedsYou.tailscaleHost === 'string'
				? cfgNeedsYou.tailscaleHost
				: (typeof bCfg.tailscaleHost === 'string' ? bCfg.tailscaleHost : undefined));
		if (resolvedTailscaleHost !== undefined && needsYouOpts.tailscaleHost === undefined) {
			needsYouOpts.tailscaleHost = resolvedTailscaleHost;
		}
		if (typeof cfg.approveConfigDir === 'string' && needsYouOpts.approveConfigDir === undefined) {
			needsYouOpts.approveConfigDir = cfg.approveConfigDir;
		}
		if (needsYouOpts.asks === undefined) {
			needsYouOpts.asks = asksRes.rows;
			needsYouOpts.asksMeta = asksRes;
		}
		const visualsOpts = {
			...(isObject(cfg.visuals) ? cfg.visuals : {}),
			currentPrDir: currentPrDir ?? null,
		};
		gapTelemetry = gapTelemetryMod.buildGapTelemetry({
			root,
			commonDir: common,
			...(liveSnapshot ? { snapshot: liveSnapshot } : {}),
			...(cfg.nowMs !== undefined ? { nowMs: cfg.nowMs } : {}),
			...(cfg.planPath ? { planPath: cfg.planPath } : {}),
			...(cfg.agentMeta ? { agentMeta: cfg.agentMeta } : {}),
			...(cfg.contextSources ? { contextSources: cfg.contextSources } : {}),
			...(cfg.contextBase ? { contextBase: cfg.contextBase } : {}),
			...(cfg.eta ? { eta: cfg.eta } : {}),
			visuals: visualsOpts,
			needsYou: needsYouOpts,
			...(isObject(cfg.gapTelemetryOpts) ? cfg.gapTelemetryOpts : {}),
		});
	}

	let agentFeed = null;
	if (agentFeedMod && typeof agentFeedMod.readAgentFeed === 'function') {
		try {
			const configuredBusDir = cfg.busDir
				|| (typeof bCfg.busDir === 'string' && bCfg.busDir.trim() ? bCfg.busDir.trim() : null);
			const localBusExists = Boolean(common && fs.existsSync(path.join(common, 'kit-bus', 'events.jsonl')));
			agentFeed = agentFeedMod.readAgentFeed(common, {
				...(cfg.platform ? { platform: cfg.platform } : {}),
				...(cfg.fs ? { fs: cfg.fs } : {}),
				...(cfg.env ? { env: cfg.env } : {}),
				...(isObject(cfg.agentFeedOpts) ? cfg.agentFeedOpts : {}),
				...(cfg.busDir ? { busDir: cfg.busDir } : (!localBusExists && configuredBusDir ? { busDir: configuredBusDir } : {})),
				allowEnvFallback: true,
			});
		} catch {
			agentFeed = null;
		}
	}

	const streams = {};
	if (streamReaders && isObject(streamReaders.streams)) {
		for (const [k, v] of Object.entries(streamReaders.streams)) {
			streams[k] = v;
		}
	}
	if (gapTelemetry) streams.gapTelemetry = gapTelemetry;
	if (driftDetail) streams.driftDetail = driftDetail;
	if (agentFeed) {
		let maxSeq = 0;
		if (Array.isArray(agentFeed.items)) {
			for (const item of agentFeed.items) {
				if (item && Number.isInteger(item.seq) && item.seq > maxSeq) maxSeq = item.seq;
			}
		}
		streams.agentFeed = { ...agentFeed, seq: maxSeq };
	}

	const sweepRules = readSweepRulesSafe(common, cfg);
	const guardLatency = readGuardLatencySafe(common, cfg);
	const recentEvents = liveSnapshot && liveSnapshot.logs && liveSnapshot.logs.events && Array.isArray(liveSnapshot.logs.events.rows)
		? liveSnapshot.logs.events.rows.slice(-200).map((r) => scrubBoardValue(r, { maxLen: 200 }))
		: [];

	return {
		streams,
		streamReaders,
		gapTelemetry,
		driftDetail,
		ownerAct,
		visualsScope: currentPrDir,
		sweepRules,
		guardLatency,
		recentEvents,
	};
}

/** Builds the /api/snapshot JSON payload (schemaVersion: 1). */
export function buildBoardSnapshot(root, opts = {}) {
	const common = opts.common !== undefined ? opts.common : commonDirOf(root);
	const summary = buildSummary(root, opts);
	if (summary && isObject(summary) && summary.live && typeof summary.live.detail === 'string' && summary.live.detail && !summary.stageDetail) {
		summary.stageDetail = summary.live.detail;
	}
	const idleRes = readIdleSnapshot(common, opts.idleOpts || {});
	const memoryReader = opts.memoryReader || null;
	const rawMemory = opts.memorySnapshot !== undefined
		? opts.memorySnapshot
		: (memoryReader
			? memoryReader.poll(opts.memoryOpts || {})
			: readMemoryFeed({
				repoRoot: root,
				commonDir: common,
				...(Object.prototype.hasOwnProperty.call(opts, 'memoryKey') ? { key: opts.memoryKey } : {}),
				...(opts.claudeHome ? { claudeHome: opts.claudeHome } : {}),
				...(opts.memoryOpts || {}),
			}));
	const memory = rawMemory && isObject(rawMemory) && !Object.prototype.hasOwnProperty.call(rawMemory, 'contributions')
		? { ...rawMemory, contributions: null }
		: rawMemory;
	const streamStats = opts.registry && typeof opts.registry.getStats === 'function'
		? opts.registry.getStats()
		: {
			activeClients: 0,
			maxClients: SSE_MAX_CLIENTS,
			droppedStalledIds: [],
			totalDropped: 0,
			schemaVersion: BOARD_SCHEMA_VERSION,
			closed: false,
		};
	const surfaceProbe = probeDashboardSurface(root, {
		env: opts.env || process.env,
		platform: opts.platform || process.platform,
		url: opts.url || `http://127.0.0.1:${boardConfig(root).port ?? DEFAULT_PORT}/`,
	});
	let v266;
	let v266Fault = null;
	if (opts.v266Streams) {
		v266 = opts.v266Streams;
	} else {
		try {
			v266 = buildV266Streams(root, common, opts);
		} catch {
			v266 = {
				streams: {},
				streamReaders: null,
				gapTelemetry: null,
				driftDetail: null,
				ownerAct: null,
				visualsScope: null,
			};
			v266Fault = 'V266_STREAMS_FAULT';
		}
	}
	return {
		ok: true,
		schemaVersion: BOARD_SCHEMA_VERSION,
		at: new Date().toISOString(),
		branch: summary.branch || 'main',
		summary,
		idle: idleRes.ok ? idleRes.idle : null,
		idleFault: idleRes.ok ? null : idleRes.fault,
		memory,
		stream: streamStats,
		dashboardSurface: surfaceProbe,
		streams: v266.streams,
		streamReaders: v266.streamReaders,
		gapTelemetry: v266.gapTelemetry,
		driftDetail: v266.driftDetail,
		ownerAct: v266.ownerAct,
		visualsScope: v266.visualsScope,
		sweepRules: v266.sweepRules || null,
		guardLatency: v266.guardLatency || null,
		recentEvents: Array.isArray(v266.recentEvents) ? v266.recentEvents : [],
		v266Fault,
	};
}

function parseStreamQuery(rawStream, hasExplicitParam = false) {
	if (!hasExplicitParam && (rawStream === null || rawStream === undefined || rawStream === '')) {
		return { ok: true, stream: null, streamSet: null };
	}
	if (rawStream === null || rawStream === undefined || String(rawStream).trim() === '') {
		return { ok: false, stream: null, streamSet: null };
	}
	const rawParts = String(rawStream).split(',');
	if (rawParts.length === 0 || rawParts.length > MAX_STREAM_QUERY_ITEMS) {
		return { ok: false, stream: null, streamSet: null };
	}
	const seen = new Set();
	let hasWildcard = false;
	for (const rawPart of rawParts) {
		const p = rawPart.trim();
		if (!p) return { ok: false, stream: null, streamSet: null };
		if (p === 'all' || p === '*') {
			if (seen.has(p)) return { ok: false, stream: null, streamSet: null };
			seen.add(p);
			hasWildcard = true;
			continue;
		}
		if (!STREAM_SLUG_RE.test(p) || !KNOWN_BOARD_STREAMS.has(p) || seen.has(p)) {
			return { ok: false, stream: null, streamSet: null };
		}
		seen.add(p);
	}
	if (seen.size === 0 || seen.size > MAX_STREAM_QUERY_ITEMS) {
		return { ok: false, stream: null, streamSet: null };
	}
	if (hasWildcard) return { ok: true, stream: null, streamSet: null };
	return { ok: true, stream: [...seen].join(','), streamSet: seen };
}

function initialEventsOffset(common, startFromBeginning) {
	if (startFromBeginning || !common) return 0;
	try {
		const st = fs.lstatSync(path.join(common, 'kit-events.jsonl'));
		if (!st.isSymbolicLink() && st.isFile() && st.nlink === 1) return st.size;
	} catch { /* absent */ }
	return 0;
}

/**
 * Creates the Build Dashboard HTTP + SSE server without listening yet (reused by serve() and tests).
 * Exposes { server, registry, memoryReader, pollOnce, resetMemory, close } so tests and callers can
 * drive deterministic polls, inspect SSE stats, and close with zero leaked timers/handles.
 */
export function createBoardServer(root, opts = {}) {
	const realRoot = fs.realpathSync.native(root);
	const common = opts.common !== undefined ? opts.common : commonDirOf(root);
	const realCommon = common !== null && common !== undefined ? fs.realpathSync.native(common) : null;
	const registry = streamRegistryMod && typeof streamRegistryMod.createStreamRegistry === 'function'
		? streamRegistryMod.createStreamRegistry({
			maxClients: opts.maxClients,
			pingMs: opts.pingMs,
			drainTimeoutMs: opts.drainTimeoutMs,
			defaultHeaders: { 'Content-Security-Policy': BOARD_CSP_HEADER },
		})
		: null;
	const memoryReader = createMemoryFeedReader({
		repoRoot: realRoot,
		commonDir: realCommon,
		...(Object.prototype.hasOwnProperty.call(opts, 'memoryKey') ? { key: opts.memoryKey } : {}),
		...(opts.claudeHome ? { claudeHome: opts.claudeHome } : {}),
		...(opts.killPath ? { killPath: opts.killPath } : {}),
		...(opts.memoryMaxReadBytes ? { maxReadBytes: opts.memoryMaxReadBytes } : {}),
		...(opts.memoryMaxFileBytes ? { maxFileBytes: opts.memoryMaxFileBytes } : {}),
	});

	let lastAsk = Date.now();
	let eventOffset = initialEventsOffset(realCommon, opts.startFromBeginning === true);
	let lastMemoryFault = null;
	let lastMemorySnapshot = null;
	const lastStreamHashes = new Map();
	const pendingInitialClients = new Map();
	let lastV266Snapshot = null;
	let pollTimer = null;
	let idleTimer = null;
	const streamOpts = {
		...(Object.prototype.hasOwnProperty.call(opts, 'currentPrDir') ? { currentPrDir: opts.currentPrDir } : {}),
		...(Object.prototype.hasOwnProperty.call(opts, 'allowedVisualsDir') ? { allowedVisualsDir: opts.allowedVisualsDir } : {}),
		...(Object.prototype.hasOwnProperty.call(opts, 'allowedDir') ? { allowedDir: opts.allowedDir } : {}),
		...(Object.prototype.hasOwnProperty.call(opts, 'ownerActUrl') ? { ownerActUrl: opts.ownerActUrl } : {}),
		...(opts.tailscaleHost !== undefined ? { tailscaleHost: opts.tailscaleHost } : {}),
		...(opts.approvePort !== undefined ? { approvePort: opts.approvePort } : {}),
		...(opts.approveConfigDir !== undefined ? { approveConfigDir: opts.approveConfigDir } : {}),
		...(opts.needsYou !== undefined ? { needsYou: opts.needsYou } : {}),
		...(opts.visuals !== undefined ? { visuals: opts.visuals } : {}),
		...(opts.eta !== undefined ? { eta: opts.eta } : {}),
		...(opts.planPath !== undefined ? { planPath: opts.planPath } : {}),
		...(opts.agentMeta !== undefined ? { agentMeta: opts.agentMeta } : {}),
		...(opts.contextSources !== undefined ? { contextSources: opts.contextSources } : {}),
		...(opts.contextBase !== undefined ? { contextBase: opts.contextBase } : {}),
		...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
		...(opts.env !== undefined ? { env: opts.env } : {}),
		...(opts.platform !== undefined ? { platform: opts.platform } : {}),
		...(opts.fs !== undefined ? { fs: opts.fs } : {}),
		...(opts.liveSnapshotOpts !== undefined ? { liveSnapshotOpts: opts.liveSnapshotOpts } : {}),
		...(opts.streamReadersOpts !== undefined ? { streamReadersOpts: opts.streamReadersOpts } : {}),
		...(opts.gapTelemetryOpts !== undefined ? { gapTelemetryOpts: opts.gapTelemetryOpts } : {}),
		...(opts.driftDetailOpts !== undefined ? { driftDetailOpts: opts.driftDetailOpts } : {}),
		...(opts.kitToolsDir !== undefined ? { kitToolsDir: opts.kitToolsDir } : {}),
		...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
	};
	const hasExplicitVisualsScope = Object.prototype.hasOwnProperty.call(streamOpts, 'currentPrDir')
		|| Object.prototype.hasOwnProperty.call(streamOpts, 'allowedVisualsDir')
		|| Object.prototype.hasOwnProperty.call(streamOpts, 'allowedDir');
	let cachedVisualsSig = null;
	let cachedVisualsDir = null;
	let visualsScopeResolves = 0;

	function statSigOf(filePath) {
		try {
			const st = fs.lstatSync(filePath);
			return `${st.mtimeMs}:${st.size}:${st.isDirectory() ? 'd' : 'f'}`;
		} catch {
			return 'missing';
		}
	}

	function getCachedVisualsDir() {
		const sig = hasExplicitVisualsScope
			? 'explicit'
			: [
				statSigOf(path.join(realRoot, 'VERSION')),
				statSigOf(path.join(realRoot, 'kit.config.json')),
				statSigOf(path.join(realRoot, 'docs', 'visuals')),
				statSigOf(path.join(realRoot, '.git', 'HEAD')),
				realCommon ? statSigOf(path.join(realCommon, 'HEAD')) : 'no-common',
			].join('|');
		if (cachedVisualsSig === sig) return cachedVisualsDir;
		visualsScopeResolves += 1;
		cachedVisualsDir = resolveCurrentPrVisualsDir(realRoot, streamOpts);
		cachedVisualsSig = sig;
		return cachedVisualsDir;
	}

	function writeInitialStreamFrame(client, slug, payload) {
		if (!client || !client.res || client.res.destroyed || client.res.writableEnded) return false;
		if (!registry || !registry.hasClient(client.clientId)) return false;
		if (client.filter !== null && !client.filter.has(slug)) return false;
		const eventObj = {
			kind: `stream:${slug}`,
			stream: slug,
			schemaVersion: BOARD_SCHEMA_VERSION,
			data: payload,
		};
		const frame = streamRegistryMod && typeof streamRegistryMod.formatSseFrame === 'function'
			? streamRegistryMod.formatSseFrame(eventObj, { stream: slug, eventName: `stream:${slug}` })
			: `event: stream:${slug}\ndata: ${JSON.stringify(eventObj)}\n\n`;
		try {
			client.res.write(frame);
			return true;
		} catch {
			return false;
		}
	}
	const pollMs = opts.pollMs === 0 || opts.pollMs === false
		? 0
		: (Number.isFinite(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : 500);

	function stopPollTimer() {
		if (pollTimer !== null) {
			clearInterval(pollTimer);
			pollTimer = null;
		}
	}

	function clearIdleTimer() {
		if (idleTimer !== null) {
			clearInterval(idleTimer);
			idleTimer = null;
		}
	}

	function pollOnce(pollOpts = {}) {
		const out = { eventsSent: 0, memorySent: 0, streamsSent: 0, eventOffset, memoryFault: null };
		if (!registry || registry.getStats().closed) return out;
		if (realCommon && eventLogMod && typeof eventLogMod.tailEvents === 'function') {
			try {
				const tailed = eventLogMod.tailEvents(realCommon, eventOffset);
				eventOffset = tailed.offset;
				out.eventOffset = eventOffset;
				for (const row of tailed.rows) {
					const clean = scrubBoardValue(row, { maxLen: 256 });
					const slug = typeof row.stream === 'string' && STREAM_SLUG_RE.test(row.stream)
						? row.stream
						: (typeof row.kind === 'string' && STREAM_SLUG_RE.test(row.kind) ? row.kind : 'events');
					const evName = row.kind || 'kit-events';
					const res = registry.broadcast(clean, { stream: slug, eventName: evName });
					out.eventsSent += res.sent;
					if (evName !== 'kit-events' && evName !== 'build-stage' && evName !== 'unit-close') {
						const evRes = registry.broadcast(clean, { stream: slug, eventName: 'kit-events' });
						out.eventsSent += evRes.sent;
					}
				}
			} catch { /* fail-closed: skip broadcasting tampered log */ }
		}
		if (boardConfig(root).memoryTab !== 'off') {
			const mem = memoryReader.poll();
			lastMemorySnapshot = mem;
			out.memoryFault = mem.streamFault;
			if (mem.ok && Array.isArray(mem.newRows) && mem.newRows.length > 0) {
				lastMemoryFault = null;
				for (const row of mem.newRows) {
					const res = registry.broadcast({ ...row, stream: 'memory' }, { stream: 'memory', eventName: row.kind || 'mem:event' });
					out.memorySent += res.sent;
				}
			} else if (
				!mem.ok &&
				mem.streamFault &&
				!(mem.streamFault === 'NULL_KEY' && mem.coldStartUnkeyed === true) &&
				mem.streamFault !== lastMemoryFault
			) {
				lastMemoryFault = mem.streamFault;
				registry.broadcast({
					kind: 'memory:fault',
					stream: 'memory',
					fault: mem.streamFault,
					at: new Date().toISOString(),
				}, { stream: 'memory', eventName: 'memory:fault' });
			}
		} else {
			lastMemorySnapshot = null;
		}
		if (registry.getStats().activeClients > 0) {
			try {
				const effectiveStreamOpts = {
					...streamOpts,
					_resolvedVisualsDir: getCachedVisualsDir(),
					...(pollOpts && Number.isFinite(pollOpts.nowMs) ? { nowMs: pollOpts.nowMs } : {}),
				};
				const v266 = buildV266Streams(realRoot, realCommon, effectiveStreamOpts);
				lastV266Snapshot = v266;
				const forceBroadcast = Boolean(pollOpts && pollOpts.forceStreams === true);
				const newClients = [...pendingInitialClients.values()];
				pendingInitialClients.clear();
				const streamSlugs = [...BOARD_V266_STREAM_NAMES, 'agentFeed'];
				for (const slug of streamSlugs) {
					if (!Object.prototype.hasOwnProperty.call(v266.streams, slug)) continue;
					const payload = v266.streams[slug];
					if (!payload) continue;
					const digest = crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
					const changed = forceBroadcast || lastStreamHashes.get(slug) !== digest;
					if (changed) {
						const res = registry.broadcast({
							kind: `stream:${slug}`,
							stream: slug,
							schemaVersion: BOARD_SCHEMA_VERSION,
							data: payload,
						}, { stream: slug, eventName: `stream:${slug}` });
						lastStreamHashes.set(slug, digest);
						out.streamsSent += res.sent;
					} else if (newClients.length > 0) {
						for (const client of newClients) {
							if (writeInitialStreamFrame(client, slug, payload)) {
								out.streamsSent += 1;
							}
						}
					}
				}
			} catch { /* fail-closed: skip broadcasting faulted stream snapshot */ }
		}
		if (registry.getStats().activeClients === 0) stopPollTimer();
		return out;
	}

	function ensurePollTimer() {
		if (pollMs <= 0 || pollTimer !== null || !registry || registry.getStats().activeClients === 0) return;
		pollTimer = setInterval(() => {
			pollOnce();
		}, pollMs);
		if (typeof pollTimer.unref === 'function') pollTimer.unref();
	}

	function resetMemory(resetOpts = {}) {
		lastMemoryFault = null;
		lastMemorySnapshot = null;
		return resetMemoryFeed(memoryReader, { registry, seekToEnd: true, ...resetOpts });
	}

	const server = http.createServer((req, res) => {
		lastAsk = Date.now();
		const send = (status, type, body, extraHeaders = null) => {
			res.writeHead(status, {
				'content-type': `${type}; charset=utf-8`,
				'cache-control': 'no-store',
				'x-content-type-options': 'nosniff',
				'content-security-policy': BOARD_CSP_HEADER,
				...(extraHeaders || {}),
			});
			res.end(body);
		};
		const sendJson = (status, obj) => send(status, 'application/json', JSON.stringify(obj));
		const addr = server.address();
		const bound = addr && typeof addr === 'object' ? addr.port : null;
		// Another host name that resolves here (DNS rebinding) or proxy forwarding header is refused.
		if (![`127.0.0.1:${bound}`, `localhost:${bound}`].includes(req.headers.host)) return send(403, 'text/plain', 'forbidden\n');
		if (hasForwardedHeader(req.headers)) return send(403, 'text/plain', 'forbidden\n');
		if (req.method !== 'GET') return send(405, 'text/plain', 'read only\n', { allow: 'GET' });

		let parsedUrl;
		try {
			parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${bound || DEFAULT_PORT}`);
		} catch {
			return send(400, 'text/plain', 'bad request\n');
		}
		const rawPath = String(req.url || '/').split('?')[0];
		const pathname = parsedUrl.pathname;

		try {
			if (rawPath === '/api/visuals' || rawPath === '/api/visuals/' || rawPath.startsWith('/api/visuals/')) {
				if (!gapTelemetryMod || typeof gapTelemetryMod.resolveSafeLocalSvg !== 'function') {
					return sendJson(503, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'VISUALS_UNAVAILABLE' });
				}
				if (parsedUrl.search !== '') {
					return sendJson(400, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'INVALID_VISUAL_PATH' });
				}
				const rawRel = rawPath.startsWith('/api/visuals/') ? rawPath.slice('/api/visuals/'.length) : '';
				if (!rawRel || rawRel.includes('\\') || rawRel.includes('\0')) {
					return sendJson(400, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'INVALID_VISUAL_PATH' });
				}
				let decodedRel;
				try {
					decodedRel = decodeURIComponent(rawRel);
				} catch {
					return sendJson(400, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'INVALID_VISUAL_PATH' });
				}
				if (
					!decodedRel
					|| decodedRel.includes('\\')
					|| decodedRel.includes('\0')
					|| decodedRel.startsWith('/')
					|| !decodedRel.endsWith('.svg')
					|| decodedRel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
				) {
					return sendJson(400, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'INVALID_VISUAL_PATH' });
				}
				const currentPrDir = getCachedVisualsDir();
				if (!currentPrDir) {
					return sendJson(403, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'VISUALS_SCOPE_UNSET' });
				}
				const resolved = gapTelemetryMod.resolveSafeLocalSvg(decodedRel, {
					root: realRoot,
					currentPrDir,
				});
				if (!resolved || !resolved.ok) {
					const status = (resolved && resolved.status) || 403;
					return sendJson(status, {
						ok: false,
						schemaVersion: BOARD_SCHEMA_VERSION,
						error: mapVisualRejectCode(status, resolved && resolved.reason),
					});
				}
				res.writeHead(200, {
					'content-type': 'image/svg+xml; charset=utf-8',
					'content-security-policy': VISUALS_CSP_HEADER,
					'x-content-type-options': 'nosniff',
					'cache-control': 'no-store',
				});
				return res.end(resolved.body);
			}
			if (pathname === '/api/health') {
				return sendJson(200, { ok: true, root: realRoot, commonDir: realCommon, pid: process.pid });
			}
			if (pathname === '/') {
				if (boardUiMod && typeof boardUiMod.renderV270Html === 'function') {
					const snap = buildBoardSnapshot(root, {
						...streamOpts,
						_resolvedVisualsDir: getCachedVisualsDir(),
						common: realCommon,
						registry,
						memorySnapshot: lastMemorySnapshot ?? memoryReader.poll(),
						...(lastV266Snapshot ? { v266Streams: lastV266Snapshot } : {}),
						url: `http://127.0.0.1:${bound || DEFAULT_PORT}/`,
					});
					const tab = parsedUrl.searchParams.get('tab') || '';
					const filter = parsedUrl.searchParams.get('filter') || '';
					const mode = parsedUrl.searchParams.get('mode') || '';
					const view = parsedUrl.searchParams.get('view') || '';
					return send(200, 'text/html', boardUiMod.renderV270Html(snap, {
						cspHeader: BOARD_CSP_HEADER,
						...(tab ? { tab } : {}),
						...(filter ? { filter } : {}),
						...(mode ? { mode } : {}),
						...(view ? { view } : {}),
					}));
				}
				return send(200, 'text/html', renderHtml(buildSummary(root)));
			}
			if (pathname === '/report.csv') {
				return send(200, 'text/csv', renderCsv(buildSummary(root)));
			}
			if (pathname === '/api/snapshot') {
				lastV266Snapshot = null;
				pollOnce();
				const snap = buildBoardSnapshot(root, {
					...streamOpts,
					_resolvedVisualsDir: getCachedVisualsDir(),
					common: realCommon,
					registry,
					memorySnapshot: lastMemorySnapshot ?? memoryReader.poll(),
					...(lastV266Snapshot ? { v266Streams: lastV266Snapshot } : {}),
					url: `http://127.0.0.1:${bound || DEFAULT_PORT}/`,
				});
				return sendJson(200, snap);
			}
			if (pathname === '/api/events') {
				const rawSince = parsedUrl.searchParams.get('since');
				let since = 0;
				if (rawSince !== null && rawSince !== '') {
					if (!/^\d+$/.test(rawSince)) {
						return sendJson(400, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'INVALID_SINCE' });
					}
					since = Number(rawSince);
					if (!Number.isSafeInteger(since) || since < 0) {
						return sendJson(400, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'INVALID_SINCE' });
					}
				}
				const rawStream = parsedUrl.searchParams.get('stream');
				let streamFilter = null;
				if (rawStream !== null && rawStream !== '') {
					if (!STREAM_SLUG_RE.test(rawStream)) {
						return sendJson(400, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'INVALID_STREAM' });
					}
					streamFilter = rawStream;
				}
				const rawDrain = parsedUrl.searchParams.get('drainRotated');
				const drainRotated = rawDrain === '1' || rawDrain === 'true';
				if (!realCommon || !eventLogMod || typeof eventLogMod.tailEvents !== 'function') {
					return sendJson(200, { ok: true, schemaVersion: BOARD_SCHEMA_VERSION, events: [], nextOffset: 0, rotated: false, stream: streamFilter });
				}
				try {
					const filter = streamFilter
						? (row) => (row.stream === streamFilter || row.kind === streamFilter)
						: null;
					const tailed = eventLogMod.tailEvents(realCommon, since, { drainRotated, filter });
					const rotated = since > 0 && tailed.offset < since;
					const events = tailed.rows.map((row) => {
						const clean = scrubBoardValue(row, { maxLen: 256 });
						return clean && clean.schemaVersion === undefined
							? { ...clean, schemaVersion: BOARD_SCHEMA_VERSION }
							: clean;
					});
					return sendJson(200, {
						ok: true,
						schemaVersion: BOARD_SCHEMA_VERSION,
						events,
						nextOffset: tailed.offset,
						rotated,
						stream: streamFilter,
					});
				} catch (err) {
					const safeFault = (err && typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code))
						? err.code
						: 'EVENT_LOG_FAULT';
					return sendJson(500, {
						ok: false,
						schemaVersion: BOARD_SCHEMA_VERSION,
						fault: safeFault,
						events: [],
						nextOffset: since,
						rotated: false,
						stream: streamFilter,
					});
				}
			}
			if (pathname === '/api/stream') {
				if (boardConfig(root).stream === 'off' || !registry) {
					return sendJson(503, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'STREAM_DISABLED' });
				}
				const allStreamParams = [
					...parsedUrl.searchParams.getAll('streams'),
					...parsedUrl.searchParams.getAll('stream'),
				];
				const hasExplicitStreamParam = allStreamParams.length > 0;
				const parsedStream = hasExplicitStreamParam
					? parseStreamQuery(allStreamParams.join(','), true)
					: { ok: true, stream: null, streamSet: null };
				if (!parsedStream.ok) {
					return sendJson(400, { ok: false, schemaVersion: BOARD_SCHEMA_VERSION, error: 'INVALID_STREAM' });
				}
				const added = registry.addClient(res, {
					stream: parsedStream.stream,
					writeError: false,
					headers: { 'Content-Security-Policy': BOARD_CSP_HEADER },
				});
				if (!added.ok) {
					return sendJson(added.status || 503, {
						ok: false,
						schemaVersion: BOARD_SCHEMA_VERSION,
						error: added.reason || 'SSE_MAX_CLIENTS',
						maxClients: SSE_MAX_CLIENTS,
					});
				}
				pendingInitialClients.set(added.clientId, {
					res,
					filter: parsedStream.streamSet,
					clientId: added.clientId,
				});
				if (typeof res.on === 'function') {
					const cleanupPending = () => { pendingInitialClients.delete(added.clientId); };
					res.on('close', cleanupPending);
					res.on('error', cleanupPending);
				}
				if (typeof res.setTimeout === 'function') res.setTimeout(0);
				ensurePollTimer();
				return undefined;
			}
			return send(404, 'text/plain', 'not found\n');
		} catch (e) {
			process.stderr.write(`board: ${e.message}\n`);
			return send(500, 'text/plain', 'internal error\n');
		}
	});

	server.on('close', () => {
		stopPollTimer();
		clearIdleTimer();
		pendingInitialClients.clear();
		if (registry) registry.close();
	});

	function close(cb) {
		stopPollTimer();
		clearIdleTimer();
		pendingInitialClients.clear();
		if (registry) registry.close();
		return server.close(cb);
	}

	return {
		server,
		registry,
		memoryReader,
		pollOnce,
		resetMemory,
		close,
		getLastAsk: () => lastAsk,
		getVisualsScopeResolves: () => visualsScopeResolves,
		setIdleTimer: (t) => { idleTimer = t; },
	};
}

export function serve(root, port, common, opts = {}) {
	if (!isValidPort(port)) throw new Error('board: port must be an integer between 1 and 65535');
	const realRoot = fs.realpathSync.native(root);
	const realCommon = common !== null && common !== undefined ? fs.realpathSync.native(common) : null;
	const ctrl = createBoardServer(root, { ...opts, common: realCommon });
	const { server } = ctrl;
	// A held port moves to the repo's own port, then to any free one (0); this repo's own server is never doubled.
	const spare = opts.exactPort ? [] : [fallbackPort(realRoot), 0].filter((p) => p !== port);
	// The port just tried is the one rechecked: a start that moved on must not look at the first port again, or two starts
	// can leave two servers.
	let tried = port;
	server.on('error', async (e) => {
		if (e.code === 'EADDRINUSE' && spare.length && !sameProjectHealth(await health(tried), realRoot, realCommon)) {
			tried = spare.shift();
			server.listen(tried, '127.0.0.1');
			return;
		}
		process.stderr.write(`board: cannot listen on 127.0.0.1:${tried}: ${e.code || e.message}; set another board.port or --port\n`);
		process.exitCode = 1;
	});
	server.once('listening', () => {
		const bound = server.address().port;
		const url = `http://127.0.0.1:${bound}/`;
		if (realCommon !== null && opts.writeState !== false) {
			const tmp = path.join(realCommon, `${STATE_FILE}.${process.pid}.tmp`);
			fs.writeFileSync(tmp, `${JSON.stringify({ pid: process.pid, port: bound, url, root: realRoot, commonDir: realCommon })}\n`);
			fs.renameSync(tmp, path.join(realCommon, STATE_FILE));
		}
		if (opts.silent !== true) process.stdout.write(`${DASHBOARD_TITLE}: ${url}\n`);
		// postCloseoutGraceMs: after the build closes out, the server stops once the page has sat unasked for that long.
		if (opts.disableIdleExit !== true) {
			const graceMs = Number.isFinite(boardConfig(root).postCloseoutGraceMs) ? boardConfig(root).postCloseoutGraceMs : DEFAULT_GRACE_MS;
			const timer = setInterval(() => {
				const runs = loopRuns(realCommon);
				if (!runs.everRan || !idleExitDue({ runOpen: runs.runId !== null, idleMs: Date.now() - ctrl.getLastAsk(), graceMs })) return;
				if (realCommon !== null) fs.rmSync(path.join(realCommon, STATE_FILE), { force: true });
				ctrl.close(() => process.exit(0));
				setTimeout(() => process.exit(0), 2000).unref();
			}, IDLE_CHECK_MS);
			timer.unref();
			ctrl.setIdleTimer(timer);
		}
	});
	server.listen(port, '127.0.0.1');
	return ctrl;
}

// Why an automatic start is held back, or null.
function autoHeld(root) {
	const env = process.env;
	if (env.CI || env.GITHUB_ACTIONS) return 'a CI run';
	if (env.NODE_TEST_CONTEXT) return 'a test run';
	if (env.KIT_NO_DASHBOARD === '1') return 'KIT_NO_DASHBOARD is set';
	if (boardConfig(root).autoStart === false) return 'board.autoStart is false';
	const lock = checkVisualLock(root);
	return lock.ok ? null : lock.reason;
}

function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

// This project's server, started via WMI on Windows (falling back to detached), accepted only after /api/health answers ok.
async function startServer(root, port, common, opts = {}) {
	let state = await running(root, common);
	if (state !== null) return { ...state, method: 'running' };
	fs.rmSync(path.join(common, STATE_FILE), { force: true });
	const method = startMethodOf(root);
	if (method === 'wmi') {
		const realRoot = realOrResolved(root);
		const realCommon = realOrResolved(common);
		const cfg = {
			execPath: realOrResolved(process.execPath),
			boardScript: realOrResolved(fileURLToPath(import.meta.url)),
			port,
			buildKey: opts.buildKey ?? 'default',
			repoRoot: realRoot,
			commonDir: realCommon,
		};
		const written = writeLaunchConfig(realCommon, cfg);
		if (written.ok) {
			const plan = wmiLaunchPlan({ configFile: written.file, platform: process.platform, env: process.env });
			if (plan !== null) {
				const r = spawnSync(plan.cmd, plan.args, { env: plan.env, cwd: path.dirname(process.execPath), windowsHide: true, timeout: 10000, encoding: 'utf8' });
				if (r.status === 0) {
					const wmiPid = Number(String(r.stdout || '').trim());
					for (let waited = 0; state === null && waited < 3500; waited += 100) {
						await new Promise((resolve) => setTimeout(resolve, 100));
						state = await running(root, common);
						if (state === null && Number.isInteger(wmiPid) && wmiPid > 0 && waited >= 200 && !pidAlive(wmiPid)) break;
					}
					if (state !== null) return { ...state, method: 'wmi' };
				}
			}
		}
	}
	spawn(process.execPath, [fileURLToPath(import.meta.url), 'ui', '--root', root, '--port', String(port)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
	for (let waited = 0; state === null && waited < START_WAIT_MS; waited += 100) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		state = await running(root, common);
	}
	if (state === null) {
		process.stderr.write(`board: no server answered on port ${port}; another project may hold it\n`);
		return null;
	}
	return { ...state, method: 'detached' };
}

async function openDashboard(root, port, key) {
	if (process.env.KIT_NO_DASHBOARD === '1') {
		process.stdout.write('board: not started: KIT_NO_DASHBOARD is set\n');
		return 0;
	}
	const lock = checkVisualLock(root);
	const common = commonDirOf(root);
	if (!lock.ok || common === null) {
		process.stderr.write(`board: ${lock.ok ? 'the root is not a git repository' : lock.reason}\n`);
		return 1;
	}
	let state = await startServer(root, port, common, { buildKey: key });
	if (state === null) {
		emitDashboardShadow(common, { buildKey: key, event: 'open', method: 'failed', alive60: false, hookFault: true });
		return 1;
	}
	const probed = await health(state.port);
	if (!probed || probed.ok !== true) {
		state = await startServer(root, port, common, { buildKey: key });
		if (state === null || !(await health(state.port))?.ok) {
			emitDashboardShadow(common, { buildKey: key, event: 'open', method: 'failed', alive60: false, hookFault: true });
			return 1;
		}
	}
	if (!hasBuildStage(common, key)) {
		await emitBuildStageBestEffort(common, { kind: 'build-stage', buildKey: key, stage: 'S0', src: 'open', detail: 'dashboard open' });
	}
	if (dashboardSurface(root) !== 't3' && boardConfig(root).autoOpenBrowser !== false) {
		await openBrowser(state.url);
	}
	emitDashboardShadow(common, { buildKey: key, event: 'open', method: state.method || 'running' });
	process.stdout.write(`${state.url}\n`);
	return 0;
}

async function ensure(root, port, { auto, open }) {
	const held = auto ? autoHeld(root) : null;
	if (held !== null) {
		process.stdout.write(`board: not started: ${held}\n`);
		return 0;
	}
	const lock = checkVisualLock(root);
	const common = commonDirOf(root);
	if (!lock.ok || common === null) {
		process.stderr.write(`board: ${lock.ok ? 'the root is not a git repository' : lock.reason}\n`);
		return 1;
	}
	const state = await startServer(root, port, common);
	if (state === null) {
		emitDashboardShadow(common, { buildKey: 'default', event: 'ensure', method: 'failed', alive60: false, hookFault: true });
		return 1;
	}
	emitDashboardShadow(common, { buildKey: 'default', event: 'ensure', method: state.method || 'running' });
	process.stdout.write(`${state.url}\n`);
	if (open) await openBrowser(state.url);
	else if (auto) autoOpen(root, common, state.url);
	return 0;
}

// Wave 0 of a build: no loop run and no terminal are asked for. The browser opens by itself once per build key, never
// after a dismissal, never for surface "t3" (T3 Code opens its Preview from the event) or board.autoOpenBrowser false.
async function ensureWave0(root, port, key, { open, reopen }) {
	const skip = (why) => {
		process.stdout.write(`board: not started: ${why}\n`);
		return 0;
	};
	if (process.env.KIT_NO_DASHBOARD === '1') return skip('KIT_NO_DASHBOARD is set');
	if (boardConfig(root).autoStart === false) return skip('board.autoStart is false');
	const lock = checkVisualLock(root);
	if (!lock.ok) return skip(lock.reason);
	const common = commonDirOf(root);
	if (common === null) return skip('the root is not a git repository');
	const state = await startServer(root, port, common, { buildKey: key });
	if (state === null) {
		emitDashboardShadow(common, { buildKey: key, event: 'wave0', method: 'failed', alive60: false, hookFault: true });
		return 1;
	}
	if (!hasBuildStage(common, key)) {
		await emitBuildStageBestEffort(common, { kind: 'build-stage', buildKey: key, stage: 'S0', src: 'wave0', detail: 'wave0 ensure' });
	}
	const surfaceProbe = probeDashboardSurface(root, { url: state.url, env: process.env, platform: process.platform });
	const surface = surfaceProbe.configured;
	let entry = updateBuild(root, key, (e) => {
		if (reopen) { e.openedAt = null; e.dismissedAt = null; }
		Object.assign(e, { port: state.port, pid: state.pid, surface });
	});
	const head = headShaOf(root);
	if (reopen) updateSharedBuild(common, key, (e) => { e.openedAt = null; e.openReason = null; e.dismissedAt = null; if (!e.anchor && head) e.anchor = head; });
	const shared = readSharedBuilds(common).builds[key] || null;
	// Why the page is not opened by this start, or '' when it is tried. The latch is shared by every worktree of the repo
	// (<git common>/kit-dashboard-builds.json), so one build opens one page. A state that cannot be written opens nothing by
	// itself, or the page would come back on every wave.
	let openReason = '';
	if (!open) {
		if (surfaceProbe.resolved === 't3') openReason = 'surface_t3';
		else if (boardConfig(root).autoOpenBrowser === false) openReason = 'auto_open_off';
		else if (entry === null) openReason = 'state_unwritable';
		else if (entry.dismissedAt || shared?.dismissedAt) openReason = 'dismissed';
		else if (entry.openedAt || shared?.openedAt) openReason = 'already_opened';
	}
	if (openReason === '') {
		// The claim is made under the lock before the browser starts, and given back when the start fails.
		const claim = open ? { claimed: true, reason: '' } : claimOpen(common, key, 'auto', { anchor: head });
		if (!claim.claimed) openReason = claim.reason;
		else {
			const flagClaim = open ? claimOpen(common, key, 'flag', { anchor: head }) : null;
			const tried = await tryOpen(state.url);
			if (tried.ok) {
				entry = updateBuild(root, key, (e) => { e.openedAt = new Date().toISOString(); }) || entry;
				openReason = open ? 'opened_flag' : 'opened_auto';
			} else {
				if (!open || flagClaim?.claimed) releaseOpen(common, key);
				openReason = tried.reason;
			}
		}
	}
	const nowShared = readSharedBuilds(common).builds[key] || null;
	emitDashboardShadow(common, { buildKey: key, event: 'wave0', method: state.method || 'running' });
	process.stdout.write(`${state.url}\n`);
	process.stdout.write(`${JSON.stringify({ event: 'dashboard_ready', url: state.url, buildKey: key, method: state.method, dismissed: Boolean(entry?.dismissedAt || nowShared?.dismissedAt), opened: Boolean(entry?.openedAt || nowShared?.openedAt), openReason, dashboardSurface: surfaceProbe.resolved, iframeProbe: surfaceProbe })}\n`);
	return 0;
}

// The commit HEAD is at, as a 40-hex sha, or null.
function headShaOf(root) {
	const r = safeSpawn.gitRead(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { encoding: 'utf8' });
	const sha = r.status === 0 ? r.stdout.trim() : '';
	return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

// mark-opened and dismiss record what the surface did with this build's page.
function record(root, key, cmd) {
	const field = cmd === 'dismiss' ? 'dismissedAt' : 'openedAt';
	if (updateBuild(root, key, (e) => { e[field] = new Date().toISOString(); }) === null) {
		process.stderr.write(`board: ${BUILD_STATE.join('/')} cannot be written (a link, not a plain file, or a held lock)\n`);
		return 1;
	}
	// The same fact goes to the file every worktree shares; a build another worktree opened or dismissed stays so here.
	const common = commonDirOf(root);
	if (common !== null) updateSharedBuild(common, key, (e) => { e[field] = new Date().toISOString(); if (field === 'openedAt' && !e.openReason) e.openReason = 'marked'; });
	process.stdout.write(`board: ${cmd} recorded for ${key}\n`);
	return 0;
}

// A kickoff start opens the page once per run; in T3 Code the Preview pane or a Project Script shows it instead.
function autoOpen(root, common, url) {
	const runId = loopRuns(common).runId;
	const openedRunId = jsonAt(path.join(common, OPENED_FILE))?.openedRunId ?? null;
	const d = openDecision({ autoOpenBrowser: boardConfig(root).autoOpenBrowser, env: process.env, isTTY: Boolean(process.stdout.isTTY), runId, openedRunId });
	if (!d.open) {
		process.stderr.write(`board: browser not opened: ${d.reason}. In T3 Code, open ${url} in Preview or add a Project Script that runs board.mjs ensure.\n`);
		return;
	}
	try { fs.writeFileSync(path.join(common, OPENED_FILE), `${JSON.stringify({ openedRunId: runId })}\n`); } catch { return; }
	openBrowser(url);
}

async function stop(root) {
	const common = commonDirOf(root);
	if (common === null) return 0;
	// A recorded process that no longer answers as this project is never signalled: its number may be another's now.
	const state = await running(root, common);
	if (state !== null) process.kill(state.pid);
	fs.rmSync(path.join(common, STATE_FILE), { force: true });
	process.stdout.write(state === null ? 'board: no server was running\n' : 'board: stopped\n');
	return 0;
}

function main(argv) {
	const [cmd, ...rest] = argv;
	const flags = new Set();
	let root = '.';
	let port = null;
	let buildKey = null;
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === '--root' && rest[i + 1] !== undefined) root = rest[++i];
		else if (rest[i] === '--build-key' && rest[i + 1] !== undefined) buildKey = rest[++i];
		else if (rest[i] === '--port' && rest[i + 1] !== undefined) {
			const val = rest[++i];
			if (/^\d{1,5}$/.test(val) && isValidPort(Number(val))) port = Number(val);
			else flags.add('bad-port');
		}
		else if (['--json', '--csv', '--auto', '--wave0', '--open', '--reopen'].includes(rest[i])) flags.add(rest[i]);
		else flags.add('unknown');
	}
	if (flags.has('bad-port')) {
		process.stderr.write('board: port must be an integer between 1 and 65535\n');
		return 2;
	}
	const records = ['mark-opened', 'dismiss'].includes(cmd);
	const wave0 = flags.has('--wave0') || flags.has('--reopen');
	const needsKey = records || wave0 || cmd === 'open';
	if (!['summary', 'report', 'ensure', 'open', 'stop', 'ui', 'mark-opened', 'dismiss', 'memory:reset'].includes(cmd) || flags.has('unknown') || (needsKey && buildKey === null)) {
		process.stderr.write('usage: node user/kit-tools/board.mjs summary | report [--json | --csv] | ensure [--auto | --wave0 --build-key <id>] [--open] [--reopen] | open --build-key <id> | mark-opened --build-key <id> | dismiss --build-key <id> | memory:reset | stop | ui  [--root <dir>] [--port <n>]\n');
		return 2;
	}
	if (buildKey !== null && !isValidBuildKey(buildKey)) {
		process.stderr.write('board: --build-key takes 1 to 64 of letters, digits, ".", "_" and "-"\n');
		return 2;
	}
	root = path.resolve(root);
	if (cmd === 'memory:reset') {
		const res = resetMemoryFeed(null, { common: commonDirOf(root), truncate: true });
		process.stdout.write(`${JSON.stringify(res)}\n`);
		return res.ok ? 0 : 1;
	}
	if (records) return record(root, buildKey, cmd);
	const rawPort = port !== null ? port : boardConfig(root).port;
	if (rawPort !== undefined && !isValidPort(rawPort)) {
		process.stderr.write('board: port must be an integer between 1 and 65535\n');
		return 2;
	}
	port = rawPort ?? DEFAULT_PORT;
	const shows = { open: flags.has('--open'), reopen: flags.has('--reopen') };
	if (cmd === 'ensure') return wave0 ? ensureWave0(root, port, buildKey, shows) : ensure(root, port, { auto: flags.has('--auto'), open: shows.open });
	if (cmd === 'open') return openDashboard(root, port, buildKey);
	if (cmd === 'stop') return stop(root);
	if (cmd === 'ui') {
		const lock = checkVisualLock(root);
		if (!lock.ok) {
			process.stderr.write(`board: ${lock.reason}\n`);
			return 1;
		}
		serve(root, port, commonDirOf(root));
		return 0;
	}
	const summary = buildSummary(root);
	if (flags.has('--json')) process.stdout.write(`${JSON.stringify(summary)}\n`);
	else if (flags.has('--csv')) process.stdout.write(renderCsv(summary));
	else process.stdout.write(`${DASHBOARD_TITLE}: ${summary.runs.length} build(s), ${summary.counts.findings} finding(s), ${summary.counts.asks} ask(s), ${summary.drift.expandedCount} file(s) added to the plan, ${summary.needsYou.length} needing you\n`);
	return 0;
}

const ranDirectly = () => {
	try { return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (ranDirectly()) {
	Promise.resolve(main(process.argv.slice(2))).then((code) => { if (code) process.exitCode = code; });
}
