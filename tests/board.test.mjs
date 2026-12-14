// Build 6 U4: the Build Dashboard reads the committed ledgers only, behind the visual lock.
//
// Contract pinned here (user/kit-tools/board.mjs):
//   exports DASHBOARD_TITLE, FORBIDDEN_TELEMETRY_FILES, checkVisualLock(root, opts) -> { ok }, csvCell(value),
//   streamCount(file, { root, kind }) -> number (throws when it refuses), buildSummary(root, opts),
//   renderCsv(summary), renderHtml(summary, opts).
//   A kit source checkout (opts.isKitRepo true) unlocks from its own kit.config.json board block plus a spec file
//   whose real path stays inside the root.
//   buildSummary reads docs/ledger/{runs,findings,list-moves,asks}.jsonl and the fence-expand rows of
//   <git common>/kit-events.jsonl, and nothing else; summary.drift holds { expandedCount, expandedFiles }.
//   streamCount sums each row's count (1 when it has none). The CSV carries the runs rows; csvCell prefixes a
//   formula-like cell with a single quote. The page is dark (color-scheme: dark), escaped, and holds the title, the
//   Needs you box, the four cards, the four pills, planned against expanded files and the Simple | Dev switch.
//   CLI: summary | report [--json | --csv] | ensure | stop | ui, each with [--root <dir>]; ui needs the lock, and
//   ensure --auto starts nothing under CI or a test run.
// Lines written verbatim in board.mjs (planted bugs target them):
//   export const FORBIDDEN_TELEMETRY_FILES = Object.freeze(['triage-spans.jsonl', 'b5b-shadow.jsonl']);
//   const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
//   if (board.visualLockApproved !== true) return { ok: false, reason: 'the visual lock is not approved' };
//   const FORMULA_LEAD = /^[\s|=+\-@]/;
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOARD = path.join(SRC, 'user', 'kit-tools', 'board.mjs');
const DRIFT = path.join(SRC, 'user', 'kit-tools', 'plan-drift.mjs');
const SPEC = 'docs/plans/build-dashboard/LOCK-WRITEUP.md';
const TS = '2026-12-08T00:00:00Z';
const MARK = 'SHADOWMARKER';

const load = async (file) => {
	assert.ok(fs.existsSync(file), `${path.relative(SRC, file)} is missing`);
	return import(pathToFileURL(file).href);
};
const git = (dir, ...a) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
};
const write = (root, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
};
const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const config = (board = {}) => JSON.stringify({ board: { visualLockApproved: true, visualSpecRef: SPEC, viewMode: 'auto', autoStart: true, port: 4718, ...board } });

// A small project: an approved lock, the four ledgers, one widened file, and two shadow files that must never show.
function project(build) {
	const root = kitTemp.makeTemp('board-');
	git(root, 'init', '-q', '-b', 'main');
	write(root, 'kit.config.json', config());
	write(root, SPEC, '# locked\n');
	write(root, 'docs/ledger/runs.jsonl', jsonl([{
		ver: '2.0.0', build, ts: TS, evRef: 'EVT-0001', cleanRun: true, cleanChecksTotal: 9, streak: 1, repN: 0, repUsd: 0, repPct: 0, hookP50: 1, hookP95: 2,
		contractFaults: 0, stage: 'closeout', kneeMaxPct: 40, airbags: 0, handoffs: 1, singleFamilyRoots: 0, redRejectedFp: 0, add: 10, del: 2, codeAdd: 6, testAdd: 4,
		auth: 'sub', apiUsd: 0, subEqUsd: 1.5, tokTurn: 1000, callTurn: 3, shChars: 200, subHitPct: 90, subCwTok: 100, exp: 1, l4: null,
	}]));
	const finding = (id, count) => ({ id, build: 'B6', ts: TS, evRef: 'EVT-0001', stage: 'sweep', severity: 'high', family: 'anthropic', seat: 'reviewer-1', verdict: 'confirmed', rootId: id, singleFamily: false, count });
	write(root, 'docs/ledger/findings.jsonl', jsonl([finding('F-1', 3), finding('F-2', 2)]));
	write(root, 'docs/ledger/list-moves.jsonl', '');
	write(root, 'docs/ledger/asks.jsonl', '');
	const expand = { kind: 'fence-expand', at: TS, unit: 'U4', role: 'builder', file: 'src/widened.mjs', reason: 'needed', evRef: 'EVT-0001' };
	write(root, '.git/kit-events.jsonl', jsonl([expand]));
	for (const rel of ['.git/triage-spans.jsonl', '.git/b5b-shadow.jsonl', 'docs/ledger/triage-spans.jsonl', 'docs/ledger/b5b-shadow.jsonl']) {
		write(root, rel, jsonl([{ ...expand, file: `${MARK}.mjs`, build: MARK, evRef: MARK, count: 50 }]));
	}
	return root;
}
const cli = (root, args, env = {}) => spawnSync(process.execPath, [BOARD, ...args, '--root', root], { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, ...env } });

