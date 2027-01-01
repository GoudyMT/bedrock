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
import { spawn, spawnSync } from 'node:child_process';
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

// why: guards rule:visual-design-collaboration - catches a consumer repo self-approving via kit.config.json or .kit/visual-lock-approved.json, and a non-numeric port binding a pipe path
// planted: {"file":"user/kit-tools/board.mjs","was":"if (board.visualLockApproved !== true) return { ok: false, reason: 'the visual lock is not approved' };","to":"if (false) return { ok: false, reason: 'the visual lock is not approved' };"}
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
	const COPY = ['board.mjs', 'safe-spawn.cjs', 'ledger.mjs', 'plan-drift.mjs', 'build-key.mjs', 'kit-tools-util-core.mjs'].filter((f) => fs.existsSync(path.join(SRC, 'user', 'kit-tools', f)));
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
	// #162 M4: the owner-approved pin moves from execFile to the detached spawn with no pipes kept.
	assert.match(src, /detached:\s*true,\s*stdio:\s*'ignore'/, 'the browser is started by a detached spawn with stdio ignore');
	assert.doesNotMatch(src, /execFile/, 'no execFile, whose pipes keep the command waiting');
	assert.doesNotMatch(src, /shell:\s*true/, 'a browser open never goes through a shell');
	assert.match(src, /Project Script/, 'the T3 Preview note');
});

