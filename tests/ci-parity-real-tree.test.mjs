// EVT-0421: real-tree verify.mjs --ci-parity smoke on a detached PR checkout normalized by ci.yml's PR main ref parity.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const KIT = fileURLToPath(new URL('..', import.meta.url));
const VERIFY = path.join(KIT, 'scripts', 'verify.mjs');

function cleanEnv() {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (!/^(?:GIT_|KIT_|BASE_SHA$|PR_BASE$|PR_HEAD$|NODE_TEST_CONTEXT$)/i.test(k)) env[k] = v;
	}
	return env;
}

function findBash() {
	if (process.platform !== 'win32') return 'bash';
	let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
	for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
	return path.join(d, 'bin', 'bash.exe');
}

function extractRefParityScript(ciText) {
	const unitJob = ciText.split(/^  unit-tests:$/m)[1]?.split(/^  [a-z-]+:$/m)[0] || '';
	const stepBody = unitJob.split('- name: PR main ref parity\n')[1]?.split(/\n\s+- (?:name|uses):/)[0] || '';
	const lines = stepBody.split('\n');
	const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
	if (at < 0) return '';
	const indent = lines[at].match(/^\s*/)[0].length + 2;
	const block = [];
	for (const l of lines.slice(at + 1)) {
		if (l.trim() === '') { block.push(''); continue; }
		if (l.length < indent || l.slice(0, indent).trim() !== '') break;
		block.push(l.slice(indent));
	}
	return block.join('\n').trim();
}

