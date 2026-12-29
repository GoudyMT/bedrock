// Intake #226-C1 (DRIFT-EMIT): unit, integration, merge-gate binding, ci-fix emit, passkey-safe lock, recurrence, and adversarial tests.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const req = createRequire(import.meta.url);
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRIFT_CLI = path.join(SRC, 'user', 'kit-tools', 'drift-emit.mjs');
const LEDGER = path.join(SRC, 'user', 'kit-tools', 'ledger.mjs');
const LANES = path.join(SRC, 'user', 'kit-tools', 'lanes.mjs');
const CLOSEOUT = path.join(SRC, 'user', 'kit-tools', 'closeout.mjs');
const CIFIX = path.join(SRC, 'user', 'kit-tools', 'ci-fix.mjs');
const KIT_APPROVE = req(path.join(SRC, 'user', 'kit-tools', 'kit-approve.cjs'));

let _mods;
async function loadMods() {
	if (!_mods) {
		assert.ok(fs.existsSync(DRIFT_CLI), 'user/kit-tools/drift-emit.mjs must exist');
		const [drift, ledger, gate, closeoutMod] = await Promise.all([
			import(pathToFileURL(DRIFT_CLI).href),
			import(pathToFileURL(LEDGER).href),
			import(pathToFileURL(path.join(SRC, 'user', 'kit-tools', 'merge-gate.mjs')).href),
			import(pathToFileURL(CLOSEOUT).href),
		]);
		_mods = { drift, ledger, gate, closeoutMod };
	}
	return _mods;
}

const node = (cwd, args, extraEnv = {}) => spawnSync(process.execPath, args, {
	cwd,
	encoding: 'utf8',
	windowsHide: true,
	timeout: 60000,
	env: { ...process.env, ...extraEnv },
});
const git = (cwd, ...args) => {
	const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
		cwd,
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};
const write = (root, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
};

function makeLedgerRepo(prefix, ver = '2.6.2') {
	const dir = kitTemp.makeTemp(prefix);
	write(dir, 'VERSION', `${ver}\n`);
	for (const n of ['runs.jsonl', 'findings.jsonl', 'list-moves.jsonl', 'asks.jsonl']) write(dir, `docs/ledger/${n}`, '');
	return dir;
}

function makeGitLedgerRepo(prefix, ver = '2.6.2') {
	const dir = makeLedgerRepo(prefix, ver);
	git(dir, 'init', '-q', '-b', 'main');
	write(dir, 'src.mjs', '// initial\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	return dir;
}

function writeAnsweredYes(root, sid, acts) {
	const list = Array.isArray(acts) ? acts : [{ id: 'toolu_drift_yes', act: acts }];
	const home = kitTemp.makeTemp('drift-cifix-home-');
	const slug = fs.realpathSync.native(root).replace(/[^A-Za-z0-9]/g, '-');
	const file = path.join(home, 'projects', slug, `${sid}.jsonl`);
	const at = new Date().toISOString();
	const lines = [];
	for (const item of list) {
		const question = `May I run \`${item.act}\`?`;
		const questions = [{ question, header: 'Owner yes', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
		lines.push(
			{ type: 'assistant', isSidechain: false, timestamp: at, message: { content: [{ type: 'tool_use', id: item.id, name: 'AskUserQuestion', input: { questions } }] } },
			{ type: 'user', isSidechain: false, timestamp: at, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: 'Yes' } }, message: { content: [{ type: 'tool_result', tool_use_id: item.id, content: 'answered' }] } },
		);
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
	return { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: sid };
}

function makePasskeyFixture(prefix, ver = '2.6.2') {
	const T = KIT_APPROVE.testing;
	const port = 47992;
	const origin = `http://localhost:${port}`;
	const sha = (b) => crypto.createHash('sha256').update(b).digest();
	const b64u = (b) => Buffer.from(b).toString('base64url');
	const bytesHead = (n) => (n < 24 ? Buffer.from([0x40 + n]) : n < 256 ? Buffer.from([0x58, n]) : Buffer.from([0x59, n >> 8, n & 255]));
	const textCbor = (s) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);
	const cose = (x, y) => Buffer.concat([Buffer.from([0xa5, 0x01, 2, 0x03, 0x26, 0x20, 1, 0x21, 0x58, 32]), x, Buffer.from([0x22, 0x58, 32]), y]);
	const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
	const jwk = publicKey.export({ format: 'jwk' });
	const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
	const spkiHash = crypto.createHash('sha256').update(spkiDer).digest('hex');
	const credId = crypto.randomBytes(16);
	const credB64 = b64u(credId);
	const home = kitTemp.makeTemp(`${prefix}-home-`);
	const ap = T.makeApprover({ home });
	const beg = ap.beginEnroll();
	assert.equal(beg.ok, true, beg.why);
	const rpId = new URL(origin).hostname;
	const regKey = cose(Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url'));
	const regAuthData = Buffer.concat([sha(rpId), Buffer.from([0x45 | 0x18]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, credId.length]), credId, regKey]);
	const regObj = Buffer.concat([Buffer.from([0xa3]), textCbor('fmt'), textCbor('none'), textCbor('attStmt'), Buffer.from([0xa0]), textCbor('authData'), bytesHead(regAuthData.length), regAuthData]);
	const regClient = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: beg.challenge, origin }));
	const fin = ap.finishEnroll({ id: credB64, rawId: credB64, response: { attestationObject: b64u(regObj), clientDataJSON: b64u(regClient) } }, port);
	assert.equal(fin.ok, true, fin.why);

	const dir = makeGitLedgerRepo(prefix, ver);
	write(dir, 'kit.config.json', `${JSON.stringify({ version: ver, approvePubkeySha256: spkiHash }, null, 2)}\n`);
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'pin passkey');
	const baseSha = git(dir, 'rev-parse', 'HEAD');
	git(dir, 'update-ref', 'refs/remotes/origin/main', baseSha);
	git(dir, 'checkout', '-qb', 'feat/passkey-drift');

	const tap = (act) => {
		const action = T.actionOf('owner-act', [act], dir);
		assert.ok(action, `actionOf refused ${act}`);
		const r = ap.request(action);
		assert.equal(r.ok, true, r.why);
		const authData = Buffer.concat([sha(rpId), Buffer.from([0x05 | 0x18]), Buffer.alloc(4)]);
		const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: r.challenge, origin }));
		const sig = crypto.sign('sha256', Buffer.concat([authData, sha(client)]), { key: privateKey, dsaEncoding: 'der' });
		const sub = ap.submit({ id: credB64, rawId: credB64, response: { authenticatorData: b64u(authData), clientDataJSON: b64u(client), signature: b64u(sig) } }, port);
		assert.equal(sub.ok, true, sub.why);
		return r.challenge;
	};
	return { dir, home, tap };
}