// why: catches a dashboard that opens without sign-off, reads shadow telemetry or follows a link out of the project
// planted: {"file":"user/kit-tools/board.mjs","was":"export const FORBIDDEN_TELEMETRY_FILES = Object.freeze(['triage-spans.jsonl', 'b5b-shadow.jsonl']);","to":"export const FORBIDDEN_TELEMETRY_FILES = Object.freeze([]);"}
// planted: {"file":"user/kit-tools/board.mjs","was":"const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);","to":"const inside = true;"}
// planted: {"file":"user/kit-tools/board.mjs","was":"if (board.visualLockApproved !== true) return { ok: false, reason: 'the visual lock is not approved' };","to":"if (false) return { ok: false, reason: 'the visual lock is not approved' };"}
test('U4 K389 K390b board.mjs renders VISUAL-LOCK CSV/HTML with realpath containment excluding shadow telemetry files -> U4-S6', { windows: 'also' }, async () => {
	const mod = await load(BOARD);
	for (const name of ['checkVisualLock', 'csvCell', 'streamCount', 'buildSummary', 'renderCsv', 'renderHtml']) assert.equal(typeof mod[name], 'function', `board.mjs exports ${name}`);
	assert.equal(mod.DASHBOARD_TITLE, 'Build Dashboard');
	assert.deepEqual([...mod.FORBIDDEN_TELEMETRY_FILES], ['triage-spans.jsonl', 'b5b-shadow.jsonl']);
	assert.ok(Object.isFrozen(mod.FORBIDDEN_TELEMETRY_FILES));

	const root = project('B6<x-evil>');
	const kit = { isKitRepo: true };
	const locked = () => mod.checkVisualLock(root, kit).ok;
	assert.equal(locked(), true);
	const outside = kitTemp.makeTemp('board-outside-');
	write(outside, 'LOCK-WRITEUP.md', '# elsewhere\n');
	write(root, 'kit.config.json', config({ visualLockApproved: false }));
	assert.equal(locked(), false, 'an unapproved lock passed');
	const refused = cli(root, ['ui']);
	assert.ok(refused.status !== null && refused.status !== 0, 'ui started without the visual lock');
	assert.match(refused.stdout + refused.stderr, /visual[ -]?lock/i);
	for (const visualSpecRef of ['docs/plans/build-dashboard/MISSING.md', path.relative(root, path.join(outside, 'LOCK-WRITEUP.md')), path.join(outside, 'LOCK-WRITEUP.md')]) {
		write(root, 'kit.config.json', config({ visualSpecRef }));
		assert.equal(locked(), false, `visualSpecRef ${visualSpecRef} passed`);
	}
	write(root, 'kit.config.json', config());
	assert.equal(locked(), true);

	const findings = path.join(root, 'docs', 'ledger', 'findings.jsonl');
	assert.equal(mod.streamCount(findings, { root, kind: 'findings' }), 5);
	for (const name of mod.FORBIDDEN_TELEMETRY_FILES) assert.throws(() => mod.streamCount(path.join(root, 'docs', 'ledger', name), { root, kind: 'findings' }), new RegExp(name.replace('.', '\\.')));
	fs.copyFileSync(findings, path.join(outside, 'findings.jsonl'));
	assert.throws(() => mod.streamCount(path.join(outside, 'findings.jsonl'), { root, kind: 'findings' }), /outside|contain|root/i);

	const summary = mod.buildSummary(root);
	assert.equal(summary.drift.expandedCount, 1);
	assert.deepEqual([...summary.drift.expandedFiles], ['src/widened.mjs']);
	const html = mod.renderHtml(summary);
	const csv = mod.renderCsv(summary);
	for (const [what, text] of [['summary', JSON.stringify(summary)], ['html', html], ['csv', csv]]) assert.ok(!text.includes(MARK), `the ${what} read a shadow file`);
	assert.match(html, /<title>[^<]*Build Dashboard[^<]*<\/title>/);
	for (const label of ['Needs you', 'Accuracy', 'Time', 'Cost', 'Drift', 'Unplanned stops', 'Idle re-read waste', 'Busy shared slots', 'Asks the rules required', 'Simple', 'Dev']) assert.ok(html.includes(label), `the page lacks ${label}`);
	assert.match(html, /color-scheme:\s*dark/);
	assert.match(html, /planned/i);
	assert.match(html, /expanded/i);
	assert.ok(!html.includes('<x-evil>'), 'a ledger value reached the page unescaped');
	assert.ok(html.includes('&lt;x-evil&gt;'), 'the build name is not shown');
	assert.ok(csv.includes('B6<x-evil>'), 'the CSV lacks the runs row');

	const json = cli(root, ['report', '--json']);
	assert.equal(json.status, 0, json.stderr);
	assert.equal(JSON.parse(json.stdout).drift.expandedCount, 1);
	const printed = cli(root, ['report', '--csv']);
	assert.equal(printed.status, 0, printed.stderr);
	assert.equal(printed.stdout.replace(/\r\n/g, '\n').trim(), csv.replace(/\r\n/g, '\n').trim());
	const auto = cli(root, ['ensure', '--auto'], { CI: 'true' });
	assert.equal(auto.status, 0, auto.stderr);
	assert.ok(!fs.existsSync(path.join(root, '.git', 'kit-dashboard.json')), 'ensure --auto started a server under CI');

	// A junction (a symlink elsewhere) that leads out of the project holds nothing the dashboard may trust.
	const specDir = path.dirname(path.join(root, SPEC));
	fs.rmSync(specDir, { recursive: true });
	fs.symlinkSync(outside, specDir, 'junction');
	assert.equal(locked(), false, 'a linked spec folder passed the lock');
	fs.symlinkSync(outside, path.join(root, 'docs', 'linked'), 'junction');
	assert.throws(() => mod.streamCount(path.join(root, 'docs', 'linked', 'findings.jsonl'), { root, kind: 'findings' }), /outside|contain|root/i);
});