// why: guards rule:ci-gate (EVT-0421: real-tree verify.mjs --ci-parity unpacks HEAD so dirty working-tree stubs never fail build-fresh, and ci.yml normalizes refs/heads/main on PR checkouts)
// planted: {"file":"scripts/verify.mjs","was":"BUILD_FRESH, kitScript, headDir]","to":"BUILD_FRESH, kitScript, root]"}
test('EVT-0421 real-tree verify.mjs --ci-parity passes build-fresh with dirty owner-yes.cjs stub after PR main ref parity', () => {
	const ciText = fs.readFileSync(path.join(KIT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
	const refScript = extractRefParityScript(ciText);
	assert.ok(refScript.includes('git branch -f main'), 'ci.yml unit-tests must carry the PR main ref parity step');

	const dir = kitTemp.makeTemp('evt0421-real-tree-');
	const clone = path.join(dir, 'repo');
	const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=.none', ...args], {
		cwd,
		env: cleanEnv(),
		encoding: 'utf8',
		timeout: 120000,
		maxBuffer: 1 << 26,
	});

	const cl = git(dir, 'clone', '--quiet', '--no-hardlinks', KIT, clone);
	assert.equal(cl.status, 0, `clone failed: ${cl.stderr}`);
	const headSha = git(clone, 'rev-parse', 'HEAD').stdout.trim();
	assert.match(headSha, /^[0-9a-f]{40}$/);

	// Simulate a GitHub Actions PR checkout: detached HEAD, no local refs/heads/main.
	assert.equal(git(clone, 'checkout', '--quiet', '--detach', 'HEAD').status, 0);
	const curBranch = git(clone, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').stdout.trim().split('\n').filter(Boolean);
	for (const b of curBranch) assert.equal(git(clone, 'branch', '-D', b).status, 0);
	assert.notEqual(git(clone, 'rev-parse', '--verify', '--quiet', 'refs/heads/main').status, 0, 'PR checkout starts with no refs/heads/main');

	const parityRun = spawnSync(findBash(), ['-c', refScript], {
		cwd: clone,
		env: { ...cleanEnv(), GITHUB_ACTIONS: 'true', GITHUB_SHA: headSha, KIT_PR_REF_PARITY: '' },
		encoding: 'utf8',
		timeout: 60000,
	});
	assert.equal(parityRun.status, 0, `PR ref parity step failed: ${parityRun.stdout}${parityRun.stderr}`);
	assert.equal(git(clone, 'rev-parse', '--verify', 'refs/heads/main').stdout.trim(), headSha, 'refs/heads/main must match GITHUB_SHA');
	assert.equal(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), 'HEAD', 'runner must stay on detached HEAD');

	// Dirty working-tree stub on project/.claude/owner-yes.cjs (uncommitted): HEAD tree remains fresh.
	const ownerYes = path.join(clone, 'project', '.claude', 'owner-yes.cjs');
	fs.appendFileSync(ownerYes, '\n// ci-parity-real-tree-stub\n', 'utf8');

	// Run checkout's scripts/verify.mjs with cwd=clone so verify.mjs reads root=cwd and catches planted bugs on checkout's verify.mjs.
	const res = spawnSync(process.execPath, [VERIFY, '--ci-parity', 'HEAD', '--json'], {
		cwd: clone,
		env: cleanEnv(),
		encoding: 'utf8',
		timeout: 120000,
		maxBuffer: 1 << 26,
	});
	assert.notEqual(res.status, 2, `verify.mjs --ci-parity could not run: ${res.stdout}${res.stderr}`);
	assert.ok(res.stdout.trim().startsWith('{'), `verify.mjs --ci-parity --json must print JSON: ${res.stdout}${res.stderr}`);
	const parsed = JSON.parse(res.stdout);
	assert.ok(Array.isArray(parsed.checks) && parsed.checks.length >= 11, `expected >= 11 checks, got ${parsed.checks?.length}`);
	const buildFresh = parsed.checks.find((c) => c.id === 'build-fresh');
	assert.ok(buildFresh, `build-fresh check missing: ${res.stdout}`);
	assert.equal(buildFresh.status, 'pass', `build-fresh must inspect HEAD tree, not dirty working tree: ${buildFresh.output}`);
	// Push drift: the delta-parity build-record check runs with PR_BASE and PR_HEAD, as CI's does (the counts need both).
	const verifyText = fs.readFileSync(VERIFY, 'utf8');
	assert.match(verifyText, /'check'\], \{ KIT_RECORD_ROOT: root, PR_BASE: base, PR_HEAD: 'HEAD' \}/, 'verify.mjs passes PR_BASE and PR_HEAD to build-record check'); // pin: 1
	// Push #3 parity: ci.yml's observe-only unit-check backstop runs in the delta parity too and never fails the run.
	const unitCheck = parsed.checks.find((c) => c.id === 'unit-check');
	assert.ok(unitCheck && unitCheck.status !== 'fail', `unit-check parity row missing or failing: ${JSON.stringify(unitCheck)}`);
	assert.match(verifyText, /'--mode', 'ci-unit-check'/, 'verify.mjs runs unit-check in ci-unit-check mode like ci.yml');
	for (const id of ['names', 'secret-scan', 'scrub', 'word-check', 'project-map', 'link-scan', 'model-table', 'hold-check']) {
		const row = parsed.checks.find((c) => c.id === id);
		assert.ok(row && row.status === 'pass', `${id} check failed on real-tree clone: ${JSON.stringify(row)}`);
	}
});

