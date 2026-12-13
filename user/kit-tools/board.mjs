#!/usr/bin/env node
// Build 6 U4: the Build Dashboard. It reads docs/ledger/{runs,findings,list-moves,asks}.jsonl and the fence-expand rows
// of <git common>/kit-events.jsonl, and nothing else. A server starts only behind the visual lock, and only on 127.0.0.1.
//   node user/kit-tools/board.mjs summary | report [--json | --csv] | ensure [--auto] | stop | ui  [--root <dir>] [--port <n>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import safeSpawn from './safe-spawn.cjs';
import { LEDGER_FILES, readLedger } from './ledger.mjs';
import { fenceExpandSummary } from './plan-drift.mjs';

export const DASHBOARD_TITLE = 'Build Dashboard';
export const FORBIDDEN_TELEMETRY_FILES = Object.freeze(['triage-spans.jsonl', 'b5b-shadow.jsonl']);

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
	try {
		const common = commonDirOf(root);
		if (common !== null) {
			const { plannedCount, expandedCount, expandedFiles } = fenceExpandSummary(common);
			drift = { plannedCount, expandedCount, expandedFiles };
		}
	} catch (e) {
		needsYou.push(e.message);
	}
	const total = (rows) => rows.reduce((n, r) => n + (Number.isInteger(r.count) ? r.count : 1), 0);
	const simple = config.viewMode === 'simple' || (config.viewMode !== 'developer' && !kit);
	return {
		title: DASHBOARD_TITLE,
		view: simple ? 'simple' : 'developer',
		streakTarget: config.cleanRunStreakTarget ?? DEFAULT_STREAK_TARGET,
		runs,
		latest: runs.length ? runs[runs.length - 1] : null,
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
	const both = (dev, simple) => `<span class="dev">${dev}</span><span class="simple">${simple}</span>`;
	const card = (label, value, note) => `<section class="card"><h2>${label}</h2><p class="big">${esc(value)}</p><p class="note">${esc(note)}</p></section>`;
	const pill = (label, value) => `<li>${label}: <b>${esc(value)}</b></li>`;
	const spent = summary.latest ? `$${((latest.apiUsd || 0) + (latest.subEqUsd || 0)).toFixed(2)}` : 'not measured';
	const clean = summary.latest ? (latest.cleanRun ? 'clean' : 'not clean') : 'no build yet';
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
<header><h1>${DASHBOARD_TITLE}</h1><span class="note">${esc(latest.build ?? 'no build yet')}</span><span><button type="button" data-set="simple">Simple</button> | <button type="button" data-set="developer">Dev</button></span></header>
<section class="box needs"><h2>Needs you</h2>${needs}</section>
<div class="cards">
${card(both('Accuracy', 'Quality'), clean, `Clean-run streak ${latest.streak ?? 0} of ${summary.streakTarget}`)}
${card('Time', 'not measured', 'elapsed against plan')}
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

// Opens the page in the default browser with no shell: the address is this server's own loopback URL, and the command
// and its arguments go to execFile as separate words.
function openBrowser(url) {
	if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/$/.test(url)) return;
	const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
	try { execFile(cmd, args, { windowsHide: true }, () => {}).unref(); } catch { /* no browser to open: the URL is printed */ }
}

// The recorded server of this project, when it still answers as this project with the recorded process.
async function running(root, common) {
	const state = jsonAt(path.join(common, STATE_FILE));
	if (!state || !Number.isInteger(state.port) || !Number.isInteger(state.pid)) return null;
	const reply = await health(state.port);
	return reply && reply.ok === true && reply.root === fs.realpathSync.native(root) && reply.pid === state.pid ? state : null;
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
			if (req.url === '/api/health') return send(200, 'application/json', JSON.stringify({ ok: true, root: realRoot, pid: process.pid }));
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
	server.on('error', async (e) => {
		if (e.code === 'EADDRINUSE' && spare.length && (await health(port))?.root !== realRoot) {
			server.listen(spare.shift(), '127.0.0.1');
			return;
		}
		process.stderr.write(`board: cannot listen on 127.0.0.1:${port}: ${e.code || e.message}; set another board.port or --port\n`);
		process.exitCode = 1;
	});
	server.once('listening', () => {
		const bound = server.address().port;
		const url = `http://127.0.0.1:${bound}/`;
		if (common !== null) {
			const tmp = path.join(common, `${STATE_FILE}.${process.pid}.tmp`);
			fs.writeFileSync(tmp, `${JSON.stringify({ pid: process.pid, port: bound, url, root: realRoot })}\n`);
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

async function ensure(root, port, auto) {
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
	let state = await running(root, common);
	if (state === null) {
		fs.rmSync(path.join(common, STATE_FILE), { force: true });
		spawn(process.execPath, [fileURLToPath(import.meta.url), 'ui', '--root', root, '--port', String(port)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
		for (let waited = 0; state === null && waited < START_WAIT_MS; waited += 100) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			state = await running(root, common);
		}
	}
	if (state === null) {
		process.stderr.write(`board: no server answered on port ${port}; another project may hold it\n`);
		return 1;
	}
	process.stdout.write(`${state.url}\n`);
	if (auto) autoOpen(root, common, state.url);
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
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === '--root' && rest[i + 1] !== undefined) root = rest[++i];
		else if (rest[i] === '--port' && rest[i + 1] !== undefined) {
			const val = rest[++i];
			if (/^\d{1,5}$/.test(val) && isValidPort(Number(val))) port = Number(val);
			else flags.add('bad-port');
		}
		else if (['--json', '--csv', '--auto'].includes(rest[i])) flags.add(rest[i]);
		else flags.add('unknown');
	}
	if (flags.has('bad-port')) {
		process.stderr.write('board: port must be an integer between 1 and 65535\n');
		return 2;
	}
	if (!['summary', 'report', 'ensure', 'stop', 'ui'].includes(cmd) || flags.has('unknown')) {
		process.stderr.write('usage: node user/kit-tools/board.mjs summary | report [--json | --csv] | ensure [--auto] | stop | ui  [--root <dir>] [--port <n>]\n');
		return 2;
	}
	root = path.resolve(root);
	const rawPort = port !== null ? port : boardConfig(root).port;
	if (rawPort !== undefined && !isValidPort(rawPort)) {
		process.stderr.write('board: port must be an integer between 1 and 65535\n');
		return 2;
	}
	port = rawPort ?? DEFAULT_PORT;
	if (cmd === 'ensure') return ensure(root, port, flags.has('--auto'));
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