// why: guards rule:instruments-and-evals - catches non-deterministic rootId drift across paraphrased builds, false token collisions, mangled relative paths, or missed ELOOP security errors
test('drift-emit computeRootId matches paraphrased faults, separates HTTP 403 and 500, preserves relative paths, and flags ELOOP', async () => {
	const { drift } = await loadMods();
	// Different paraphrased prose + line numbers + SHAs + versions -> identical rootId via structured key (guardTarget + ruleKey)
	const r1 = drift.computeRootId({
		stage: 'sweep',
		guardTarget: '.github/workflows/ci.yml:30',
		signature: 'Fix timeout-minutes cap in .github/workflows/ci.yml on v2.5.4 abcdef1234567890abcdef1234567890abcdef12',
	});
	const r2 = drift.computeRootId({
		stage: 'sweep',
		guardTarget: '.github\\workflows\\ci.yml:34',
		signature: 'Tighten timeout-minutes ceiling for CI workflow job on v2.6.0 1234567890abcdef1234567890abcdef12345678',
	});
	assert.equal(r1, r2, 'paraphrased fault on same target and rule key must produce identical rootId');
	assert.match(r1, /^DR-gate-ceiling-[0-9a-f]{12}$/);

	// Open category: brand-new unseen module auto-groups by basename slug without hardcoding.
	const rNew = drift.computeRootId({
		stage: 'sweep',
		guardTarget: 'user/kit-tools/quantum-widget.mjs:88',
		signature: 'missing boundary check on payload size',
	});
	assert.match(rNew, /^DR-quantum-widget-[0-9a-f]{12}$/);

	// Distinct HTTP status codes on the same file must NOT collapse to the same rootId (no catch-all uppercase match on HTTP).
	const r403 = drift.computeRootId({
		stage: 'sweep',
		guardTarget: 'user/kit-tools/board.mjs',
		signature: 'HTTP 403 forbidden response in user/kit-tools/board.mjs',
	});
	const r500 = drift.computeRootId({
		stage: 'sweep',
		guardTarget: 'user/kit-tools/board.mjs',
		signature: 'HTTP 500 internal error in user/kit-tools/board.mjs',
	});
	assert.notEqual(r403, r500, 'HTTP 403 and HTTP 500 on the same file must produce distinct rootIds');
	assert.equal(drift.extractRuleKey('HTTP 403 in user/kit-tools/board.mjs'), '');
	assert.equal(drift.extractRuleKey('R2-F4 in HEAD JSON CRLF'), '');
	assert.equal(drift.extractRuleKey('Fix BANNED_SEAT_RE regex check'), 'banned_seat_re');

	// Numbers (403 vs 500) and plain English hex-letter words (feedback, defaced) must NOT be stripped.
	const sig403 = drift.normalizeFaultSignature('HTTP 403 feedback on defaced payload at commit dc6c1f19');
	const sig500 = drift.normalizeFaultSignature('HTTP 500 feedback on defaced payload at commit 8529893b');
	assert.match(sig403, /403/);
	assert.match(sig403, /feedback/);
	assert.match(sig403, /defaced/);
	assert.match(sig403, /<sha>/);
	assert.notEqual(sig403, sig500, 'HTTP 403 and HTTP 500 must not collapse to the same signature');

	// Windows relative paths and URLs must NOT be mangled to <path>, while true drive and UNC host paths ARE stripped.
	assert.equal(drift.sanitizeAscii('fix bug in user\\kit-tools\\board.mjs'), 'fix bug in user\\kit-tools\\board.mjs');
	assert.equal(drift.sanitizeAscii('see https://example.com/x and http://localhost/y'), 'see https://example.com/x and http://localhost/y');
	assert.equal(drift.sanitizeAscii('leak at \\\\fileserver\\share\\secret.txt'), 'leak at <path>');
	const winHost = ['C:', 'Users', 'alice', 'secret.txt'].join('\\');
	assert.equal(drift.sanitizeAscii(`leak at ${winHost} and https://example.com/x`), 'leak at <path> and https://example.com/x');

	// Structured (guardTarget, ruleKey) pairs derive category strictly from ruleKey + guardTarget, NEVER prose signature.
	for (const [token, proseA, proseB] of [
		['ERR_MODULE_NOT_FOUND', 'hook schema timeout failure triggered ERR_MODULE_NOT_FOUND in loader', 'missing import raised ERR_MODULE_NOT_FOUND while loading'],
		['K392', 'secret budget symlink audit flagged K392 regression on dashboard', 'check K392 tripped during summary rendering'],
		['BANNED_SEAT_RE', 'recall schema hook check violated BANNED_SEAT_RE pattern', 'BANNED_SEAT_RE rejected seat line in board output'],
	]) {
		const a = drift.computeRootId({ stage: 'sweep', guardTarget: 'user/kit-tools/board.mjs:12', signature: proseA });
		const b = drift.computeRootId({ stage: 'sweep', guardTarget: 'user/kit-tools/board.mjs:99', signature: proseB });
		assert.equal(a, b, `${token} on user/kit-tools/board.mjs must keep identical rootId across paraphrased wording`);
		assert.match(a, /^DR-board-[0-9a-f]{12}$/, `${token} on board.mjs must derive category strictly from ruleKey + guardTarget`);
	}

	// Linux/macOS O_NOFOLLOW ELOOP errors must fail closed as filesystem security errors.
	assert.equal(drift.isFsSecurityError(Object.assign(new Error('too many levels'), { code: 'ELOOP' })), true);
	assert.equal(drift.isFsSecurityError(new Error('ELOOP: symbolic link loop detected')), true);
	assert.equal(drift.isFsSecurityError(new Error('plain json parse error')), false);
});