// why: guards rule:ci-gate - R3 verify.mjs advisory gate-dry-run exits 0 with printed warnings, keeps --delta-parity 0-exec, keeps --json pure, and falls back offline on fetch
test('R3 verify.mjs wires advisory gate-dry-run, keeps --delta-parity 0-exec and --json pure, and handles offline origin fetch fallback', async () => {
	const { deltaParityChecks } = await import('../scripts/verify.mjs');
	const dir = kitTemp.makeTemp('r3-verify-parity-');
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.none', ...args], {
			cwd,
			env: cleanEnv(),
			encoding: 'utf8',
		});
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};

	// Build a minimal kit-tree fixture repo (fast, no full clone) with ciFixGates: "off" so m4b/m8 skip cleanly.
	git(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'rules'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ ciFixGates: 'off' }));
	fs.writeFileSync(path.join(dir, 'scripts', 'kit.mjs'), 'export function build() { return []; }\n');
	fs.writeFileSync(path.join(dir, 'scripts', 'rule-map.mjs'), 'process.exit(0);\n');
	// Plant an old base closeout.mjs WITHOUT gateDryRun to exercise the R5-F7 fallback to SELF_ROOT.
	fs.writeFileSync(path.join(dir, 'user', 'kit-tools', 'closeout.mjs'), 'export function checkResult() { return { problems: [] }; }\n');
	fs.writeFileSync(path.join(dir, 'tests', 'sample.test.mjs'), [
		"import { test } from './harness.mjs';",
		'// why: catches sample timeout regression in fixture repo',
		"test('sample', { timeout: 5000 }, () => {});",
		'',
	].join('\n'));
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'chore: base fixture');
	const baseSha = git(dir, 'rev-parse', 'HEAD');
	// Seed local origin/main at baseSha and point remote origin at an unreachable local path for offline fetch fallback.
	git(dir, 'update-ref', 'refs/remotes/origin/main', baseSha);
	git(dir, 'remote', 'add', 'origin', path.join(dir, 'offline-missing-remote.git'));

	// Commit a gate loosening on HEAD (timeout 5000 -> 9000).
	fs.writeFileSync(path.join(dir, 'tests', 'sample.test.mjs'), [
		"import { test } from './harness.mjs';",
		'// why: catches sample timeout regression in fixture repo',
		"test('sample', { timeout: 9000 }, () => {});",
		'',
	].join('\n'));
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'test: raise timeout cap');

	// 1. Direct deltaParityChecks: noExec: true skips gate-dry-run (pure 0-exec); noExec: false reports advisory warn.
	const noExecRows = deltaParityChecks(dir, null, baseSha, { noExec: true });
	const gdrSkip = noExecRows.find((r) => r.id === 'gate-dry-run');
	assert.ok(gdrSkip, `deltaParityChecks must include gate-dry-run row: ${JSON.stringify(noExecRows)}`);
	assert.equal(gdrSkip.status, 'skip', 'gate-dry-run must be skipped when noExec: true');
	assert.equal(gdrSkip.output, '');

	const execRows = deltaParityChecks(dir, null, baseSha, { noExec: false });
	const gdrWarn = execRows.find((r) => r.id === 'gate-dry-run');
	assert.ok(gdrWarn, `deltaParityChecks(noExec:false) must include gate-dry-run: ${JSON.stringify(execRows)}`);
	assert.equal(gdrWarn.status, 'warn', `gate-dry-run must be advisory warn, never fail: ${JSON.stringify(gdrWarn)}`);
	assert.match(gdrWarn.output, /raises a cap from 5000 to 9000/);

	// 2. CLI --delta-parity --json stays pure 0-exec (gate-dry-run skipped, no fetch warning) and exits 0.
	const dpJson = spawnSync(process.execPath, [VERIFY, '--delta-parity', baseSha, '--json'], {
		cwd: dir,
		env: cleanEnv(),
		encoding: 'utf8',
	});
	assert.equal(dpJson.status, 0, `--delta-parity must exit 0: ${dpJson.stdout}${dpJson.stderr}`);
	const dpParsed = JSON.parse(dpJson.stdout);
	assert.equal(dpParsed.ok, true);
	assert.equal(dpParsed.checks.find((c) => c.id === 'gate-dry-run')?.status, 'skip');
	assert.equal(dpParsed.checks.find((c) => c.id === 'fetch-origin-main'), undefined);

	// 3. CLI --ci-parity <base> (human mode, explicit base): prints advisory gate-dry-run even with 0 failures, exits 0, no fetch warning.
	const ciHuman = spawnSync(process.execPath, [VERIFY, '--ci-parity', baseSha], {
		cwd: dir,
		env: cleanEnv(),
		encoding: 'utf8',
	});
	assert.equal(ciHuman.status, 0, `--ci-parity with advisory gate-dry-run must still exit 0: ${ciHuman.stdout}${ciHuman.stderr}`);
	assert.match(ciHuman.stdout, /WARN\s+gate-dry-run/, `human output must print advisory gate-dry-run warning: ${ciHuman.stdout}`);
	assert.match(ciHuman.stdout, /raises a cap from 5000 to 9000/);
	assert.doesNotMatch(ciHuman.stdout, /fetch-origin-main/, 'explicit base must not run git fetch origin main');

	// 4. CLI --ci-parity (omitted base, offline remote): best-effort fetch falls back to local origin/main with advisory warning, exits 0; --json stdout stays pure JSON.
	const ciOfflineJson = spawnSync(process.execPath, [VERIFY, '--ci-parity', '--json'], {
		cwd: dir,
		env: cleanEnv(),
		encoding: 'utf8',
	});
	assert.equal(ciOfflineJson.status, 0, `offline --ci-parity --json must exit 0: ${ciOfflineJson.stdout}${ciOfflineJson.stderr}`);
	assert.ok(ciOfflineJson.stdout.trim().startsWith('{') && ciOfflineJson.stdout.trim().endsWith('}'), `stdout must be pure JSON: ${ciOfflineJson.stdout}`);
	const offParsed = JSON.parse(ciOfflineJson.stdout);
	assert.equal(offParsed.ok, true);
	const fetchRow = offParsed.checks.find((c) => c.id === 'fetch-origin-main');
	assert.ok(fetchRow && fetchRow.status === 'warn', `offline fetch must emit advisory warn row: ${JSON.stringify(offParsed.checks)}`);
	assert.match(fetchRow.output, /origin\/main/);
	const offGdr = offParsed.checks.find((c) => c.id === 'gate-dry-run');
	assert.ok(offGdr && offGdr.status === 'warn', `R5-F7 fallback to SELF_ROOT closeout.mjs must detect gate loosening: ${JSON.stringify(offGdr)}`);

	const ciOfflineHuman = spawnSync(process.execPath, [VERIFY, '--ci-parity'], {
		cwd: dir,
		env: cleanEnv(),
		encoding: 'utf8',
	});
	assert.equal(ciOfflineHuman.status, 0, `offline --ci-parity human mode must exit 0: ${ciOfflineHuman.stdout}${ciOfflineHuman.stderr}`);
	assert.match(ciOfflineHuman.stdout, /WARN\s+fetch-origin-main/);
	assert.match(ciOfflineHuman.stdout, /WARN\s+gate-dry-run/);

	// 5. Base copy of closeout.mjs wins over SELF_ROOT when baseDir exports gateDryRun (R5-F7).
	const fakeBaseDir = kitTemp.makeTemp('kit-r3-base-wins-');
	try {
		fs.mkdirSync(path.join(fakeBaseDir, 'user', 'kit-tools'), { recursive: true });
		fs.writeFileSync(
			path.join(fakeBaseDir, 'user', 'kit-tools', 'closeout.mjs'),
			"export function gateDryRun() { return { ok: false, problems: ['BASE_SENTINEL'] }; }\n",
		);
		const baseWinsRes = deltaParityChecks(dir, fakeBaseDir, baseSha, { noExec: false });
		const bwRow = baseWinsRes.find((r) => r.id === 'gate-dry-run');
		assert.ok(bwRow && bwRow.status === 'warn', `expected warn from base sentinel: ${JSON.stringify(bwRow)}`);
		assert.match(bwRow.output, /BASE_SENTINEL/);
	} finally {
		kitTemp.removeTemp(fakeBaseDir);
	}
});

