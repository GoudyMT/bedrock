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

export const DASHBOARD_TITLE = 'Build Dashboard';
export const FORBIDDEN_TELEMETRY_FILES = Object.freeze(['triage-spans.jsonl', 'b5b-shadow.jsonl']);
export const BUILD_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const LAUNCH_CONFIG_FILE = 'board-launch-config.json';
export const LAUNCH_CONFIG_MAX_BYTES = 2048;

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
		const mod = await import('./event-log.mjs');
		if (typeof mod.appendEventBestEffort === 'function') return mod.appendEventBestEffort(common, row);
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
	const inlineScript = "\nfor (const b of document.querySelectorAll('button[data-set]')) b.addEventListener('click', () => { document.body.dataset.view = b.dataset.set; });\n";
	const scriptHash = crypto.createHash('sha256').update(inlineScript, 'utf8').digest('base64');
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'">
<title>${DASHBOARD_TITLE}</title>
<style>
:root { color-scheme: dark; --bg: #0f1216; --panel: #181d24; --text: #e6e9ee; --muted: #9aa4b2; --line: #2a313b; }
body { margin: 0; padding: 16px; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, sans-serif; }
header, .cards, .pills { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
.card, .box { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin: 6px 0; }
.card { flex: 1 1 180px; }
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
<script>${inlineScript}</script>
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
export function dashboardSurface(root) {
	const value = jsonAt(path.join(root, 'kit.config.json'))?.dashboardSurface;
	return value === 't3' || value === 'os' ? value : 'auto';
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

function serve(root, port, common) {
	if (!isValidPort(port)) throw new Error('board: port must be an integer between 1 and 65535');
	const realRoot = fs.realpathSync.native(root);
	const realCommon = common !== null ? fs.realpathSync.native(common) : null;
	let lastAsk = Date.now();
	const server = http.createServer((req, res) => {
		lastAsk = Date.now();
		const send = (status, type, body) => {
			res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
			res.end(body);
		};
		const bound = server.address().port;
		// Another host name that resolves here (DNS rebinding) is refused.
		if (![`127.0.0.1:${bound}`, `localhost:${bound}`].includes(req.headers.host)) return send(403, 'text/plain', 'forbidden\n');
		if (req.method !== 'GET') return send(405, 'text/plain', 'read only\n');
		try {
			if (req.url === '/api/health') return send(200, 'application/json', JSON.stringify({ ok: true, root: realRoot, commonDir: realCommon, pid: process.pid }));
			if (req.url === '/') return send(200, 'text/html', renderHtml(buildSummary(root)));
			if (req.url === '/report.csv') return send(200, 'text/csv', renderCsv(buildSummary(root)));
			return send(404, 'text/plain', 'not found\n');
		} catch (e) {
			process.stderr.write(`board: ${e.message}\n`);
			return send(500, 'text/plain', 'internal error\n');
		}
	});
	// A held port moves to the repo's own port, then to any free one (0); this repo's own server is never doubled.
	const spare = [fallbackPort(realRoot), 0].filter((p) => p !== port);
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
		if (common !== null) {
			const tmp = path.join(common, `${STATE_FILE}.${process.pid}.tmp`);
			fs.writeFileSync(tmp, `${JSON.stringify({ pid: process.pid, port: bound, url, root: realRoot, commonDir: realCommon })}\n`);
			fs.renameSync(tmp, path.join(common, STATE_FILE));
		}
		process.stdout.write(`${DASHBOARD_TITLE}: ${url}\n`);
		// postCloseoutGraceMs: after the build closes out, the server stops once the page has sat unasked for that long.
		const graceMs = Number.isFinite(boardConfig(root).postCloseoutGraceMs) ? boardConfig(root).postCloseoutGraceMs : DEFAULT_GRACE_MS;
		setInterval(() => {
			const runs = loopRuns(common);
			if (!runs.everRan || !idleExitDue({ runOpen: runs.runId !== null, idleMs: Date.now() - lastAsk, graceMs })) return;
			if (common !== null) fs.rmSync(path.join(common, STATE_FILE), { force: true });
			server.close(() => process.exit(0));
			setTimeout(() => process.exit(0), 2000).unref();
		}, IDLE_CHECK_MS).unref();
	});
	server.listen(port, '127.0.0.1');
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
	const surface = dashboardSurface(root);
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
		if (surface === 't3') openReason = 'surface_t3';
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
	process.stdout.write(`${JSON.stringify({ event: 'dashboard_ready', url: state.url, buildKey: key, method: state.method, dismissed: Boolean(entry?.dismissedAt || nowShared?.dismissedAt), opened: Boolean(entry?.openedAt || nowShared?.openedAt), openReason })}\n`);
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
	if (!['summary', 'report', 'ensure', 'open', 'stop', 'ui', 'mark-opened', 'dismiss'].includes(cmd) || flags.has('unknown') || (needsKey && buildKey === null)) {
		process.stderr.write('usage: node user/kit-tools/board.mjs summary | report [--json | --csv] | ensure [--auto | --wave0 --build-key <id>] [--open] [--reopen] | open --build-key <id> | mark-opened --build-key <id> | dismiss --build-key <id> | stop | ui  [--root <dir>] [--port <n>]\n');
		return 2;
	}
	if (buildKey !== null && !isValidBuildKey(buildKey)) {
		process.stderr.write('board: --build-key takes 1 to 64 of letters, digits, ".", "_" and "-"\n');
		return 2;
	}
	root = path.resolve(root);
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