// why: guards rule:kit-standards - catches a moved kit checkout losing its developer view, and repo markers alone letting a consumer pass as the kit
// planted: {"file":"user/kit-tools/board.mjs","was":"return normPath(fs.realpathSync.native(common)) === normPath(fs.realpathSync.native(src.gitCommonDir));","to":"return false;"}
test('EVT-0289 SPOF-14 the installed board reads a moved kit checkout as the kit by git common dir plus repo markers', async () => {
	const home = kitTemp.makeTemp('board-moved-home-');
	for (const f of ['board.mjs', 'safe-spawn.cjs', 'ledger.mjs', 'plan-drift.mjs', 'build-key.mjs', 'kit-tools-util-core.mjs']) { const p = path.join(SRC, 'user', 'kit-tools', f); if (fs.existsSync(p)) write(home, `.claude/kit-tools/${f}`, fs.readFileSync(p)); }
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

// why: catches hostile build-key or launch-config inputs reaching PowerShell WMI, string interpolation, schtasks, symlink config writes, or ignoring board.startMethod=detached rollback
test('EVT-0434 board.mjs enforces strict build-key and board-launch-config.json contract, refuses 23 hostile inputs, uses constant WMI EncodedCommand with 0 schtasks, and honors board.startMethod=detached', async () => {
	const mod = await load(BOARD);
	for (const name of ['isValidBuildKey', 'validateLaunchConfig', 'writeLaunchConfig', 'wmiLaunchPlan', 'startMethodOf']) {
		assert.equal(typeof mod[name], 'function', `board.mjs exports ${name}`);
	}
	assert.equal(mod.LAUNCH_CONFIG_FILE, 'board-launch-config.json');
	assert.equal(mod.LAUNCH_CONFIG_MAX_BYTES, 2048);
	assert.equal(typeof mod.WMI_ENCODED_COMMAND, 'string');
	assert.ok(mod.WMI_ENCODED_COMMAND.length > 0);

	// 23 distinct hostile build keys refused; valid keys accepted.
	assert.equal(mod.isValidBuildKey('v231-patch_1.0'), true);
	assert.equal(mod.isValidBuildKey('a'.repeat(64)), true);
	const hostileKeys = [
		'', 'a'.repeat(65), 'a b', 'a"b', "a'b", 'a`b', '$(calc)', 'a;b', 'a|b', 'a&b',
		'a<b', 'a>b', 'a%b', 'a^b', 'a!b', 'a*b', 'a?b', 'a\nb', 'a\rb', 'a\x00b',
		'a/b', '..', '__proto__',
	];
	assert.equal(hostileKeys.length, 23);
	for (const bad of hostileKeys) {
		assert.equal(mod.isValidBuildKey(bad), false, `hostile build-key accepted: ${JSON.stringify(bad)}`);
	}

	const root = project('B6');
	const common = path.join(root, '.git');
	const realExec = fs.realpathSync.native(process.execPath);
	const realBoard = fs.realpathSync.native(BOARD);
	const realRoot = fs.realpathSync.native(root);
	const realCommon = fs.realpathSync.native(common);
	const baseCfg = {
		execPath: realExec,
		boardScript: realBoard,
		port: 4718,
		buildKey: 'v231-patch',
		repoRoot: realRoot,
		commonDir: realCommon,
	};
	assert.equal(mod.validateLaunchConfig(baseCfg).ok, true, 'valid launch config passes');

	for (const [label, bad] of [
		['unpinned execPath', { ...baseCfg, execPath: path.join(realRoot, 'evil.exe') }],
		['unpinned boardScript', { ...baseCfg, boardScript: path.join(realRoot, 'evil.mjs') }],
		['port 0', { ...baseCfg, port: 0 }],
		['port 65536', { ...baseCfg, port: 65536 }],
		['hostile buildKey', { ...baseCfg, buildKey: 'x;calc' }],
		['UNC repoRoot', { ...baseCfg, repoRoot: '\\\\host\\share\\repo' }],
		['shell metachar in repoRoot', { ...baseCfg, repoRoot: `${realRoot};calc` }],
		['non-ASCII repoRoot', { ...baseCfg, repoRoot: `${realRoot}-${String.fromCharCode(0xe9)}` }],
		['extra field', { ...baseCfg, extra: '1' }],
		['oversize > 2048 B', { ...baseCfg, repoRoot: `${realRoot}\\${'a'.repeat(2100)}` }],
	]) {
		assert.equal(mod.validateLaunchConfig(bad).ok, false, `${label} must be refused`);
	}

	// Regular file write in commonDir succeeds (<= 2048 B pure ASCII); symlink target is refused.
	const wrote = mod.writeLaunchConfig(realCommon, baseCfg);
	assert.equal(wrote.ok, true, `writeLaunchConfig failed: ${JSON.stringify(wrote.errors)}`);
	const cfgPath = path.join(realCommon, 'board-launch-config.json');
	const raw = fs.readFileSync(cfgPath, 'latin1');
	assert.ok(raw.length <= 2048 && /^[\x20-\x7e\r\n]*$/.test(raw), 'board-launch-config.json is <= 2048 B pure ASCII');
	assert.deepEqual(JSON.parse(raw), baseCfg);

	const linkCommon = kitTemp.makeTemp('board-link-common-');
	const outside = kitTemp.makeTemp('board-link-out-');
	fs.symlinkSync(outside, path.join(linkCommon, 'board-launch-config.json'), 'junction');
	const refusedLink = mod.writeLaunchConfig(linkCommon, { ...baseCfg, commonDir: fs.realpathSync.native(linkCommon) });
	assert.equal(refusedLink.ok, false, 'symlink at board-launch-config.json must be refused');
	assert.deepEqual(fs.readdirSync(outside), [], 'symlink target stayed untouched');

	// Constant WMI -EncodedCommand, Win32_ProcessStartup ShowWindow=0, 0 schtasks, 0 Start-Process, 0 interpolation.
	const decoded = Buffer.from(mod.WMI_ENCODED_COMMAND, 'base64').toString('utf16le');
	assert.match(decoded, /Win32_ProcessStartup/);
	assert.match(decoded, /ShowWindow\s*=\s*0/);
	assert.match(decoded, /Win32_Process/);
	assert.match(decoded, /KIT_BOARD_LAUNCH_CONFIG/);
	assert.doesNotMatch(decoded, /schtasks|Start-Process|wmic|cmd\.exe/i);
	const boardSrc = fs.readFileSync(BOARD, 'utf8');
	assert.doesNotMatch(boardSrc, /schtasks/i, 'schtasks is banned in board.mjs');
	assert.doesNotMatch(boardSrc, /Start-Process/i, 'Start-Process is banned in board.mjs');

	const plan = mod.wmiLaunchPlan({ configFile: 'C:\\repo\\.git\\board-launch-config.json', platform: 'win32', env: { SystemRoot: 'C:\\Windows' } });
	assert.ok(plan && plan.cmd === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
	assert.ok(plan.args.includes('-NonInteractive') && plan.args.includes('-WindowStyle') && plan.args.includes('Hidden') && plan.args.includes('-EncodedCommand'));
	assert.equal(plan.args[plan.args.indexOf('-EncodedCommand') + 1], mod.WMI_ENCODED_COMMAND);
	assert.equal(plan.env.KIT_BOARD_LAUNCH_CONFIG, 'C:\\repo\\.git\\board-launch-config.json');
	assert.equal(mod.wmiLaunchPlan({ configFile: '\\\\host\\share\\cfg.json', platform: 'win32', env: { SystemRoot: 'C:\\Windows' } }), null);
	assert.equal(mod.wmiLaunchPlan({ configFile: 'C:\\repo\\.git\\board-launch-config.json', platform: 'linux', env: {} }), null);

	// Rollback switch: board.startMethod = "detached".
	assert.equal(mod.startMethodOf(root, 'win32'), 'wmi');
	assert.equal(mod.startMethodOf(root, 'linux'), 'detached');
	write(root, 'kit.config.json', config({ startMethod: 'detached' }));
	assert.equal(mod.startMethodOf(root, 'win32'), 'detached');
});

// why: catches a second worktree spawning a duplicate dashboard daemon or board.mjs open failing to probe and emit Stage 0
test('EVT-0434 board.mjs keys running() on commonDirOf across worktrees and supports hook #12 open --build-key', async () => {
	const mod = await load(BOARD);
	assert.equal(typeof mod.running, 'function', 'board.mjs exports running');
	const root = project('B6');
	write(root, 'kit.config.json', JSON.stringify({ dashboardSurface: 't3', board: { autoOpenBrowser: false, startMethod: 'detached' } }));
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'base');
	const wt = path.join(kitTemp.makeTemp('board-wt2-'), 'wt');
	git(root, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
	const home = kitTemp.makeTemp('board-open-home-');
	write(home, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true }));
	const common = fs.realpathSync.native(path.join(root, '.git'));
	const run = (dir, args, extra = {}) => cli(dir, args, { HOME: home, USERPROFILE: home, ...extra });

	try {
		const started = run(root, ['ensure', '--wave0', '--build-key', 'v231-wt']);
		assert.equal(started.status, 0, started.stdout + started.stderr);
		const fromMain = await mod.running(root, common);
		const fromWt = await mod.running(wt, common);
		assert.ok(fromMain && fromWt, 'running() answers from both worktrees');
		assert.equal(fromWt.pid, fromMain.pid, 'second worktree sees the same server pid via commonDirOf');
		assert.equal(fromWt.port, fromMain.port, 'second worktree sees the same server port via commonDirOf');

		// Hook #12: board.mjs open --build-key B from second worktree reuses server and emits Stage 0 build-stage row.
		const opened = run(wt, ['open', '--build-key', 'v231-wt'], { NODE_TEST_CONTEXT: '', CI: '', GITHUB_ACTIONS: '' });
		assert.equal(opened.status, 0, opened.stdout + opened.stderr);
		assert.equal(opened.stdout.trim(), fromMain.url, 'open prints the single loopback URL line');
		assert.equal((await mod.running(wt, common)).pid, fromMain.pid, 'open spawned no duplicate server');
		const events = fs.readFileSync(path.join(common, 'kit-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
		const stageRows = events.filter((e) => e.kind === 'build-stage' && e.buildKey === 'v231-wt');
		assert.equal(stageRows.length, 1, 'open emitted one Stage 0 build-stage row when none existed');
		assert.equal(stageRows[0].stage, 'S0');

		// Hostile build-key refused by open CLI with exit 2.
		const hostile = run(wt, ['open', '--build-key', 'bad;key']);
		assert.equal(hostile.status, 2, 'hostile --build-key exits 2');
	} finally {
		run(root, ['stop']);
	}
});

// why: catches empty or absent runs.jsonl showing no build yet instead of live card fallback from newest build-stage or unit-close row, or mutating runs.jsonl
test('EVT-0434 board.mjs builds live card fallback from newest build-stage or unit-close when runs.jsonl is empty or absent without writing runs.jsonl', async () => {
	const mod = await load(BOARD);
	const root = kitTemp.makeTemp('board-live-');
	git(root, 'init', '-q', '-b', 'main');
	write(root, 'kit.config.json', config());
	write(root, SPEC, '# locked\n');
	const runsPath = path.join(root, 'docs', 'ledger', 'runs.jsonl');

	// Case 1: absent runs.jsonl and no stage/unit-close events -> "Waiting for first Stage 0 event".
	const emptySum = mod.buildSummary(root, { isKitRepo: true });
	assert.equal(emptySum.latest, null);
	assert.equal(emptySum.live, null);
	const emptyHtml = mod.renderHtml(emptySum);
	assert.ok(emptyHtml.includes('Waiting for first Stage 0 event'), 'empty dashboard shows Stage 0 wait message');
	assert.ok(!emptyHtml.includes('no build yet'), 'no false-positive "no build yet"');
	assert.equal(fs.existsSync(runsPath), false, 'runs.jsonl stays absent (read-only)');

	// Case 2: absent runs.jsonl + build-stage row -> live card shows escaped buildKey, stage, detail.
	const stageRow = { at: '2026-12-15T10:00:00.000Z', kind: 'build-stage', buildKey: 'v231<x>', stage: 'S0', detail: 'armed<y>' };
	write(root, '.git/kit-events.jsonl', `${JSON.stringify(stageRow)}\n`);
	const stageSum = mod.buildSummary(root, { isKitRepo: true });
	assert.equal(stageSum.latest, null);
	assert.equal(stageSum.live.kind, 'build-stage');
	assert.equal(stageSum.live.stage, 'S0');
	const stageHtml = mod.renderHtml(stageSum);
	assert.ok(stageHtml.includes('v231&lt;x&gt;'), 'live buildKey is escaped and shown');
	assert.ok(stageHtml.includes('armed&lt;y&gt;'), 'live detail is escaped and shown');
	assert.ok(!stageHtml.includes('<x>') && !stageHtml.includes('<y>'), 'raw HTML escaped');
	assert.ok(!stageHtml.includes('no build yet'), 'no "no build yet" when build-stage exists');
	assert.equal(fs.existsSync(runsPath), false, 'runs.jsonl still absent (read-only)');

	// Case 3: empty runs.jsonl + newer unit-close row -> live card advances to unit-close, runs.jsonl untouched.
	write(root, 'docs/ledger/runs.jsonl', '');
	const closeRow = { at: '2026-12-15T10:05:00.000Z', kind: 'unit-close', unit: 'U1', base: 'a'.repeat(40), head: '098dac3'.padEnd(40, '0'), testIntegrity: 0, unitCheck: 0 };
	fs.appendFileSync(path.join(root, '.git', 'kit-events.jsonl'), `${JSON.stringify(closeRow)}\n`);
	const closeSum = mod.buildSummary(root, { isKitRepo: true });
	assert.equal(closeSum.latest, null);
	assert.equal(closeSum.live.kind, 'unit-close');
	assert.equal(closeSum.live.stage, 'unit-close U1');
	const closeHtml = mod.renderHtml(closeSum);
	assert.ok(closeHtml.includes('unit-close U1'), 'live card shows newest unit-close');
	assert.ok(!closeHtml.includes('no build yet'), 'no "no build yet" when unit-close exists');
	assert.equal(fs.readFileSync(runsPath, 'utf8'), '', 'empty runs.jsonl stays untouched (read-only)');
});

// why: catches board.mjs evt-0434 shadow emitter breaking fail-open, following symlinks or hardlinks, leaking secrets, or exceeding 400 ASCII bytes
test('EVT-0485 C3 board.mjs emits fail-open shadow-evt-0434-dashboard-feed.jsonl with Tier-0 lstat, redaction, 400B ASCII, rowSha256, and rollbackLatchPath null', async () => {
	const { createHash } = await import('node:crypto');
	const canon = (v) => {
		if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
		if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
		if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
	};
	const sha = (obj) => { const c = { ...obj }; delete c.rowSha256; return createHash('sha256').update(canon(c)).digest('hex'); };

	const boardSrc = fs.readFileSync(BOARD, 'utf8');
	assert.equal(boardSrc.includes('shadow-evt-0434-dashboard-feed.jsonl'), true, 'board.mjs must reference shadow-evt-0434-dashboard-feed.jsonl');
	const mod = await load(BOARD);
	assert.equal(typeof mod.emitDashboardShadow, 'function', 'board.mjs exports emitDashboardShadow');
	assert.equal(mod.DASHBOARD_SHADOW_CONFIG && mod.DASHBOARD_SHADOW_CONFIG.rollbackLatchPath, null, 'rollbackLatchPath must be null');

	const root = project('B6');
	const common = fs.realpathSync.native(path.join(root, '.git'));
	const defaultShadow = path.join(common, 'shadow', 'shadow-evt-0434-dashboard-feed.jsonl');

	// Default no-op under NODE_TEST_CONTEXT without explicit override.
	const skipped = mod.emitDashboardShadow(common, { buildKey: 'v232-noop', event: 'ensure' });
	assert.equal(skipped.skipped, true, 'default no-op under NODE_TEST_CONTEXT');
	assert.equal(fs.existsSync(defaultShadow), false, 'no default shadow file written in test context');

	// Explicit override writes valid <=400B pure ASCII row with rowSha256 and distinct modes.
	const outDir = kitTemp.makeTemp('board-shadow-');
	const shadowFile = path.join(outDir, 'shadow-evt-0434-dashboard-feed.jsonl');
	const w1 = mod.emitDashboardShadow(common, { buildKey: 'v232-patch', event: 'ensure', method: 'detached' }, { filePath: shadowFile });
	assert.equal(w1.ok, true, 'live-build-soak shadow write succeeds');
	const w2 = mod.emitDashboardShadow(common, { buildKey: 'v232-patch', event: 'ensure', method: 'detached', mode: 'batch-soak' }, { filePath: shadowFile });
	assert.equal(w2.ok, true, 'batch-soak shadow write succeeds');
	const lines = fs.readFileSync(shadowFile, 'latin1').split('\n').filter(Boolean);
	assert.equal(lines.length, 2);
	for (const line of lines) {
		assert.ok(line.length <= 400, 'row <= 400 bytes');
		assert.match(line, /^[\x20-\x7e]+$/, 'pure ASCII row');
		const row = JSON.parse(line);
		assert.equal(row.canary, false);
		assert.equal(row.hookFault, false);
		assert.equal(row.rowSha256, sha(row), 'rowSha256 matches canonical payload');
		assert.equal(Object.hasOwn(row, 'evRef'), false);
	}
	assert.equal(JSON.parse(lines[0]).mode, 'live-build-soak');
	assert.equal(JSON.parse(lines[1]).mode, 'batch-soak');
	if (process.platform !== 'win32') assert.equal(fs.statSync(shadowFile).mode & 0o777, 0o600);

	// Junction refusal and hardlink nlink!==1 refusal (both record hookFault and never write).
	const outside = kitTemp.makeTemp('board-shadow-out-');
	const jFile = path.join(outDir, 'junction.jsonl');
	fs.symlinkSync(outside, jFile, 'junction');
	const jRes = mod.emitDashboardShadow(common, { buildKey: 'v232', event: 'ensure' }, { filePath: jFile });
	assert.equal(jRes.ok, false);
	assert.equal(jRes.hookFault, true, 'junction refused with hookFault');
	assert.deepEqual(fs.readdirSync(outside), [], 'junction target untouched');

	const ancReal = kitTemp.makeTemp('board-anc-real-');
	fs.mkdirSync(path.join(ancReal, 'scratch'));
	const ancLink = path.join(outDir, 'anc-link');
	fs.symlinkSync(ancReal, ancLink, 'junction');
	assert.equal(mod.emitDashboardShadow(common, { buildKey: 'v232', event: 'ensure' }, { filePath: path.join(ancLink, 'scratch', 'dash.jsonl') }).hookFault, true, 'ancestor junction refused');
	assert.equal(mod.emitDashboardShadow(common, { buildKey: 'v232', event: 'ensure' }, { filePath: path.join(ancLink, 'brand-new', 'dash.jsonl') }).hookFault, true, 'missing subdir under ancestor junction refused');
	assert.deepEqual(fs.readdirSync(path.join(ancReal, 'scratch')), [], 'ancestor junction existing subdir untouched');
	assert.equal(fs.existsSync(path.join(ancReal, 'brand-new')), false, 'ancestor junction missing subdir not created');

	const hlBase = path.join(outDir, 'hl-base.jsonl');
	const hlAlias = path.join(outDir, 'hl-alias.jsonl');
	fs.writeFileSync(hlBase, '');
	fs.linkSync(hlBase, hlAlias);
	const hlRes = mod.emitDashboardShadow(common, { buildKey: 'v232', event: 'ensure' }, { filePath: hlBase });
	assert.equal(hlRes.ok, false);
	assert.equal(hlRes.hookFault, true, 'hardlink nlink!==1 refused with hookFault');
	assert.equal(fs.readFileSync(hlBase, 'utf8'), '', 'hardlink untouched');

	// Secret redaction + non-ASCII + >400B cap.
	const redFile = path.join(outDir, 'redacted.jsonl');
	const tok = ['ghp', 'D'.repeat(36)].join('_');
	const aws = ['AK', 'IA', '1234567890ABCDEF'].join('');
	const redRes = mod.emitDashboardShadow(common, { buildKey: `${tok}-${String.fromCharCode(0xe9)}-${'x'.repeat(300)}`, event: `${aws}-${'y'.repeat(200)}` }, { filePath: redFile });
	assert.equal(redRes.ok, true);
	const redLine = fs.readFileSync(redFile, 'latin1').trim();
	assert.ok(redLine.length <= 400, 'redacted row <= 400B');
	assert.match(redLine, /^[\x20-\x7e]+$/, 'redacted row pure ASCII');
	assert.equal(redLine.includes(tok), false, 'GitHub token redacted');
	assert.equal(redLine.includes(aws), false, 'AWS key redacted');
	assert.equal(JSON.parse(redLine).rowSha256, sha(JSON.parse(redLine)), 'rowSha256 valid after redaction');

	// Fail-open CLI ensure --wave0 with junction shadow path still succeeds and serves 127.0.0.1 loopback.
	write(root, 'kit.config.json', JSON.stringify({ dashboardSurface: 't3', board: { autoOpenBrowser: false, startMethod: 'detached' } }));
	const home = kitTemp.makeTemp('board-shadow-home-');
	write(home, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true }));
	const cliShadow = path.join(outDir, 'cli-shadow.jsonl');
	try {
		const resFailOpen = cli(root, ['ensure', '--wave0', '--build-key', 'v232-fo'], { HOME: home, USERPROFILE: home, KIT_BOARD_SHADOW_PATH: jFile });
		assert.equal(resFailOpen.status, 0, `fail-open ensure must exit 0 on junction shadow: ${resFailOpen.stderr}`);
		assert.match(resFailOpen.stdout, /http:\/\/127\.0\.0\.1:\d+\//, 'loopback URL preserved');
		assert.deepEqual(fs.readdirSync(outside), [], 'CLI junction target untouched');
		const resOk = cli(root, ['ensure', '--wave0', '--build-key', 'v232-fo'], { HOME: home, USERPROFILE: home, KIT_BOARD_SHADOW_PATH: cliShadow });
		assert.equal(resOk.status, 0, resOk.stderr);
		const cliLines = fs.readFileSync(cliShadow, 'latin1').split('\n').filter(Boolean);
		assert.ok(cliLines.length >= 1, 'CLI ensure emitted shadow row');
		const cliRow = JSON.parse(cliLines[0]);
		assert.equal(cliRow.rowSha256, sha(cliRow), 'CLI shadow rowSha256 valid');
	} finally {
		cli(root, ['stop'], { HOME: home, USERPROFILE: home });
	}
});

// why: catches a Windows desktop with SSH variables set getting no dashboard, and a headless SSH session getting one (#162 M3)
test('U2 #162 M3 launchPlan opens on a Windows desktop session despite SSH variables, and stays shut on headless SSH', async () => {
	const mod = await load(BOARD);
	const url = 'http://127.0.0.1:4718/';
	const win = { SystemRoot: 'C:\\Windows', SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22' };
	for (const session of ['Console', 'RDP-Tcp#0', 'RDP-Tcp#12', 'console']) {
		const plan = mod.launchPlan({ url, platform: 'win32', env: { ...win, SESSIONNAME: session } });
		assert.ok(plan, `${session} is a desktop`);
		assert.equal(plan.cmd, path.win32.join('C:\\Windows', 'System32', 'rundll32.exe'));
		assert.deepEqual(plan.args, ['url.dll,FileProtocolHandler', url]);
	}
	assert.ok(mod.launchPlan({ url, platform: 'win32', env: { ...win, T3CODE_DESKTOP_HOST_SCOPE: 'local' } }), 'the T3 Code desktop host scope is a desktop');
	for (const session of [undefined, '', 'SSH-Session', 'RDP-Tcp', 'RDP-Tcp#x', 'Services']) {
		const env = { ...win, ...(session === undefined ? {} : { SESSIONNAME: session }) };
		assert.equal(mod.launchPlan({ url, platform: 'win32', env }), null, `headless SSH with SESSIONNAME ${JSON.stringify(session)} stays shut`);
	}
	assert.equal(mod.launchPlan({ url, platform: 'linux', env: { SSH_CONNECTION: 'x', SESSIONNAME: 'Console' } }), null, 'SESSIONNAME means nothing off Windows');
	assert.equal(mod.launchPlan({ url, platform: 'win32', env: { ...win, SESSIONNAME: 'Console', CI: 'true' } }), null, 'CI still wins');
	assert.equal(mod.launchPlan({ url, platform: 'win32', env: { ...win, SESSIONNAME: 'Console', KIT_NO_DASHBOARD: '1' } }), null, 'KIT_NO_DASHBOARD still wins');
});

// why: catches the launcher losing PROGRAMFILES(X86), and wslview used with no interop to run it (#162 M6)
test('U2 #162 M6 launchPlan keeps PROGRAMFILES(X86) and uses wslview only with WSL interop', async () => {
	const mod = await load(BOARD);
	const url = 'http://127.0.0.1:4718/';
	const antKey = ['ANTHROPIC', 'API', 'KEY'].join('_');
	const plan = mod.launchPlan({ url, platform: 'win32', env: { SystemRoot: 'C:\\Windows', SESSIONNAME: 'Console', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)', GITHUB_TOKEN: 'ghp_x', [antKey]: 'k' } });
	assert.equal(plan.env['PROGRAMFILES(X86)'], 'C:\\Program Files (x86)');
	assert.ok(!('GITHUB_TOKEN' in plan.env) && !(antKey in plan.env), 'no secret reaches the opener');
	assert.equal(mod.launchPlan({ url, platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu', WSL_INTEROP: '/run/WSL/1_interop' } }).cmd, 'wslview');
	assert.equal(mod.launchPlan({ url, platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), null, 'WSL with no interop and no display opens nothing');
	assert.equal(mod.launchPlan({ url, platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu', DISPLAY: ':0' } }).cmd, 'xdg-open', 'WSL with no interop falls back to a display');
});

// why: guards rule:security-standards - catches the launcher start going through cmd.exe or Start-Process, or keeping pipes that hold a command open (#162 M4)
test('U2 #162 M4 tryOpen is one detached spawn with stdio ignore, and cmd.exe and Start-Process appear nowhere in board.mjs', () => {
	const src = fs.readFileSync(BOARD, 'utf8');
	const at = src.indexOf('function tryOpen');
	assert.ok(at > 0, 'board.mjs has tryOpen');
	const body = src.slice(at, src.indexOf('\n}\n', at));
	assert.match(body, /spawn\(plan\.cmd, plan\.args, \{[^}]*detached:\s*true[^}]*stdio:\s*'ignore'[^}]*\}\)/, 'a detached spawn with stdio ignore');
	assert.match(body, /windowsHide:\s*true/);
	assert.doesNotMatch(body, /shell\s*:/, 'no shell option');
	assert.doesNotMatch(src, /cmd\.exe|Start-Process/i, 'NG #221: no cmd.exe, no Start-Process');
	assert.doesNotMatch(src, /\bexecFile\b/);
});

// why: catches one build opening the page twice across worktrees, an opened latch kept after a failed start, and an unexplained skip (#162 M2/M6)
test('U2 #162 M2 ensure --wave0 shares one opened latch across worktrees, gives a failed claim back and names the reason', async () => {
	const keyMod = await load(path.join(SRC, 'user', 'kit-tools', 'build-key.mjs'));
	const root = project('B6');
	write(root, 'kit.config.json', JSON.stringify({ board: { visualLockApproved: true, visualSpecRef: SPEC, autoStart: true, autoOpenBrowser: true, startMethod: 'detached' } }));
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'base');
	const wt = path.join(kitTemp.makeTemp('board-wt3-'), 'wt');
	git(root, 'worktree', 'add', '-q', '-b', 'agent-u3', wt);
	const home = kitTemp.makeTemp('board-latch-home-');
	write(home, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true }));
	const common = fs.realpathSync.native(path.join(root, '.git'));
	// NODE_TEST_CONTEXT is set so no browser can ever start from this test.
	const run = (dir, args) => cli(dir, args, { HOME: home, USERPROFILE: home, NODE_TEST_CONTEXT: 'child-v8', CI: '', GITHUB_ACTIONS: '' });
	const ready = (res) => {
		const line = res.stdout.split('\n').find((l) => l.includes('"dashboard_ready"'));
		assert.ok(line, `no dashboard_ready: ${res.stdout}${res.stderr}`);
		return JSON.parse(line);
	};
	try {
		// A test run has no browser to start: the claim is made, fails, and is given back with its reason.
		const first = ready(run(root, ['ensure', '--wave0', '--build-key', 'feat-one']));
		assert.equal(first.opened, false);
		assert.equal(first.openReason, 'no_launch_plan');
		assert.equal(keyMod.readSharedBuilds(common).builds['feat-one'].openedAt, null, 'the failed claim was released');

		// Already opened by the other worktree: nothing opens, and the reason says so.
		keyMod.updateSharedBuild(common, 'feat-two', (e) => { e.openedAt = '2026-01-01T00:00:00.000Z'; e.openReason = 'auto'; });
		const second = ready(run(wt, ['ensure', '--wave0', '--build-key', 'feat-two']));
		assert.equal(second.opened, true);
		assert.equal(second.openReason, 'already_opened');

		// Dismissed in one worktree: the other does not open it either.
		keyMod.updateSharedBuild(common, 'feat-three', (e) => { e.dismissedAt = '2026-01-01T00:00:00.000Z'; });
		const third = ready(run(wt, ['ensure', '--wave0', '--build-key', 'feat-three']));
		assert.equal(third.dismissed, true);
		assert.equal(third.openReason, 'dismissed');

		// mark-opened and dismiss from one worktree reach the shared file.
		assert.equal(run(wt, ['mark-opened', '--build-key', 'feat-four']).status, 0);
		assert.ok(keyMod.readSharedBuilds(common).builds['feat-four'].openedAt, 'mark-opened is shared');
		assert.equal(run(wt, ['dismiss', '--build-key', 'feat-five']).status, 0);
		assert.ok(keyMod.readSharedBuilds(common).builds['feat-five'].dismissedAt, 'dismiss is shared');
		assert.equal(ready(run(root, ['ensure', '--wave0', '--build-key', 'feat-five'])).dismissed, true);
		assert.equal(ready(run(root, ['ensure', '--wave0', '--build-key', 'feat-five', '--reopen'])).dismissed, false);
		assert.equal(keyMod.readSharedBuilds(common).builds['feat-five'].dismissedAt, null, '--reopen clears the shared dismissal');

		// A shared file that is not plain opens nothing by itself, and the URL is still printed.
		fs.rmSync(path.join(common, 'kit-dashboard-builds.json'), { force: true });
		const decoy = path.join(kitTemp.makeTemp('board-decoy-'), 'x.json');
		fs.writeFileSync(decoy, '{}');
		let linked = true;
		try { fs.symlinkSync(decoy, path.join(common, 'kit-dashboard-builds.json'), 'file'); } catch { linked = false; }
		if (linked) {
			const res = run(root, ['ensure', '--wave0', '--build-key', 'feat-six']);
			assert.equal(res.status, 0, res.stderr);
			assert.equal(ready(res).openReason, 'state_unwritable');
			assert.match(res.stdout, /http:\/\/127\.0\.0\.1:\d+\//, 'the URL is still printed');
			assert.equal(fs.readFileSync(decoy, 'utf8'), '{}', 'the link target is untouched');
		}
	} finally {
		run(root, ['stop']);
	}
});

// why: catches a second start that rechecks the first port, not the one it just tried, and so doubles a server (#162 M7)
test('U2 #162 M7 the port fallback rechecks the port just tried, so this project is never served twice', async () => {
	const mod = await load(BOARD);
	const root = project('B6');
	write(root, 'kit.config.json', JSON.stringify({ board: { visualLockApproved: true, visualSpecRef: SPEC, autoStart: true, startMethod: 'detached' } }));
	const real = fs.realpathSync.native(root);
	const common = fs.realpathSync.native(path.join(root, '.git'));
	const http = await import('node:http');
	const listen = (port, handler) => new Promise((resolve) => {
		const s = http.createServer(handler);
		s.once('error', () => resolve(null));
		s.listen(port, '127.0.0.1', () => resolve(s));
	});
	const fallback = mod.fallbackPort(real);
	// The same project already answers on the fallback port; a stranger holds the configured one.
	const same = await listen(fallback, (req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, root: real, commonDir: common, pid: 1 })); });
	if (same === null) return;
	const stranger = await listen(0, (req, res) => res.end('x'));
	const heldPort = stranger.address().port;
	const home = kitTemp.makeTemp('board-m7-home-');
	write(home, '.claude/kit-tools/visual-lock-approved.json', JSON.stringify({ visualLockApproved: true }));
	try {
		const res = await new Promise((resolve) => {
			const child = spawn(process.execPath, [BOARD, 'ui', '--root', root, '--port', String(heldPort)], { cwd: root, windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home } });
			let err = '';
			child.stderr.on('data', (d) => { err += d; });
			child.on('close', (code) => resolve({ code, err, timedOut: false }));
			setTimeout(() => { child.kill(); resolve({ code: null, err, timedOut: true }); }, 8000).unref();
		});
		assert.equal(res.timedOut, false, 'a second server was started on a free port instead of stopping');
		assert.equal(res.code, 1, res.err);
		assert.match(res.err, new RegExp(`cannot listen on 127\\.0\\.0\\.1:${fallback}`));
	} finally {
		same.close();
		stranger.close();
	}
});

// why: catches EVT-0435 S2 Real Time card missing live elapsed/phase, emitting NaN/undefined on empty/unstarted ledger, failing to escape HTML, or reading forbidden telemetry files
test('EVT-0435 S2 board.mjs renders Real Time card with live elapsed and active build phase, safe empty state, HTML escaping, and forbidden telemetry exclusion', async () => {
	const mod = await load(BOARD);

	// 1. Empty / unstarted ledger renders cleanly without NaN, undefined, or crash.
	const emptyRoot = kitTemp.makeTemp('board-rt-empty-');
	git(emptyRoot, 'init', '-q', '-b', 'main');
	write(emptyRoot, 'kit.config.json', config());
	write(emptyRoot, SPEC, '# locked\n');
	const emptySum = mod.buildSummary(emptyRoot, { isKitRepo: true, now: Date.parse('2026-12-23T12:05:00.000Z') });
	assert.ok(emptySum.realTime && typeof emptySum.realTime === 'object', 'summary.realTime must exist');
	assert.equal(emptySum.realTime.status, 'waiting');
	assert.equal(emptySum.realTime.elapsedMs, null);
	assert.equal(typeof emptySum.realTime.phase, 'string');
	assert.ok(emptySum.realTime.phase.length > 0);
	const emptyHtml = mod.renderHtml(emptySum);
	assert.ok(emptyHtml.includes('Real Time'), 'empty HTML must render Real Time card');
	assert.ok(emptyHtml.includes('data-card="real-time"'), 'empty HTML must mark Real Time card');
	assert.ok(!/NaN/.test(emptyHtml), 'empty HTML must not contain NaN');
	assert.ok(!/\bundefined\b/.test(emptyHtml), 'empty HTML must not contain undefined');

	// 2. Active build-stage event shows live elapsed time and active phase.
	const activeRoot = project('B6');
	const startAt = '2026-12-23T12:00:00.000Z';
	const nowMs = Date.parse('2026-12-23T12:02:05.000Z');
	const events = [
		{ kind: 'fence-expand', at: TS, unit: 'U5', role: 'builder', file: 'src/widened.mjs', reason: 'needed', evRef: 'EVT-0435' },
		{ kind: 'build-stage', at: startAt, buildKey: 'v250-sr', stage: 'S2', detail: 'real-time-card' },
		{ kind: 'build-stage', at: '2026-12-23T12:01:30.000Z', buildKey: 'v250-sr', stage: 'S2-GREEN', detail: 'testing' },
	];
	write(activeRoot, '.git/kit-events.jsonl', jsonl(events));
	const activeSum = mod.buildSummary(activeRoot, { isKitRepo: true, now: nowMs });
	assert.equal(activeSum.realTime.status, 'active');
	assert.equal(activeSum.realTime.phase, 'S2-GREEN');
	assert.equal(activeSum.realTime.elapsedMs, 125000);
	assert.equal(activeSum.realTime.elapsed, '2m 05s');
	const activeHtml = mod.renderHtml(activeSum);
	assert.ok(activeHtml.includes('Real Time'), 'active HTML must render Real Time card');
	assert.ok(activeHtml.includes('2m 05s'), 'active HTML must show live elapsed time');
	assert.ok(activeHtml.includes('S2-GREEN'), 'active HTML must show active build phase');
	assert.ok(!/NaN/.test(activeHtml), 'active HTML must not contain NaN');
	assert.ok(!/\bundefined\b/.test(activeHtml), 'active HTML must not contain undefined');
	assert.ok(!activeHtml.includes(MARK), 'active HTML must not leak forbidden telemetry marker');
	assert.ok(!JSON.stringify(activeSum).includes(MARK), 'summary must not leak forbidden telemetry marker');

	// 3. Invalid timestamp in build-stage never yields NaN or crash.
	write(activeRoot, '.git/kit-events.jsonl', jsonl([{ kind: 'build-stage', at: 'not-a-date', buildKey: 'v250-bad', stage: 'S2' }]));
	const badTsSum = mod.buildSummary(activeRoot, { isKitRepo: true, now: nowMs });
	assert.equal(badTsSum.realTime.elapsedMs, null);
	const badTsHtml = mod.renderHtml(badTsSum);
	assert.ok(!/NaN/.test(badTsHtml), 'invalid timestamp must not produce NaN');
	assert.ok(!/\bundefined\b/.test(badTsHtml), 'invalid timestamp must not produce undefined');

	// 4. HTML escaping in phase/status/detail prevents XSS, and forbidden telemetry files stay rejected.
	const xssPayload = '<script>alert("xss")</script>';
	write(activeRoot, '.git/kit-events.jsonl', jsonl([{ kind: 'build-stage', at: startAt, buildKey: 'v250-xss', stage: xssPayload, detail: '<img src=x onerror=alert(1)>' }]));
	const xssSum = mod.buildSummary(activeRoot, { isKitRepo: true, now: nowMs });
	const xssHtml = mod.renderHtml(xssSum);
	assert.ok(!xssHtml.includes(xssPayload), 'raw script tag must not appear in HTML');
	assert.ok(xssHtml.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), 'escaped phase must appear in HTML'); // pin: 1
	const forgedHtml = mod.renderHtml({ ...emptySum, realTime: { status: '<b>bad</b>', phase: xssPayload, elapsedMs: Number.NaN, elapsed: '<i>x</i>' } });
	assert.ok(!forgedHtml.includes('<b>bad</b>'), 'raw status HTML must be escaped');
	assert.ok(!forgedHtml.includes('<i>x</i>'), 'raw elapsed HTML must be escaped');
	assert.ok(!/NaN/.test(forgedHtml), 'NaN elapsedMs must not leak into HTML');
	for (const name of mod.FORBIDDEN_TELEMETRY_FILES) {
		assert.throws(() => mod.streamCount(path.join(activeRoot, 'docs', 'ledger', name), { root: activeRoot, kind: 'findings' }), new RegExp(name.replace('.', '\\.')));
	}
});

// why: catches untagged historical unit-close events inflating elapsedMs for targetBuild, and finished builds staying active when runs.jsonl latest.ts is newer than live.at
test('EVT-0435 S2 realTimeFromState ignores untagged unit-close rows and reports idle when latest run is newer than live', async () => {
	const mod = await load(BOARD);
	const root = project('B6');
	const nowMs = Date.parse('2026-12-23T12:02:05.000Z');
	const startAt = '2026-12-23T12:00:00.000Z';

	// 1. Untagged unit-close rows from days earlier must not pollute startedAt/elapsedMs of the current targetBuild.
	write(root, '.git/kit-events.jsonl', jsonl([
		{ kind: 'unit-close', at: '2026-12-10T01:00:00.000Z', unit: 'U1', head: 'a'.repeat(40) },
		{ kind: 'build-stage', at: '2026-12-20T09:00:00.000Z', buildKey: 'older-build', stage: 'S2' },
		{ kind: 'build-stage', at: startAt, buildKey: 'v250-sr', stage: 'S0', detail: 'start' },
		{ kind: 'build-stage', at: '2026-12-23T12:01:00.000Z', buildKey: 'v250-sr', stage: 'S2', detail: 'working' },
	]));
	const activeSum = mod.buildSummary(root, { isKitRepo: true, now: nowMs });
	assert.ok(activeSum.realTime && typeof activeSum.realTime === 'object', 'buildSummary must return realTime');
	assert.equal(activeSum.realTime.status, 'active');
	assert.equal(activeSum.realTime.build, 'v250-sr');
	assert.equal(activeSum.realTime.startedAt, startAt);
	assert.equal(activeSum.realTime.elapsedMs, 125000);
	assert.equal(activeSum.realTime.elapsed, '2m 05s');

	// 2. When latest in runs.jsonl is newer than live.at, realTime.status must be 'idle' (not 'active').
	write(root, 'docs/ledger/runs.jsonl', jsonl([{
		ver: '2.0.0', build: 'v250-sr', ts: '2026-12-23T12:02:00.000Z', evRef: 'EVT-0435', cleanRun: true, cleanChecksTotal: 9, streak: 2, repN: 0, repUsd: 0, repPct: 0, hookP50: 1, hookP95: 2,
		contractFaults: 0, stage: 'closeout', kneeMaxPct: 40, airbags: 0, handoffs: 1, singleFamilyRoots: 0, redRejectedFp: 0, add: 10, del: 2, codeAdd: 6, testAdd: 4,
		auth: 'sub', apiUsd: 0, subEqUsd: 1.5, tokTurn: 1000, callTurn: 3, shChars: 200, subHitPct: 90, subCwTok: 100, exp: 1, l4: null,
	}]));
	const finishedSum = mod.buildSummary(root, { isKitRepo: true, now: nowMs });
	assert.equal(finishedSum.realTime.status, 'idle');
	assert.equal(finishedSum.realTime.elapsedMs, null);
	assert.equal(finishedSum.realTime.elapsed, 'not started');
	assert.equal(finishedSum.realTime.phase, 'closeout');
	const finishedHtml = mod.renderHtml(finishedSum);
	assert.ok(finishedHtml.includes('status: idle'), 'finished build HTML must show status: idle');
	assert.ok(!finishedHtml.includes('status: active'), 'finished build HTML must not show status: active');
});