// why: catches a spreadsheet formula in an exported cell, and a git option passed in as a base ref
// planted: {"file":"user/kit-tools/board.mjs","was":"const FORMULA_LEAD = /^[\\s|=+\\-@]/;","to":"const FORMULA_LEAD = /^[=]/;"}
// planted: {"file":"user/kit-tools/plan-drift.mjs","was":"|| ref.startsWith('-')) throw new Error(","to":") throw new Error("}
test('U4 bypass: board.mjs neutralizes formula CSV cells and plan-drift rejects dash-prefixed baseRef arguments -> U4-S6', async () => {
	const mod = await load(BOARD);
	const drift = await load(DRIFT);
	assert.equal(typeof mod.csvCell, 'function', 'board.mjs exports csvCell');
	assert.equal(typeof drift.numstatSummary, 'function', 'plan-drift.mjs exports numstatSummary');

	const bare = (cell) => String(cell).replace(/^"([\s\S]*)"$/, '$1');
	for (const value of ['=1+1', '+1', '-1+1', '@sum(a)', '|calc', ' =1', '\t=1', '\r=1', '\n=1']) {
		assert.ok(bare(mod.csvCell(value)).startsWith("'"), `${JSON.stringify(value)} stayed a formula: ${JSON.stringify(mod.csvCell(value))}`);
	}
	assert.equal(mod.csvCell('plain'), 'plain');
	assert.equal(mod.csvCell(5), '5');
	assert.equal(mod.csvCell('a,b'), '"a,b"');
	assert.equal(mod.csvCell('say "hi"'), '"say ""hi"""');
	const csv = mod.renderCsv(mod.buildSummary(project('=cmd(1)')));
	assert.ok(csv.includes("'=cmd(1)"), 'the ledger formula was not neutralized in the CSV');
	assert.doesNotMatch(csv, /(^|,)"?=cmd/m);

	const root = project('B6');
	write(root, 'a.txt', 'one\n');
	git(root, 'add', 'a.txt');
	git(root, 'commit', '-qm', 'one');
	const planted = path.join(root, 'written-by-git.txt');
	const option = `--output=${planted}`;
	assert.throws(() => drift.numstatSummary(root, option), /does not start with a dash/);
	assert.throws(() => drift.numstatSummary(root, 'HEAD', option), /does not start with a dash/);
	const ran = spawnSync(process.execPath, [DRIFT, option, '--root', root], { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true });
	assert.equal(ran.status, 2, ran.stdout + ran.stderr);
	assert.ok(!fs.existsSync(planted), 'git wrote a file from a base ref');
});

// why: catches a consumer repo self-approving via kit.config.json or .kit/visual-lock-approved.json, and a non-numeric port binding a pipe path
test('U4 R1-F1 R1-F7 board.mjs enforces Trap 3 out-of-repo visual lock and rejects non-numeric port config', async () => {
	const mod = await load(BOARD);
	const homeDir = kitTemp.makeTemp('board-home-');
	const consumer = kitTemp.makeTemp('board-consumer-');
	git(consumer, 'init', '-q', '-b', 'main');
	write(consumer, 'README.md', '# consumer\n');
	write(consumer, 'kit.config.json', JSON.stringify({ board: { visualLockApproved: true, visualSpecRef: 'README.md', viewMode: 'auto' } }));
	write(consumer, '.kit/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true }));
	assert.equal(mod.checkVisualLock(consumer, { homeDir }).ok, false, 'a consumer repo self-approved via repo config');
	assert.equal(mod.buildSummary(consumer, { homeDir }).view, 'simple');
	const refused = cli(consumer, ['ui'], { HOME: homeDir, USERPROFILE: homeDir });
	assert.ok(refused.status !== null && refused.status !== 0, 'ui started without out-of-repo visual lock');
	assert.match(refused.stdout + refused.stderr, /visual[ -]?lock/i);

	write(homeDir, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true }));
	assert.equal(mod.checkVisualLock(consumer, { homeDir }).ok, true);
	write(consumer, 'kit.config.json', JSON.stringify({ board: { visualLockApproved: false } }));
	assert.equal(mod.checkVisualLock(consumer, { homeDir }).ok, false, 'consumer opt-out was ignored');

	const kitHome = kitTemp.makeTemp('board-kithome-');
	const fakeKit = kitTemp.makeTemp('board-fakekit-');
	git(fakeKit, 'init', '-q', '-b', 'main');
	write(fakeKit, SPEC, '# locked\n');
	write(fakeKit, 'kit.config.json', config());
	write(kitHome, '.claude/kit-tools/kit-source.json', JSON.stringify({ sourceRoot: SRC, gitCommonDir: path.join(fakeKit, '.git') }));
	assert.equal(mod.checkVisualLock(fakeKit, { homeDir: kitHome }).ok, true);
	assert.equal(mod.buildSummary(fakeKit, { homeDir: kitHome }).view, 'developer');
	write(kitHome, '.claude/kit-tools/kit-source.json', JSON.stringify({ sourceRoot: fakeKit, gitCommonDir: path.join(fakeKit, '.git') }));
	assert.equal(mod.checkVisualLock(fakeKit, { homeDir: kitHome }).ok, false, 'wrong sourceRoot passed as kit repo');

	// R7-F4 R3-F3: the copy in a worktree of the kit checkout (same common dir) and the installed copy each read their kit
	// repo as the kit; the worktree copy of another repo, or a common dir the record does not name, does not.
	const COPY = ['board.mjs', 'safe-spawn.cjs', 'ledger.mjs', 'plan-drift.mjs'];
	git(fakeKit, 'add', '.');
	git(fakeKit, 'commit', '-qm', 'kit');
	const wt = path.join(kitTemp.makeTemp('board-wt-'), 'wt');
	git(fakeKit, 'worktree', 'add', '-q', wt);
	for (const f of COPY) write(wt, `user/kit-tools/${f}`, fs.readFileSync(path.join(SRC, 'user', 'kit-tools', f)));
	const wtBoard = await load(path.join(wt, 'user', 'kit-tools', 'board.mjs'));
	const wtHome = kitTemp.makeTemp('board-wthome-');
	write(wtHome, '.claude/kit-tools/kit-source.json', JSON.stringify({ sourceRoot: fakeKit, gitCommonDir: path.join(fakeKit, '.git') }));
	assert.equal(wtBoard.buildSummary(wt, { homeDir: wtHome }).view, 'developer', 'the worktree copy reads its worktree as the kit');
	write(wtHome, '.claude/kit-tools/kit-source.json', JSON.stringify({ sourceRoot: fakeKit, gitCommonDir: path.join(consumer, '.git') }));
	assert.equal(wtBoard.buildSummary(wt, { homeDir: wtHome }).view, 'simple', 'another common dir is no kit');
	const instHome = kitTemp.makeTemp('board-insthome-');
	for (const f of COPY) write(instHome, `.claude/kit-tools/${f}`, fs.readFileSync(path.join(SRC, 'user', 'kit-tools', f)));
	write(instHome, '.claude/kit-tools/kit-source.json', JSON.stringify({ sourceRoot: SRC, gitCommonDir: path.join(fakeKit, '.git') }));
	const instBoard = await load(path.join(instHome, '.claude', 'kit-tools', 'board.mjs'));
	assert.equal(instBoard.buildSummary(fakeKit, { homeDir: instHome }).view, 'developer', 'the installed copy reads the recorded kit repo as the kit');
	assert.equal(instBoard.buildSummary(consumer, { homeDir: instHome }).view, 'simple', 'the installed copy still reads a consumer as one');

	for (const badPort of ['\\\\.\\pipe\\evil', 70000, 'abc']) {
		write(consumer, 'kit.config.json', JSON.stringify({ board: { port: badPort } }));
		const badCfg = cli(consumer, ['summary'], { HOME: homeDir, USERPROFILE: homeDir });
		assert.equal(badCfg.status, 2, `bad port ${JSON.stringify(badPort)} exited ${badCfg.status}`);
		assert.match(badCfg.stderr, /port/i);
	}
	write(consumer, 'kit.config.json', JSON.stringify({ board: {} }));
	const badFlag = cli(consumer, ['summary', '--port', '70000'], { HOME: homeDir, USERPROFILE: homeDir });
	assert.equal(badFlag.status, 2, `bad --port 70000 exited ${badFlag.status}`);
	assert.match(badFlag.stderr, /port/i);
});