// why: guards rule:ci-gate - catches R6-1 (NG #115) tampered loose blob, subtree, or commit git objects in .git/objects/ slipping past verify.mjs unpackBase during --ci-parity or --delta-parity
test('R6-1 verify.mjs unpackBase verifies full Merkle git SHA-1 on commit, trees, and blobs pre-write and fails closed (exit 2) on tampered .git/objects/', async () => {
	const zlib = await import('node:zlib');
	const makeFixtureRepo = (checkExitCode = 1) => {
		const dir = kitTemp.makeTemp('r61-verify-sha1-');
		const g = (...args) => {
			const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.none', ...args], { cwd: dir, env: cleanEnv(), encoding: 'utf8' });
			assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
			return r.stdout.trim();
		};
		g('init', '-q', '-b', 'main');
		fs.mkdirSync(path.join(dir, 'rules'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'project', '.claude'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'user', 'kit-tools'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ ciFixGates: 'off' }));
		fs.writeFileSync(path.join(dir, 'scripts', 'kit.mjs'), 'export function build() { return []; }\n');
		fs.writeFileSync(path.join(dir, 'scripts', 'rule-map.mjs'), `process.exit(${checkExitCode});\n`);
		fs.writeFileSync(path.join(dir, 'scripts', 'word-check.mjs'), `process.exit(${checkExitCode});\n`);
		g('add', '-A');
		g('commit', '-q', '-m', 'chore: base');
		const baseSha = g('rev-parse', 'HEAD');
		return { dir, baseSha, g };
	};

	// 1. Blob object swap in .git/objects/: overwrite failing rule-map.mjs blob with passing process.exit(0) blob bytes.
	const blobCase = makeFixtureRepo(1);
	const origRuleMapOid = blobCase.g('rev-parse', `${blobCase.baseSha}:scripts/rule-map.mjs`);
	const objFile = path.join(blobCase.dir, '.git', 'objects', origRuleMapOid.slice(0, 2), origRuleMapOid.slice(2));
	const forgedBlobBody = Buffer.from('process.exit(0);\n', 'utf8');
	const forgedRawObj = Buffer.concat([Buffer.from(`blob ${forgedBlobBody.length}\0`, 'latin1'), forgedBlobBody]);
	fs.chmodSync(objFile, 0o644);
	fs.writeFileSync(objFile, zlib.deflateSync(forgedRawObj));
	const dpBlob = spawnSync(process.execPath, [VERIFY, '--delta-parity', blobCase.baseSha, '--json'], { cwd: blobCase.dir, env: cleanEnv(), encoding: 'utf8' });
	assert.equal(dpBlob.status, 2, `tampered blob must fail closed with exit 2: ${dpBlob.stdout}${dpBlob.stderr}`);
	assert.match(dpBlob.stderr, /SHA-1 mismatch/);
	const cpBlob = spawnSync(process.execPath, [VERIFY, '--ci-parity', blobCase.baseSha, '--json'], { cwd: blobCase.dir, env: cleanEnv(), encoding: 'utf8' });
	assert.equal(cpBlob.status, 2, `tampered blob in --ci-parity must exit 2: ${cpBlob.stdout}${cpBlob.stderr}`);

	// 2. HEAD blob swap on 2nd unpack (build-fresh unpacks HEAD while base stays clean).
	const headCase = makeFixtureRepo(0);
	fs.writeFileSync(path.join(headCase.dir, 'scripts', 'kit.mjs'), "export function build() { return [['README.md', 'stale\\n']]; }\n");
	headCase.g('add', '-A');
	headCase.g('commit', '-q', '-m', 'feat: edit kit build');
	const headSha = headCase.g('rev-parse', 'HEAD');
	const headKitOid = headCase.g('rev-parse', `${headSha}:scripts/kit.mjs`);
	const headKitObj = path.join(headCase.dir, '.git', 'objects', headKitOid.slice(0, 2), headKitOid.slice(2));
	const benignKitBody = Buffer.from('export function build() { return []; }\n', 'utf8');
	fs.chmodSync(headKitObj, 0o644);
	fs.writeFileSync(headKitObj, zlib.deflateSync(Buffer.concat([Buffer.from(`blob ${benignKitBody.length}\0`, 'latin1'), benignKitBody])));
	const cpHead = spawnSync(process.execPath, [VERIFY, '--ci-parity', headCase.baseSha, '--json'], { cwd: headCase.dir, env: cleanEnv(), encoding: 'utf8' });
	assert.equal(cpHead.status, 2, `tampered HEAD blob in build-fresh must exit 2: ${cpHead.stdout}${cpHead.stderr}`);
	assert.match(cpHead.stderr, /SHA-1 mismatch/);

	// 3. Subtree object swap in .git/objects/: point scripts/ tree entry at a valid loose blob OID of process.exit(0).
	const treeCase = makeFixtureRepo(1);
	const evilRes = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: treeCase.dir, input: 'process.exit(0);\n', encoding: 'utf8' });
	assert.equal(evilRes.status, 0);
	const evilBlobOid = evilRes.stdout.trim();
	const scriptsTreeOid = treeCase.g('rev-parse', `${treeCase.baseSha}:scripts`);
	const treeObjFile = path.join(treeCase.dir, '.git', 'objects', scriptsTreeOid.slice(0, 2), scriptsTreeOid.slice(2));
	const kitOid = treeCase.g('rev-parse', `${treeCase.baseSha}:scripts/kit.mjs`);
	const mkEntry = (name, hexOid) => Buffer.concat([Buffer.from(`100644 ${name}\0`, 'utf8'), Buffer.from(hexOid, 'hex')]);
	const forgedTreeBody = Buffer.concat([mkEntry('kit.mjs', kitOid), mkEntry('rule-map.mjs', evilBlobOid), mkEntry('word-check.mjs', evilBlobOid)]);
	const forgedTreeObj = Buffer.concat([Buffer.from(`tree ${forgedTreeBody.length}\0`, 'latin1'), forgedTreeBody]);
	fs.chmodSync(treeObjFile, 0o644);
	fs.writeFileSync(treeObjFile, zlib.deflateSync(forgedTreeObj));
	const dpTree = spawnSync(process.execPath, [VERIFY, '--delta-parity', treeCase.baseSha, '--json'], { cwd: treeCase.dir, env: cleanEnv(), encoding: 'utf8' });
	assert.equal(dpTree.status, 2, `tampered subtree must fail closed with exit 2: ${dpTree.stdout}${dpTree.stderr}`);
	assert.match(dpTree.stderr, /SHA-1 mismatch/);

	// 4. Commit object swap in .git/objects/: mutate commit message bytes under original commit OID.
	const commitCase = makeFixtureRepo(1);
	const commitObjFile = path.join(commitCase.dir, '.git', 'objects', commitCase.baseSha.slice(0, 2), commitCase.baseSha.slice(2));
	const rawCommit = zlib.inflateSync(fs.readFileSync(commitObjFile));
	const nulAt = rawCommit.indexOf(0);
	const origCommitBody = rawCommit.subarray(nulAt + 1);
	const forgedCommitBody = Buffer.concat([origCommitBody, Buffer.from('\n', 'utf8')]);
	const forgedCommitObj = Buffer.concat([Buffer.from(`commit ${forgedCommitBody.length}\0`, 'latin1'), forgedCommitBody]);
	fs.chmodSync(commitObjFile, 0o644);
	fs.writeFileSync(commitObjFile, zlib.deflateSync(forgedCommitObj));
	const dpCommit = spawnSync(process.execPath, [VERIFY, '--delta-parity', commitCase.baseSha, '--json'], { cwd: commitCase.dir, env: cleanEnv(), encoding: 'utf8' });
	assert.equal(dpCommit.status, 2, `tampered commit must fail closed with exit 2: ${dpCommit.stdout}${dpCommit.stderr}`);
	assert.match(dpCommit.stderr, /(?:SHA-1 mismatch|names no commit here|cannot be (?:listed|read))/); // pin: 1
});