// why: guards rule:compact-ritual - catches broken closeout sync verdict mapping, timestamp drift, duplicate rows, or aborting halfway on a secret-shaped cifix row
test('drift-emit closeout sync maps fixed findings, keeps build date, skips secret rows cleanly, and passes ledger check', async () => {
	const { ledger } = await loadMods();
	const dir = makeLedgerRepo('drift-sync-', '2.6.2');
	const secret = ['ghp', '_', 'q'.repeat(36)].join('');
	write(dir, 'docs/builds/2.6.2.json', JSON.stringify({
		version: '2.6.2',
		date: '2026-12-20',
		sweep: { fixes: [{ finding: 'F1', id: 'F1' }] },
	}));
	write(dir, 'docs/builds/2.6.2.closeout.json', JSON.stringify({
		version: '2.6.2',
		head: 'a'.repeat(40),
		findings: [
			{ id: 'F1', severity: 'high', security: true, owner: false, text: 'Fix symlink check in user/kit-tools/skill-scan-core.mjs' },
			{ id: 'F2', severity: 'medium', security: false, owner: false, text: 'Tighten timeout-minutes cap in .github/workflows/ci.yml' },
		],
		tickets: ['F1', 'F2'],
	}));
	write(dir, 'docs/builds/2.6.2.cifix.jsonl', [
		JSON.stringify({ run: 100, key: 'tests/bad.test.mjs::secret', cause: 'code', fix: `leaked token ${secret} in fix note`, files: ['tests/bad.test.mjs'], attempt: 2, grant: 'g0', proof: { act: 'retry bad', at: 1797724800000 } }),
		JSON.stringify({ run: 0, key: 'gate:.github/workflows/ci.yml:timeout-minutes: 30', cause: 'env', fix: 'the owner accepted this gate line change', files: ['.github/workflows/ci.yml'], attempt: 1, grant: 'g1', proof: { act: 'ci-fix gate-yes .github/workflows/ci.yml:timeout-minutes: 30', at: 1797724805000 } }),
		JSON.stringify({ run: 101, key: 'tests/ledger.test.mjs::row cap', cause: 'pin', fix: 'update pinned assertion after schema update in test', files: ['tests/ledger.test.mjs'], attempt: 1 }),
	].join('\n') + '\n');

	const r1 = node(dir, [CLOSEOUT, 'sync', '--root', dir]);
	assert.equal(r1.status, 0, r1.stdout + r1.stderr);
	assert.match(r1.stderr, /drift-emit: note: skipped cifix ask line 1/i);

	const fRows = ledger.readLedger(path.join(dir, 'docs/ledger/findings.jsonl'), 'findings');
	const aRows = ledger.readLedger(path.join(dir, 'docs/ledger/asks.jsonl'), 'asks');
	assert.equal(fRows.ok, true, fRows.errors.join('; '));
	assert.equal(aRows.ok, true, aRows.errors.join('; '));
	const f1 = fRows.rows.find((r) => r.id === 'F1');
	const f2 = fRows.rows.find((r) => r.id === 'F2');
	assert.equal(f1.verdict, 'fixed', 'in-build fixed closeout finding maps to verdict fixed');
	assert.equal(f2.verdict, 'confirmed', 'unfixed closeout finding remains confirmed');
	assert.equal(f1.ts, '2026-12-20T00:00:00.000Z', 'closeout sync uses real build date');
	assert.equal(aRows.rows.length, 1, 'clean gate-yes row still emitted after secret row skipped');

	// Idempotent second run adds 0 duplicates.
	const r2 = node(dir, [CLOSEOUT, 'sync', '--root', dir]);
	assert.equal(r2.status, 0, r2.stdout + r2.stderr);
	assert.equal(ledger.readLedger(path.join(dir, 'docs/ledger/findings.jsonl'), 'findings').rows.length, fRows.rows.length);
	assert.equal(ledger.readLedger(path.join(dir, 'docs/ledger/asks.jsonl'), 'asks').rows.length, 1);

	const chk = node(dir, [LEDGER, 'check', '--dir', path.join(dir, 'docs/ledger')]);
	assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

// why: guards rule:finding-pipeline - catches lanes.mjs --emit-ledger breaking stdout, defaulting build to unversioned, diverging rootId from closeout sync, or dumping stack traces
test('lanes.mjs --emit-ledger defaults build from VERSION, matches closeout sync rootId on paraphrased text, and fails cleanly', async () => {
	const { drift, ledger } = await loadMods();
	const dir = makeLedgerRepo('drift-lanes-', '2.6.2');
	const sweepFile = path.join(dir, 'sweep.jsonl');
	fs.writeFileSync(sweepFile, [
		JSON.stringify({ id: 'F1', severity: 'high', status: 'open', where: '.github/workflows/ci.yml:30', claim: 'Fix timeout-minutes in ci.yml' }),
		JSON.stringify({ id: 'F2', severity: 'low', status: 'fixed', where: 'user/kit-tools/board.mjs:50', claim: 'already fixed' }),
	].join('\n') + '\n');

	// Omit --build and --evref so lanes.mjs reads VERSION (2.6.2) and defaults evRef to build-2.6.2
	const r = node(dir, [LANES, sweepFile, '--emit-ledger', dir]);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const outLines = r.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
	assert.equal(outLines.length, 1);
	assert.deepEqual(outLines[0].findings, ['F1']);

	const fRows = ledger.readLedger(path.join(dir, 'docs/ledger/findings.jsonl'), 'findings');
	assert.equal(fRows.ok, true);
	assert.equal(fRows.rows.length, 1);
	assert.equal(fRows.rows[0].build, '2.6.2');
	assert.equal(fRows.rows[0].evRef, 'build-2.6.2', 'lanes --emit-ledger must default evRef to build-<ver>');
	assert.equal(fRows.rows[0].guardTarget, '.github/workflows/ci.yml');

	// Paraphrased closeout.json for same target + rule token -> identical rootId (0 duplicate appended)
	write(dir, 'docs/builds/2.6.2.closeout.json', JSON.stringify({
		version: '2.6.2',
		head: 'a'.repeat(40),
		findings: [{ id: 'F99', severity: 'high', security: false, owner: false, text: 'Tighten timeout-minutes ceiling in .github/workflows/ci.yml' }],
		tickets: ['F99'],
	}));
	const syncRes = drift.syncBuildLedgers(dir, { build: '2.6.2' });
	assert.equal(syncRes.findingsEmitted, 0, 'paraphrased closeout finding dedupes against lanes finding by rootId');

	// R7 F1: closeout sync fixing a finding previously emitted as confirmed MUST append the fixed row (not drop as duplicate).
	write(dir, 'docs/builds/2.6.2.closeout.json', JSON.stringify({
		version: '2.6.2',
		head: 'a'.repeat(40),
		findings: [{ id: 'F1', severity: 'high', status: 'fixed', security: false, owner: false, text: 'Tighten timeout-minutes ceiling in .github/workflows/ci.yml' }],
		tickets: [],
	}));
	const fixSync = drift.syncBuildLedgers(dir, { build: '2.6.2' });
	assert.equal(fixSync.findingsEmitted, 1, 'confirmed -> fixed transition must emit the fixed finding row');
	const afterFixRows = ledger.readLedger(path.join(dir, 'docs/ledger/findings.jsonl'), 'findings').rows;
	assert.equal(afterFixRows[afterFixRows.length - 1].verdict, 'fixed');

	// Missing VERSION without --build fails cleanly with exit 2 and no raw stack trace
	const noVer = kitTemp.makeTemp('drift-lanes-nover-');
	write(noVer, 'docs/ledger/findings.jsonl', '');
	const bad = node(noVer, [LANES, sweepFile, '--emit-ledger', noVer]);
	assert.equal(bad.status, 2);
	assert.match(bad.stderr, /^lanes:/);
	assert.doesNotMatch(bad.stderr, /at main/);

	// Non-semver --build fails closed with exit 2
	for (const badVer of ['../bad', 'not-semver', '2.6.2-..']) {
		const badB = node(dir, [LANES, sweepFile, '--emit-ledger', dir, '--build', badVer]);
		assert.equal(badB.status, 2, `lanes --build ${badVer} must fail closed`);
		assert.match(badB.stderr, /invalid --build/i);
	}

	// Non-security ledger error (impossible cap) warns on stderr with lanes: note: and STILL outputs lanes JSONL
	const capDir = makeLedgerRepo('drift-lanes-cap-', '2.6.2');
	write(capDir, 'kit.config.json', JSON.stringify({ caps: { ledgerMaxBytes: 120, ledgerKeepRecent: 2 } }));
	const capRun = node(capDir, [LANES, sweepFile, '--emit-ledger', capDir]);
	assert.equal(capRun.status, 0, `ledger cap must not kill lane output: ${capRun.stdout}${capRun.stderr}`);
	assert.match(capRun.stderr, /lanes: note:/i);
	const capOut = capRun.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
	assert.equal(capOut.length, 1);
	assert.deepEqual(capOut[0].findings, ['F1']);

	// Security error (hardlink on findings.jsonl) STILL fails closed with exit 2 and no stdout (never silently skipped)
	const hlLaneDir = makeLedgerRepo('drift-lanes-hl-', '2.6.2');
	const hlLaneOut = path.join(kitTemp.makeTemp('drift-lanes-hl-out-'), 'other.jsonl');
	fs.writeFileSync(hlLaneOut, '');
	fs.rmSync(path.join(hlLaneDir, 'docs/ledger/findings.jsonl'));
	fs.linkSync(hlLaneOut, path.join(hlLaneDir, 'docs/ledger/findings.jsonl'));
	const hlRun = node(hlLaneDir, [LANES, sweepFile, '--emit-ledger', hlLaneDir]);
	assert.equal(hlRun.status, 2, 'hardlinked ledger must fail closed in lanes --emit-ledger');
	assert.equal(hlRun.stdout, '', 'failed-closed lanes must not emit lane stdout');
});

// why: guards rule:fix-round-limit - catches ci-fix.mjs diagnose and gate-yes failing to emit ledger rows, writing half-done cifix state on symlink/hardlink, or silently swallowing emit errors
test('ci-fix.mjs diagnose and gate-yes emit ledger rows, block symlinks before cifix write, and warn on corrupt ledger', async () => {
	const { drift, ledger } = await loadMods();
	// 1. cmdDiagnose happy path
	const dir = makeGitLedgerRepo('drift-cifix-diag-', '2.6.2');
	const head = git(dir, 'rev-parse', 'HEAD');
	write(dir, '.git/kit-ci-state.json', JSON.stringify({
		verdict: 'red',
		sha: head,
		run: 42,
		settled: true,
		failed: [{ n: 1, name: 'unit', key: 'tests/board.test.mjs::timeout-minutes', kind: 'diagnose', file: 'src.mjs' }],
	}));
	const d1 = node(dir, [CIFIX, 'diagnose', '1', '--cause', 'code', '--fix', 'repair the timeout-minutes check in src.mjs cleanly', '--files', 'src.mjs']);
	assert.equal(d1.status, 0, d1.stdout + d1.stderr);
	const fRows = ledger.readLedger(path.join(dir, 'docs/ledger/findings.jsonl'), 'findings');
	assert.equal(fRows.ok, true);
	assert.equal(fRows.rows.length, 1);
	assert.equal(fRows.rows[0].stage, 'ci');
	assert.equal(fRows.rows[0].guardTarget, 'src.mjs');

	// 2. cmdGateYes happy path with TWO distinct toolu_01... grants in the SAME build (no prefix collision)
	const gDir = makeGitLedgerRepo('drift-cifix-gate-', '2.6.2');
	const sid = '5f1c2d3e-4a5b-4c6d-8e7f-900112233445';
	const act1 = 'ci-fix gate-yes .github/workflows/ci.yml:timeout-minutes: 30';
	const act2 = 'ci-fix gate-yes tests/kit-install.test.mjs:timeout: 30000,';
	const grant1 = 'toolu_01NGfFs9aabbccdd1122';
	const grant2 = 'toolu_01ABCxyz998877665544';
	const env = writeAnsweredYes(gDir, sid, [
		{ id: grant1, act: act1 },
		{ id: grant2, act: act2 },
	]);
	const g1 = node(gDir, [CIFIX, 'gate-yes', '.github/workflows/ci.yml', 'timeout-minutes: 30'], env);
	assert.equal(g1.status, 0, g1.stdout + g1.stderr);
	const g2 = node(gDir, [CIFIX, 'gate-yes', 'tests/kit-install.test.mjs', 'timeout: 30000,'], env);
	assert.equal(g2.status, 0, g2.stdout + g2.stderr);
	const aRows = ledger.readLedger(path.join(gDir, 'docs/ledger/asks.jsonl'), 'asks');
	assert.equal(aRows.ok, true);
	assert.equal(aRows.rows.length, 2, 'two distinct toolu_01... grants in same build must both emit to asks.jsonl');
	assert.deepEqual(
		aRows.rows.map((r) => r.id),
		[drift.askIdForGrant('2.6.2', grant1), drift.askIdForGrant('2.6.2', grant2)],
		'ask ids must use sha256(ok.id).slice(0,8) to avoid toolu_01 prefix collisions'
	);
	const syncAfterGate = drift.syncBuildLedgers(gDir, { build: '2.6.2' });
	assert.equal(syncAfterGate.asksEmitted, 0, 'closeout sync must dedupe against live ci-fix asks using matching hashed ids');

	// 2a. Two distinct toolu_01... grants sharing the EXACT SAME bare act text ("timeout-minutes: 30") must BOTH emit
	const sameActDir = makeLedgerRepo('drift-same-act-', '2.6.2');
	const sameGrant1 = 'toolu_01SameActGrantAAAA1111';
	const sameGrant2 = 'toolu_01SameActGrantBBBB2222';
	const e1 = drift.emitAskRow(sameActDir, {
		id: drift.askIdForGrant('2.6.2', sameGrant1),
		build: '2.6.2',
		evRef: 'gate-1',
		kind: 'ruling',
		askText: 'timeout-minutes: 30',
		rootCause: 'owner approved gate line change in .github/workflows/ci.yml',
		guardTarget: '.github/workflows/ci.yml',
	});
	const e2 = drift.emitAskRow(sameActDir, {
		id: drift.askIdForGrant('2.6.2', sameGrant2),
		build: '2.6.2',
		evRef: 'gate-2',
		kind: 'ruling',
		askText: 'timeout-minutes: 30',
		rootCause: 'owner approved gate line change in .github/workflows/ci.yml',
		guardTarget: '.github/workflows/ci.yml',
	});
	assert.equal(e1.emitted, true);
	assert.equal(e2.emitted, true, 'distinct grant id sharing the same act text must also emit');
	const e2Dup = drift.emitAskRow(sameActDir, {
		id: drift.askIdForGrant('2.6.2', sameGrant2),
		build: '2.6.2',
		evRef: 'gate-2',
		kind: 'ruling',
		askText: 'timeout-minutes: 30',
		rootCause: 'owner approved gate line change in .github/workflows/ci.yml',
		guardTarget: '.github/workflows/ci.yml',
	});
	assert.equal(e2Dup.emitted, false);
	assert.equal(e2Dup.duplicate, true);
	const sameRows = ledger.readLedger(path.join(sameActDir, 'docs/ledger/asks.jsonl'), 'asks');
	assert.equal(sameRows.ok, true);
	assert.equal(sameRows.rows.length, 2);
	assert.equal(sameRows.rows[0].askSha256, sameRows.rows[1].askSha256);
	assert.notEqual(sameRows.rows[0].id, sameRows.rows[1].id);
	// Missing explicit id still dedupes by askSha256
	const noIdDir = makeLedgerRepo('drift-noid-ask-', '2.6.2');
	assert.equal(drift.emitAskRow(noIdDir, { build: '2.6.2', evRef: 'g1', kind: 'ruling', askText: 'timeout-minutes: 30', rootCause: 'owner approved gate line change in ci.yml', guardTarget: '.github/workflows/ci.yml' }).emitted, true);
	assert.equal(drift.emitAskRow(noIdDir, { build: '2.6.2', evRef: 'g2', kind: 'ruling', askText: 'timeout-minutes: 30', rootCause: 'owner approved gate line change in ci.yml', guardTarget: '.github/workflows/ci.yml' }).duplicate, true);

	// 2b. SPOF-12 lock fault on cmdGateYes exits 2 cleanly and writes neither cifix.jsonl nor asks.jsonl
	const lockDir = makeGitLedgerRepo('drift-cifix-lock-', '2.6.2');
	const lockTarget = path.join(lockDir, '.git', 'link-target');
	if (process.platform === 'win32') fs.mkdirSync(lockTarget);
	else fs.writeFileSync(lockTarget, 'precious');
	fs.symlinkSync(lockTarget, path.join(lockDir, '.git', 'kit-fix-rounds.lock'), process.platform === 'win32' ? 'junction' : 'file');
	const lockEnv = writeAnsweredYes(lockDir, sid, act1);
	const l1 = node(lockDir, [CIFIX, 'gate-yes', '.github/workflows/ci.yml', 'timeout-minutes: 30'], lockEnv);
	assert.equal(l1.status, 2, `cmdGateYes SPOF-12 lock fault must exit 2: ${l1.stdout}${l1.stderr}`);
	assert.equal(fs.existsSync(path.join(lockDir, 'docs/builds/2.6.2.cifix.jsonl')), false);
	assert.equal(ledger.readLedger(path.join(lockDir, 'docs/ledger/asks.jsonl'), 'asks').rows.length, 0);

	// 3. Corrupt ledger prints stderr note instead of silently swallowing
	const cDir = makeGitLedgerRepo('drift-cifix-corrupt-', '2.6.2');
	const cHead = git(cDir, 'rev-parse', 'HEAD');
	write(cDir, 'docs/ledger/findings.jsonl', '{corrupt json\n');
	write(cDir, '.git/kit-ci-state.json', JSON.stringify({
		verdict: 'red',
		sha: cHead,
		run: 43,
		settled: true,
		failed: [{ n: 1, name: 'unit', key: 'tests/board.test.mjs::corrupt', kind: 'diagnose', file: 'src.mjs' }],
	}));
	const c1 = node(cDir, [CIFIX, 'diagnose', '1', '--cause', 'code', '--fix', 'repair the parser edge case in src.mjs cleanly', '--files', 'src.mjs']);
	assert.equal(c1.status, 0, c1.stdout + c1.stderr);
	assert.match(c1.stderr, /ci-fix: note:.*drift ledger row.*not written/i);

	// 4. Hardlink on asks.jsonl refuses BEFORE writing cifix.jsonl (no half-done state)
	const hDir = makeGitLedgerRepo('drift-cifix-hardlink-', '2.6.2');
	const outside = kitTemp.makeTemp('drift-cifix-out-');
	const outsideFile = path.join(outside, 'other.jsonl');
	fs.writeFileSync(outsideFile, '');
	fs.rmSync(path.join(hDir, 'docs/ledger/asks.jsonl'));
	fs.linkSync(outsideFile, path.join(hDir, 'docs/ledger/asks.jsonl'));
	const hEnv = writeAnsweredYes(hDir, sid, act1);
	const h1 = node(hDir, [CIFIX, 'gate-yes', '.github/workflows/ci.yml', 'timeout-minutes: 30'], hEnv);
	assert.notEqual(h1.status, 0, 'hardlinked asks.jsonl must be refused');
	assert.equal(fs.existsSync(path.join(hDir, 'docs/builds/2.6.2.cifix.jsonl')), false, 'cifix.jsonl must not be written when ledger check fails');
});

// why: guards rule:security-standards - catches hardlinked ledger refusal burning an ES256 passkey receipt in ci-fix gate-yes or diagnose
test('ci-fix.mjs passkey lock refuses hardlinked ledgers without burning kit-approve-spent.jsonl in gate-yes and diagnose', async () => {
	const { drift, ledger } = await loadMods();
	// 1. cmdGateYes passkey-safe lock check
	const { dir: gDir, home: gHome, tap: gTap } = makePasskeyFixture('drift-pk-gate-', '2.6.2');
	const gAct = 'ci-fix gate-yes .github/workflows/ci.yml:timeout-minutes: 30';
	const gCh = gTap(gAct);
	const outside = kitTemp.makeTemp('drift-pk-out-');
	const extAsks = path.join(outside, 'asks-ext.jsonl');
	fs.writeFileSync(extAsks, '');
	fs.rmSync(path.join(gDir, 'docs/ledger/asks.jsonl'));
	fs.linkSync(extAsks, path.join(gDir, 'docs/ledger/asks.jsonl'));
	const refused = node(gDir, [CIFIX, 'gate-yes', '.github/workflows/ci.yml', 'timeout-minutes: 30'], { CLAUDE_CONFIG_DIR: gHome });
	assert.equal(refused.status, 1, `hardlinked asks.jsonl must refuse: ${refused.stdout}${refused.stderr}`);
	assert.equal(fs.existsSync(path.join(gDir, '.git/kit-guard/kit-approve-spent.jsonl')), false, 'hardlink refusal must NOT burn passkey challenge');
	assert.equal(fs.existsSync(path.join(gDir, 'docs/builds/2.6.2.cifix.jsonl')), false, 'hardlink refusal must NOT write cifix.jsonl');
	// Restore plain asks.jsonl and verify the unspent passkey still works and emits both cifix.jsonl and asks.jsonl
	fs.rmSync(path.join(gDir, 'docs/ledger/asks.jsonl'));
	write(gDir, 'docs/ledger/asks.jsonl', '');
	const ok = node(gDir, [CIFIX, 'gate-yes', '.github/workflows/ci.yml', 'timeout-minutes: 30'], { CLAUDE_CONFIG_DIR: gHome });
	assert.equal(ok.status, 0, `unburned passkey must succeed after hardlink removed: ${ok.stdout}${ok.stderr}`);
	assert.equal(fs.existsSync(path.join(gDir, '.git/kit-guard/kit-approve-spent.jsonl')), true);
	const aRows = ledger.readLedger(path.join(gDir, 'docs/ledger/asks.jsonl'), 'asks');
	assert.equal(aRows.ok, true);
	assert.equal(aRows.rows.length, 1);
	assert.equal(aRows.rows[0].id, drift.askIdForGrant('2.6.2', `m7:${gCh}`));

	// 2. cmdDiagnose attempt-2 passkey-safe lock check
	const { dir: dDir, home: dHome, tap: dTap } = makePasskeyFixture('drift-pk-diag-', '2.6.2');
	const dHead = git(dDir, 'rev-parse', 'HEAD');
	const itemKey = 'tests/board.test.mjs::timeout-minutes';
	write(dDir, 'docs/builds/2.6.2.cifix.jsonl', `${JSON.stringify({ run: 41, key: itemKey, cause: 'code', fix: 'first attempt fix for timeout check in src.mjs', files: ['src.mjs'], attempt: 1 })}\n`);
	write(dDir, '.git/kit-ci-state.json', JSON.stringify({
		verdict: 'red',
		sha: dHead,
		run: 42,
		settled: true,
		failed: [{ n: 1, name: 'unit', key: itemKey, kind: 'diagnose', file: 'src.mjs' }],
	}));
	const dCh = dTap(`ci-fix attempt-2 ${itemKey}`);
	const extDiag = path.join(outside, 'diag-asks-ext.jsonl');
	fs.writeFileSync(extDiag, '');
	fs.rmSync(path.join(dDir, 'docs/ledger/asks.jsonl'));
	fs.linkSync(extDiag, path.join(dDir, 'docs/ledger/asks.jsonl'));
	const refusedDiag = node(dDir, [CIFIX, 'diagnose', '1', '--cause', 'code', '--fix', 'second attempt fix for timeout check in src.mjs', '--files', 'src.mjs', '--grant', `m7:${dCh}`], { CLAUDE_CONFIG_DIR: dHome });
	assert.equal(refusedDiag.status, 1, `hardlinked asks.jsonl must refuse diagnose attempt 2: ${refusedDiag.stdout}${refusedDiag.stderr}`);
	assert.equal(fs.existsSync(path.join(dDir, '.git/kit-guard/kit-approve-spent.jsonl')), false, 'diagnose hardlink refusal must NOT burn passkey challenge');
	assert.equal(fs.existsSync(path.join(dDir, '.git/kit-fix-rounds.jsonl')), false, 'diagnose hardlink refusal must NOT write rounds ledger');
	fs.rmSync(path.join(dDir, 'docs/ledger/asks.jsonl'));
	write(dDir, 'docs/ledger/asks.jsonl', '');
	const okDiag = node(dDir, [CIFIX, 'diagnose', '1', '--cause', 'code', '--fix', 'second attempt fix for timeout check in src.mjs', '--files', 'src.mjs', '--grant', `m7:${dCh}`], { CLAUDE_CONFIG_DIR: dHome });
	assert.equal(okDiag.status, 0, `unburned passkey must succeed in diagnose after hardlink removed: ${okDiag.stdout}${okDiag.stderr}`);
	assert.equal(fs.existsSync(path.join(dDir, '.git/kit-guard/kit-approve-spent.jsonl')), true);
	assert.equal(ledger.readLedger(path.join(dDir, 'docs/ledger/findings.jsonl'), 'findings').rows.length, 1);
	assert.equal(ledger.readLedger(path.join(dDir, 'docs/ledger/asks.jsonl'), 'asks').rows.length, 1);
});

// why: guards rule:ci-gate - catches post-sweep docs/ledger appends and rollupLedger archive outputs breaking merge-gate codeTreeSha or sweepBindFaults
test('merge-gate bindKey and sweepBindFaults allow post-sweep ledger appends and rollup archives while still catching post-sweep code edits', async () => {
	const { drift, gate, closeoutMod } = await loadMods();
	assert.deepEqual(gate.RECORD_PATHS('2.6.2'), closeoutMod.RECORD_PATHS('2.6.2'), 'merge-gate and closeout RECORD_PATHS must stay identical');
	const dir = makeGitLedgerRepo('drift-merge-gate-', '2.6.1');
	const gitRun = (...a) => spawnSync('git', [...a], { cwd: dir, encoding: 'utf8', windowsHide: true });
	const base = git(dir, 'rev-parse', 'HEAD');
	write(dir, 'src.mjs', '// feature change\n');
	write(dir, 'kit.config.json', JSON.stringify({ caps: { ledgerMaxBytes: 1200, ledgerKeepRecent: 1 } }));
	write(dir, 'VERSION', '2.6.2\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'feature');
	const swept = git(dir, 'rev-parse', 'HEAD');

	// Post-sweep appends + rollupLedger on BOTH findings and asks (writing .archive.json and archive/*.jsonl.gz)
	// must leave codeTreeSha identical and sweepBindFaults empty.
	for (let i = 1; i <= 7; i++) {
		drift.emitFindingRow(dir, {
			id: `F-${i}`,
			build: `2.6.${i}`,
			evRef: `build-2.6.${i}`,
			stage: 'sweep',
			severity: 'high',
			verdict: 'fixed',
			guardTarget: `user/kit-tools/mod-${i}.mjs`,
			signature: `post-sweep ledger rollup finding number ${i} with unique body`,
		});
		drift.emitAskRow(dir, {
			id: drift.askIdForGrant(`2.6.${i}`, `toolu_01RollupGrant${i}`),
			build: `2.6.${i}`,
			evRef: `build-2.6.${i}`,
			kind: 'ruling',
			askText: `ci-fix gate-yes mod-${i}.mjs:timeout-minutes: ${30 + i}`,
			rootCause: `owner approved gate line change in user/kit-tools/mod-${i}.mjs`,
			guardTarget: `user/kit-tools/mod-${i}.mjs`,
		});
	}
	for (const rel of [
		'docs/ledger/findings.jsonl.archive.json',
		'docs/ledger/asks.jsonl.archive.json',
		'docs/ledger/archive/findings.jsonl.gz',
		'docs/ledger/archive/asks.jsonl.gz',
	]) {
		assert.equal(fs.existsSync(path.join(dir, rel)), true, `expected rollup archive output ${rel}`);
	}
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'post-sweep ledger sync and rollup');
	const afterLedger = git(dir, 'rev-parse', 'HEAD');

	assert.equal(gate.bindKey(gitRun, afterLedger, base).codeTreeSha, gate.bindKey(gitRun, swept, base).codeTreeSha, 'ledger appends and rollup archives must not move codeTreeSha');
	assert.deepEqual(gate.sweepBindFaults({ git: gitRun, head: afterLedger, sweepSha: swept, baseRef: base }).faults, [], 'ledger appends and rollup archives must not fault sweepBindFaults');

	// R15 F1: non-ledger code files placed under docs/ledger/ MUST move codeTreeSha and fault sweepBindFaults, and non-record files under docs/builds/ MUST fault sweepBindFaults.
	for (const [smuggled, movesCodeSha] of [['docs/ledger/evil.mjs', true], ['docs/ledger/archive/payload.js', true], ['docs/builds/2.6.2.hook.mjs', false]]) {
		write(dir, smuggled, '// smuggled code\n');
		git(dir, 'add', '-A');
		git(dir, 'commit', '-q', '-m', `smuggle ${smuggled}`);
		const smuggledHead = git(dir, 'rev-parse', 'HEAD');
		if (movesCodeSha) {
			assert.notEqual(gate.bindKey(gitRun, smuggledHead, base).codeTreeSha, gate.bindKey(gitRun, swept, base).codeTreeSha, `${smuggled} must move codeTreeSha`);
		}
		assert.ok(gate.sweepBindFaults({ git: gitRun, head: smuggledHead, sweepSha: swept, baseRef: base }).faults.length > 0, `${smuggled} must fault sweepBindFaults`);
		git(dir, 'reset', '--hard', afterLedger);
	}

	// A post-sweep code change MUST still move codeTreeSha and fault sweepBindFaults.
	write(dir, 'src.mjs', '// sneaky post-sweep edit\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'sneaky edit');
	const afterCode = git(dir, 'rev-parse', 'HEAD');
	assert.notEqual(gate.bindKey(gitRun, afterCode, base).codeTreeSha, gate.bindKey(gitRun, swept, base).codeTreeSha);
	assert.ok(gate.sweepBindFaults({ git: gitRun, head: afterCode, sweepSha: swept, baseRef: base }).faults.length > 0);
});

// why: guards rule:security-standards - catches secret leaks, host-path leaks, oversized rows, or symlink and hardlink escapes on emission
test('drift-emit blocks secrets, strips host paths, respects 512B cap, and fails closed on symlinks and hardlinks', async () => {
	const { drift } = await loadMods();
	const dir = makeLedgerRepo('drift-adv-', '2.6.2');
	const secret = ['ghp', '_', 'z'.repeat(36)].join('');
	const hostPath = ['C:', 'Users', 'alice', 'secret.txt'].join('\\');

	assert.throws(() => drift.emitAskRow(dir, {
		build: '2.6.2',
		evRef: 'EVT-226',
		kind: 'ruling',
		askText: 'approve gate change',
		rootCause: `leaked token ${secret} in build script`,
		guardTarget: 'user/kit-tools/ci-fix.mjs',
	}), /secret/i);

	const res = drift.emitFindingRow(dir, {
		build: '2.6.2',
		evRef: 'EVT-226',
		stage: 'ci',
		severity: 'high',
		guardTarget: hostPath,
		signature: `crash at ${hostPath} with ${'x'.repeat(600)}`,
	});
	assert.equal(res.emitted, true);
	assert.equal(res.row.guardTarget, '-');
	assert.ok(Buffer.byteLength(JSON.stringify(res.row)) <= 512);

	// Hardlink fail-closed (never silently skipped)
	const hlRepo = makeLedgerRepo('drift-hl-', '2.6.2');
	const hlOther = path.join(kitTemp.makeTemp('drift-hl-out-'), 'target.jsonl');
	fs.writeFileSync(hlOther, '');
	fs.rmSync(path.join(hlRepo, 'docs/ledger/findings.jsonl'));
	fs.linkSync(hlOther, path.join(hlRepo, 'docs/ledger/findings.jsonl'));
	assert.throws(() => drift.emitFindingRow(hlRepo, {
		build: '2.6.2',
		evRef: 'EVT-226',
		stage: 'ci',
		severity: 'medium',
		guardTarget: 'user/kit-tools/board.mjs',
		signature: 'hardlink escape test',
	}), /hardlink|nlink/i);

	// Symlink/junction fail-closed (never silently skipped)
	const symRepo = kitTemp.makeTemp('drift-sym-');
	const outside = kitTemp.makeTemp('drift-outside-');
	write(outside, 'findings.jsonl', '');
	fs.mkdirSync(path.join(symRepo, 'docs'), { recursive: true });
	fs.symlinkSync(outside, path.join(symRepo, 'docs', 'ledger'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.throws(() => drift.emitFindingRow(symRepo, {
		build: '2.6.2',
		evRef: 'EVT-226',
		stage: 'ci',
		severity: 'medium',
		guardTarget: 'user/kit-tools/board.mjs',
		signature: 'symlink escape test',
	}), /symlink|junction/i);
});

// why: guards rule:security-standards - catches path traversal in --build or symlinked docs/builds inputs escaping the repo during sync
test('drift-emit sync rejects non-semver traversal in --build and fails closed on symlinked docs/builds inputs', async () => {
	const { drift } = await loadMods();
	const dir = makeLedgerRepo('drift-trav-', '2.6.2');
	const cliBad = node(dir, [DRIFT_CLI, 'sync', '--root', dir, '--build', '../../etc/passwd']);
	assert.equal(cliBad.status, 1, `--build traversal must fail: ${cliBad.stdout}${cliBad.stderr}`);
	assert.match(cliBad.stderr, /invalid build version/i);
	assert.throws(() => drift.syncBuildLedgers(dir, { build: '..\\..\\etc\\passwd' }), /invalid build version/i);
	assert.throws(() => drift.syncBuildLedgers(dir, { build: '2.6.2-..' }), /invalid build version/i);

	// Symlinked docs/builds directory fails closed on read
	const symBuildRepo = makeLedgerRepo('drift-symbuild-', '2.6.2');
	const outsideBuilds = kitTemp.makeTemp('drift-outbuilds-');
	write(outsideBuilds, '2.6.2.closeout.json', JSON.stringify({ version: '2.6.2', findings: [{ id: 'F1', severity: 'high', text: 'escaped file' }] }));
	fs.symlinkSync(outsideBuilds, path.join(symBuildRepo, 'docs', 'builds'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.throws(() => drift.syncBuildLedgers(symBuildRepo, { build: '2.6.2' }), /symlink|junction|escapes/i);
});

// why: guards rule:instruments-and-evals - catches unbounded ledger appends exceeding caps.ledgerMaxBytes instead of rolling up or refusing cleanly
test('drift-emit enforces caps.ledgerMaxBytes by rolling up via rollupLedger and refusing impossible cap overflows', async () => {
	const { drift } = await loadMods();
	const dir = makeLedgerRepo('drift-cap-', '2.6.2');
	write(dir, 'kit.config.json', JSON.stringify({ caps: { ledgerMaxBytes: 1200, ledgerKeepRecent: 2 } }));
	for (let i = 1; i <= 6; i++) {
		const res = drift.emitFindingRow(dir, {
			id: `F-CAP-${i}`,
			build: `2.6.${i}`,
			evRef: `build-2.6.${i}`,
			stage: 'sweep',
			severity: 'medium',
			guardTarget: `user/kit-tools/mod-${i}.mjs`,
			signature: `distinct cap test finding number ${i} with unique text`,
		});
		assert.equal(res.emitted, true);
	}
	const fPath = path.join(dir, 'docs', 'ledger', 'findings.jsonl');
	assert.ok(fs.statSync(fPath).size <= 1200, 'findings.jsonl must stay within caps.ledgerMaxBytes after rollup');
	assert.equal(fs.existsSync(path.join(dir, 'docs', 'ledger', 'archive', 'findings.jsonl.gz')), true, 'older rows must roll into archive/findings.jsonl.gz');
	const chk = node(dir, [LEDGER, 'check', '--dir', path.join(dir, 'docs/ledger')]);
	assert.equal(chk.status, 0, chk.stdout + chk.stderr);

	// When cap is too small even after rollup, emitFindingRow throws before exceeding cap.
	const tight = makeLedgerRepo('drift-cap-tight-', '2.6.2');
	write(tight, 'kit.config.json', JSON.stringify({ caps: { ledgerMaxBytes: 300, ledgerKeepRecent: 10 } }));
	drift.emitFindingRow(tight, { id: 'F-T1', build: '2.6.2', evRef: 'b1', stage: 'sweep', severity: 'low', guardTarget: 'user/kit-tools/a.mjs', signature: 'first tight finding' });
	assert.throws(() => drift.emitFindingRow(tight, { id: 'F-T2', build: '2.6.2', evRef: 'b2', stage: 'sweep', severity: 'low', guardTarget: 'user/kit-tools/b.mjs', signature: 'second tight finding' }), /ledgerMaxBytes/i);
	assert.ok(fs.statSync(path.join(tight, 'docs', 'ledger', 'findings.jsonl')).size <= 300);

	// Hardlink on rollup archive sibling (.archive.json / .tmp) fails closed BEFORE rollupLedger writes.
	const sibRepo = makeLedgerRepo('drift-cap-sib-', '2.6.2');
	write(sibRepo, 'kit.config.json', JSON.stringify({ caps: { ledgerMaxBytes: 300, ledgerKeepRecent: 1 } }));
	drift.emitFindingRow(sibRepo, { id: 'F-S1', build: '2.6.1', evRef: 'b1', stage: 'sweep', severity: 'low', guardTarget: 'user/kit-tools/a.mjs', signature: 'first sibling safety finding' });
	const sibOut = path.join(kitTemp.makeTemp('drift-sib-out-'), 'ext.json');
	fs.writeFileSync(sibOut, '{}');
	fs.linkSync(sibOut, path.join(sibRepo, 'docs', 'ledger', 'findings.jsonl.archive.json'));
	assert.throws(() => drift.emitFindingRow(sibRepo, { id: 'F-S2', build: '2.6.2', evRef: 'b2', stage: 'sweep', severity: 'low', guardTarget: 'user/kit-tools/b.mjs', signature: 'second sibling safety finding triggering rollup' }), /hardlink|nlink/i);
});