// why: catches EVT-0192 Opt V1 board.checkVisualLock ignoring optional visualSpecSha256 and R3-F5/R3-F7 unsafe-inline CSP and 500 error leak
// planted: {"file":"user/kit-tools/board.mjs","was":"if (!hashes.includes(expectedSha.toLowerCase())) return { ok: false, reason: 'the visual lock spec sha256 mismatch' };","to":"if (false) return { ok: false, reason: 'the visual lock spec sha256 mismatch' };"}
test('EVT-0192 Opt V1 visualSpecSha256 pin plus R3-F5 CSP sha256 script hash and R3-F7 static 500 body', async () => {
	const mod = await load(BOARD);
	const crypto = await import('node:crypto');
	const root = project('B6');
	const specBytes = fs.readFileSync(path.join(root, SPEC));
	const goodSha = crypto.createHash('sha256').update(specBytes).digest('hex');
	write(root, 'kit.config.json', config({ visualSpecSha256: goodSha }));
	assert.equal(mod.checkVisualLock(root, { isKitRepo: true }).ok, true, 'matching visualSpecSha256 refused');
	write(root, 'kit.config.json', config({ visualSpecSha256: '0'.repeat(64) }));
	const badKit = mod.checkVisualLock(root, { isKitRepo: true });
	assert.equal(badKit.ok, false, 'mismatched visualSpecSha256 accepted in kit mode');
	assert.match(badKit.reason, /sha256|hash|mismatch/i);
	// R7-F8: a spec checked out with CRLF endings still matches a pin taken over its LF text.
	write(root, SPEC, specBytes.toString('utf8').replace(/\r?\n/g, '\r\n'));
	const lfSha = crypto.createHash('sha256').update(specBytes.toString('utf8').replace(/\r\n/g, '\n')).digest('hex');
	write(root, 'kit.config.json', config({ visualSpecSha256: lfSha }));
	assert.equal(mod.checkVisualLock(root, { isKitRepo: true }).ok, true, 'a CRLF checkout of the pinned spec refused');
	write(root, SPEC, `${specBytes.toString('utf8')}extra\n`);
	assert.equal(mod.checkVisualLock(root, { isKitRepo: true }).ok, false, 'a changed spec still refuses');

	const homeDir = kitTemp.makeTemp('board-v1-home-');
	const consumer = kitTemp.makeTemp('board-v1-consumer-');
	write(consumer, 'README.md', '# consumer spec\n');
	const cSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(consumer, 'README.md'))).digest('hex');
	write(homeDir, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true, visualSpecRef: 'README.md', visualSpecSha256: '0'.repeat(64) }));
	assert.equal(mod.checkVisualLock(consumer, { homeDir }).ok, false, 'mismatched visualSpecSha256 accepted in consumer mode');
	write(homeDir, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true, visualSpecRef: 'README.md', visualSpecSha256: cSha }));
	assert.equal(mod.checkVisualLock(consumer, { homeDir }).ok, true, 'matching consumer visualSpecSha256 refused');

	const html = mod.renderHtml(mod.buildSummary(root));
	assert.doesNotMatch(html, /script-src[^"]*unsafe-inline/, 'CSP allows unsafe-inline scripts');
	const m = html.match(/script-src 'sha256-([A-Za-z0-9+/=]+)'/);
	assert.ok(m, 'CSP does not pin the inline script by sha256 hash');
	const openTag = html.indexOf('<script>');
	const closeTag = openTag >= 0 ? html.indexOf('</script>', openTag + 8) : -1;
	assert.ok(openTag >= 0 && closeTag > openTag, 'inline script block missing');
	const scriptText = html.slice(openTag + 8, closeTag);
	assert.equal(m[1], crypto.createHash('sha256').update(scriptText, 'utf8').digest('base64'), 'CSP sha256 does not match inline script');
	const boardSrc = fs.readFileSync(BOARD, 'utf8');
	assert.doesNotMatch(boardSrc, /send\(500,\s*'text\/plain',\s*`\$\{e\.message\}/, 'HTTP 500 still echoes e.message');
});

// why: guards rule:visual-design-collaboration - browser opens once per run, never under CI, tests or no terminal, and idles out after closeout
test('the browser opens only for a run that has not opened it, never under CI, a test run or no terminal, and the server idles out after closeout', async () => {
	const mod = await load(BOARD);
	for (const name of ['openDecision', 'idleExitDue']) assert.equal(typeof mod[name], 'function', `board.mjs exports ${name}`);
	const base = { autoOpenBrowser: true, env: {}, isTTY: true, runId: 'r1', openedRunId: null };
	assert.equal(mod.openDecision(base).open, true);
	assert.equal(mod.openDecision({ ...base, openedRunId: 'r1' }).open, false, 'once per run');
	assert.equal(mod.openDecision({ ...base, openedRunId: 'r0' }).open, true, 'a new run opens again');
	assert.equal(mod.openDecision({ ...base, autoOpenBrowser: false }).open, false);
	assert.equal(mod.openDecision({ ...base, env: { CI: 'true' } }).open, false);
	assert.equal(mod.openDecision({ ...base, env: { GITHUB_ACTIONS: 'true' } }).open, false);
	assert.equal(mod.openDecision({ ...base, env: { NODE_TEST_CONTEXT: 'child-v8' } }).open, false);
	assert.equal(mod.openDecision({ ...base, isTTY: false }).open, false);
	assert.equal(mod.openDecision({ ...base, runId: null }).open, false);
	const grace = 30 * 60 * 1000;
	assert.equal(mod.idleExitDue({ runOpen: false, idleMs: grace, graceMs: grace }), true);
	assert.equal(mod.idleExitDue({ runOpen: false, idleMs: grace - 1, graceMs: grace }), false);
	assert.equal(mod.idleExitDue({ runOpen: true, idleMs: grace * 9, graceMs: grace }), false, 'an open run keeps it up');
	const src = fs.readFileSync(BOARD, 'utf8');
	assert.match(src, /autoOpenBrowser/);
	assert.match(src, /postCloseoutGraceMs/);
	assert.match(src, /execFile/);
	assert.doesNotMatch(src, /shell:\s*true/, 'a browser open never goes through a shell');
	assert.match(src, /Project Script/, 'the T3 Preview note');
});

// why: guards rule:kit-standards - catches a moved kit checkout losing its developer view, and repo markers alone letting a consumer pass as the kit
// planted: {"file":"user/kit-tools/board.mjs","was":"return normPath(fs.realpathSync.native(common)) === normPath(fs.realpathSync.native(src.gitCommonDir));","to":"return false;"}
test('EVT-0289 SPOF-14 the installed board reads a moved kit checkout as the kit by git common dir plus repo markers', async () => {
	const home = kitTemp.makeTemp('board-moved-home-');
	for (const f of ['board.mjs', 'safe-spawn.cjs', 'ledger.mjs', 'plan-drift.mjs']) write(home, `.claude/kit-tools/${f}`, fs.readFileSync(path.join(SRC, 'user', 'kit-tools', f)));
	const inst = await load(path.join(home, '.claude', 'kit-tools', 'board.mjs'));
	const repo = () => {
		const root = project('B6');
		write(root, 'scripts/kit.mjs', '\n');
		write(root, 'user/kit-tools/board.mjs', '\n');
		return root;
	};
	const moved = repo();
	const other = repo();
	write(home, '.claude/kit-tools/kit-source.json', JSON.stringify({ sourceRoot: path.join(home, 'old-place'), gitCommonDir: path.join(moved, '.git') }));
	assert.equal(inst.buildSummary(moved, { homeDir: home }).view, 'developer', 'the moved checkout is still the kit');
	assert.equal(inst.buildSummary(other, { homeDir: home }).view, 'simple', 'markers with another common dir are no kit');
});

// why: catches Wave 0 showing no dashboard because no loop run is open yet, a dismissed build popping up again, rollback switch ignored, corrupt/linked/oversized state files, or concurrent writes losing keys
test('Wave-0 ensure --build-key lifecycle, KIT_NO_DASHBOARD=1, corrupt/LRU/non-symlink state, and concurrent mark-opened', async () => {
	const STATE_REL = '.kit/dashboard-state.json';
	const KEY = 'feat-v220-speed';
	const wave0Project = () => {
		const root = project('B6');
		write(root, 'kit.config.json', JSON.stringify({ dashboardSurface: 't3', board: { autoOpenBrowser: false } }));
		const home = kitTemp.makeTemp('board-wave0-home-');
		write(home, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true }));
		const run = (args, env = {}) => cli(root, args, { HOME: home, USERPROFILE: home, ...env });
		const state = () => JSON.parse(fs.readFileSync(path.join(root, STATE_REL), 'utf8'));
		return { root, home, run, state };
	};
	const readyEvent = (res) => {
		const line = res.stdout.split('\n').find((l) => l.includes('"dashboard_ready"'));
		assert.ok(line, `no dashboard_ready event: ${res.stdout}${res.stderr}`);
		return JSON.parse(line);
	};

	const rig = wave0Project();
	try {
		const first = rig.run(['ensure', '--wave0', '--build-key', KEY]);
		assert.equal(first.status, 0, first.stdout + first.stderr);
		const event = readyEvent(first);
		assert.equal(event.buildKey, KEY);
		assert.match(event.url, /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/);
		assert.equal(event.dismissed, false);
		assert.equal(event.opened, false, 'opened is latched by mark-opened only');
		const marked = rig.run(['mark-opened', '--build-key', KEY]);
		assert.equal(marked.status, 0, marked.stderr);
		assert.ok(rig.state().builds[KEY].openedAt, 'openedAt is not recorded');
		assert.equal(readyEvent(rig.run(['ensure', '--wave0', '--build-key', KEY])).opened, true);
		const dismissed = rig.run(['dismiss', '--build-key', KEY]);
		assert.equal(dismissed.status, 0, dismissed.stderr);
		assert.ok(rig.state().builds[KEY].dismissedAt, 'dismissedAt is not recorded');
		assert.equal(readyEvent(rig.run(['ensure', '--wave0', '--build-key', KEY])).dismissed, true);
		assert.equal(readyEvent(rig.run(['ensure', '--wave0', '--build-key', KEY, '--reopen'])).dismissed, false);
		const opened = rig.run(['ensure', '--wave0', '--build-key', KEY, '--open']);
		assert.equal(opened.status, 0, `--open is refused: ${opened.stderr}`);
	} finally {
		rig.run(['stop']);
	}

	const rigOff = wave0Project();
	const off = rigOff.run(['ensure', '--wave0', '--build-key', KEY], { KIT_NO_DASHBOARD: '1' });
	assert.equal(off.status, 0, off.stdout + off.stderr);
	assert.ok(!fs.existsSync(path.join(rigOff.root, '.git', 'kit-dashboard.json')), 'a server started under KIT_NO_DASHBOARD=1');
	assert.doesNotMatch(off.stdout, /dashboard_ready/);
	assert.equal(rigOff.run(['mark-opened', '--build-key', KEY]).status, 0);
	for (const bad of ['', 'a b', 'a"b', '__proto__', 'x'.repeat(300)]) {
		const res = rigOff.run(['mark-opened', '--build-key', bad]);
		assert.equal(res.status, 2, `build key ${JSON.stringify(bad.slice(0, 12))} exited ${res.status}`);
	}
	assert.deepEqual(Object.keys(rigOff.state().builds), [KEY]);

	const rigCorrupt = wave0Project();
	for (const bad of ['{not json', 'null', '[]', '{"builds":null}', '{"builds":[]}']) {
		write(rigCorrupt.root, STATE_REL, bad);
		const res = rigCorrupt.run(['mark-opened', '--build-key', KEY]);
		assert.equal(res.status, 0, `${bad}: ${res.stderr}`);
		assert.ok(rigCorrupt.state().builds[KEY].openedAt, `${bad}: the state was not rewritten`);
	}
	const stamp = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
	const builds = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`build-${i}`, { openedAt: stamp(i), dismissedAt: null }]));
	write(rigCorrupt.root, STATE_REL, JSON.stringify({ builds }));
	const pruned = rigCorrupt.run(['mark-opened', '--build-key', KEY]);
	assert.equal(pruned.status, 0, pruned.stderr);
	assert.ok(fs.statSync(path.join(rigCorrupt.root, STATE_REL)).size <= 16384, 'the state file is over 16 KB');
	const kept = rigCorrupt.state().builds;
	assert.ok(kept[KEY] && kept['build-399'], 'a newest entry was pruned');
	assert.ok(!kept['build-0'], 'the oldest entry was kept');

	const rigLink = wave0Project();
	const outside = kitTemp.makeTemp('board-state-outside-');
	fs.mkdirSync(path.join(rigLink.root, '.kit'), { recursive: true });
	fs.symlinkSync(outside, path.join(rigLink.root, STATE_REL), 'junction');
	const linkRes = rigLink.run(['mark-opened', '--build-key', KEY]);
	assert.notEqual(linkRes.status, 2, `mark-opened is refused as usage: ${linkRes.stderr}`);
	assert.deepEqual(fs.readdirSync(outside), []);
	assert.ok(fs.lstatSync(path.join(rigLink.root, STATE_REL)).isSymbolicLink(), 'the link was replaced');

	const { spawn } = await import('node:child_process');
	const rigConc = wave0Project();
	const keys = Array.from({ length: 8 }, (_, i) => `wave-${i}`);
	const codes = await Promise.all(keys.map((key) => new Promise((done) => {
		const child = spawn(process.execPath, [BOARD, 'mark-opened', '--build-key', key, '--root', rigConc.root], { cwd: rigConc.root, stdio: 'ignore', windowsHide: true, env: { ...process.env, HOME: rigConc.home, USERPROFILE: rigConc.home } });
		child.once('exit', done);
	})));
	assert.deepEqual(codes, keys.map(() => 0));
	assert.deepEqual(Object.keys(rigConc.state().builds).sort(), keys);
});

// why: catches a second browser inside T3 because an unset or unknown surface is not read as auto
test('dashboardSurface reads t3, os or auto from kit.config.json and is auto otherwise', async () => {
	const mod = await load(BOARD);
	assert.equal(typeof mod.dashboardSurface, 'function', 'board.mjs exports dashboardSurface');
	const root = kitTemp.makeTemp('board-surface-');
	assert.equal(mod.dashboardSurface(root), 'auto', 'no config');
	for (const [value, want] of [['t3', 't3'], ['os', 'os'], ['auto', 'auto'], ['browser', 'auto'], [7, 'auto'], [undefined, 'auto']]) {
		write(root, 'kit.config.json', JSON.stringify({ dashboardSurface: value }));
		assert.equal(mod.dashboardSurface(root), want, `surface ${value}`);
	}
});

// why: catches a desktop shell with no terminal getting no browser, a bare rundll32 picked up from the folder, or secrets handed to the browser
test('launchPlan opens from a desktop with no TTY, pins rundll32, keeps XAUTHORITY, scrubs secrets and holds when headless', async () => {
	const mod = await load(BOARD);
	assert.equal(typeof mod.launchPlan, 'function', 'board.mjs exports launchPlan');
	const url = 'http://127.0.0.1:4718/';
	const secrets = { DATABASE_URL: 'x', GH_PAT: 'x', GITHUB_TOKEN: 'x', [['ANTHROPIC', 'API_KEY'].join('_')]: 'x', KIT_RED_RUN_SECRET: 'x' };
	const win = mod.launchPlan({ url, platform: 'win32', env: { SystemRoot: 'C:\\Windows', ...secrets } });
	assert.equal(win.cmd, 'C:\\Windows\\System32\\rundll32.exe');
	assert.deepEqual(win.args, ['url.dll,FileProtocolHandler', url]);
	const linux = mod.launchPlan({ url, platform: 'linux', env: { DISPLAY: ':0', XAUTHORITY: '/run/x', ...secrets } });
	assert.equal(linux.env.XAUTHORITY, '/run/x');
	assert.equal(linux.env.DISPLAY, ':0');
	for (const plan of [win, linux]) for (const name of Object.keys(secrets)) assert.equal(plan.env[name], undefined, `${name} reached the browser`);
	for (const env of [{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }, { NODE_TEST_CONTEXT: 'x' }, { KIT_NO_DASHBOARD: '1' }]) {
		assert.equal(mod.launchPlan({ url, platform: 'linux', env: { DISPLAY: ':0', ...env } }), null, JSON.stringify(env));
	}
	assert.equal(mod.launchPlan({ url, platform: 'linux', env: {} }), null, 'linux with no display');
	assert.equal(mod.launchPlan({ url, platform: 'linux', env: { SSH_CONNECTION: 'x' } }), null, 'ssh with no display');
	assert.equal(mod.launchPlan({ url: 'http://example.com/', platform: 'linux', env: { DISPLAY: ':0' } }), null, 'a non-loopback url');
});

// why: catches a network share spelled with mixed slashes passing as a local path
test('isUncPath refuses every slash spelling of a network path, and launchPlan takes no SystemRoot on a share', async () => {
	const mod = await load(BOARD);
	assert.equal(typeof mod.isUncPath, 'function', 'board.mjs exports isUncPath');
	for (const p of ['\\\\host\\share', '//host/share', '\\/host\\share', '/\\host/share']) assert.equal(mod.isUncPath(p), true, p);
	for (const p of ['C:\\Windows', '/usr/bin', './a', 'a\\b']) assert.equal(mod.isUncPath(p), false, p);
	for (const root of ['\\\\host\\win', '\\/host\\win']) assert.equal(mod.launchPlan({ url: 'http://127.0.0.1:4718/', platform: 'win32', env: { SystemRoot: root } }), null, root);
});

// why: catches two projects fighting over port 4718, so the second dashboard never starts
test('EVT-0289 SPOF-17 fallbackPort is stable per repo in 4718..4799, and ui moves off a port another program holds', async () => {
	const mod = await load(BOARD);
	assert.equal(typeof mod.fallbackPort, 'function', 'board.mjs exports fallbackPort');
	const roots = Array.from({ length: 6 }, (_, i) => path.join(SRC, `repo-${i}`));
	const ports = roots.map((r) => mod.fallbackPort(r));
	assert.deepEqual(roots.map((r) => mod.fallbackPort(r)), ports, 'the same root gets the same port');
	for (const p of ports) assert.ok(p === 0 || (p >= 4718 && p <= 4799), `port ${p}`);
	assert.ok(new Set(ports).size > 1, 'every root got one port');

	const http = await import('node:http');
	const { spawn } = await import('node:child_process');
	const holder = http.createServer((req, res) => res.end('other'));
	await new Promise((done) => holder.listen(0, '127.0.0.1', done));
	const held = holder.address().port;
	const root = project('B6');
	write(root, 'kit.config.json', config({ port: held, autoOpenBrowser: false }));
	const home = kitTemp.makeTemp('board-port-home-');
	write(home, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true }));
	const child = spawn(process.execPath, [BOARD, 'ui', '--root', root], { cwd: root, stdio: 'ignore', windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home } });
	const exited = new Promise((done) => child.once('exit', done));
	const state = path.join(root, '.git', 'kit-dashboard.json');
	try {
		const until = Date.now() + 10000;
		while (!fs.existsSync(state) && child.exitCode === null && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
		assert.ok(fs.existsSync(state), 'no server recorded itself while the configured port was held');
		assert.notEqual(JSON.parse(fs.readFileSync(state, 'utf8')).port, held);
	} finally {
		if (child.exitCode === null) { child.kill(); await exited; }
		holder.close();
	}
});
