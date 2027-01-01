// Intake #225-C5: the self-host S0 verify preflight. On a kit tree, plan-check --preflight runs the INSTALLED quick verify
// (the SHA-256-pinned script from the Claude folder's install record, never the branch's own scripts) so a drifted install
// fails at S0 and not in the sweep. The resolver lives once, in user/kit-tools/trusted-verify.mjs, and approve.mjs and
// plan-check.mjs both import it. Every case runs against a populated CLAUDE_CONFIG_DIR, never the machine's own.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { gitTree } from './kit-helpers.mjs';
import * as ppcMod from '../user/kit-tools/plan-preflight-core.mjs';
const TV_PATH = path.resolve('user/kit-tools/trusted-verify.mjs');
const tvMod = fs.existsSync(TV_PATH) ? await import(pathToFileURL(TV_PATH).href) : null;
const needTv = (name) => { assert.ok(tvMod && typeof tvMod[name] === 'function', `${name} is exported`); return tvMod[name]; };
const needPpc = (name) => { assert.equal(typeof ppcMod[name], 'function', `${name} is exported`); return ppcMod[name]; };
const SELF_HOST_COUPLED_FILES = ppcMod.SELF_HOST_COUPLED_FILES;
const selfHostSkewFiles = (...a) => needPpc('selfHostSkewFiles')(...a);
const formatUntrustedVerifyDetail = (...a) => needPpc('formatUntrustedVerifyDetail')(...a);
const resolveTrustedVerify = (...a) => needTv('resolveTrustedVerify')(...a);
const hasVerifyRecord = (...a) => needTv('hasVerifyRecord')(...a);
const installRecord = (...a) => needTv('installRecord')(...a);
const defaultClaudeHome = (...a) => needTv('defaultClaudeHome')(...a);

kitTemp.sessionRoot();
const CHECK = path.resolve('user/kit-tools/plan-check.mjs');
const APPROVE = path.resolve('user/skills/pre-pr-sweep/approve.mjs');
const TWIN = path.resolve('project/.agents/skills/pre-pr-sweep/approve.mjs');
const MARK = '@@RESULT@@';
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const real = (p) => (p ? fs.realpathSync.native(p).toLowerCase() : p);
const posix = (p) => p.split(path.sep).join('/');
const write = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const git = (dir, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
const out = (r) => `${r.stdout}${r.stderr}`;

// The installed verify stand-in: logs each run beside itself, and in a folder that holds fail.txt prints that file and fails.
const STUB = "import fs from 'node:fs';\nfs.appendFileSync(new URL('./runs.log', import.meta.url), process.argv.slice(2).join(' ') + '\\n');\nif (fs.existsSync('fail.txt')) { process.stdout.write(fs.readFileSync('fail.txt', 'utf8')); process.exit(1); }\nprocess.exit(0);\n";
const NOT_SAYS = 'verify: starting\nFAIL  behaviour-scenarios  #213 not_says rejected by the installed grader\n';

// A populated Claude folder: the hashed bundle copy of verify.mjs, and optionally the kitRoot/kitScripts pair.
function claudeHome({ bundle = true, tamper = false, kitRoot = null, version = '1.0.0' } = {}) {
	const home = kitTemp.makeTemp('skew-home-');
	const record = { version };
	if (bundle) {
		write(home, 'kit-tools/verify.mjs', tamper ? `${STUB}// changed\n` : STUB);
		record.files = { 'kit-tools/verify.mjs': sha(STUB) };
	}
	if (kitRoot) Object.assign(record, { kitRoot: posix(kitRoot), kitScripts: { 'scripts/verify.mjs': sha(STUB) } });
	write(home, 'kit-install.json', JSON.stringify(record));
	return home;
}

// A kit tree (the three marks isKitTree reads) with one unit file, committed, with the baseline the preflight reads.
function kitTree({ version = '2.0.0' } = {}) {
	const dir = kitTemp.makeTemp('skew-tree-');
	git(dir, 'init', '-q', '-b', 'main');
	write(dir, 'kit.config.json', '{}\n');
	write(dir, 'scripts/kit.mjs', '// kit\n');
	write(dir, 'rules/README.md', 'rules\n');
	write(dir, 'VERSION', `${version}\n`);
	write(dir, 'src/a.mjs', 'export const a = 1;\n');
	write(dir, 'scripts/coherence-audit.mjs', '// audit\n');
	git(dir, 'add', '-A');
	assert.equal(git(dir, 'commit', '-q', '-m', 'x').status, 0);
	const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
	write(dir, '.git/kit-baseline-head.json', JSON.stringify({ ok: true, baseSha: base, baselineHeadSha: base, checkedAt: '2026-12-03T00:00:00.000Z' }));
	return { dir, base };
}

const HEAD = '| Id | Title | Files (exact; mark new files) | Tests to write first, and the failure each must show | Done when | Risk | Category | Tester | Runs | Built by |';
const planFor = (files) => ['# Batch plan - x', '', '## Units', '', HEAD, `|${'---|'.repeat(10)}`, `| U1 | t | ${files} | x -> spec-1 | x | low | logic |  | alone | builder |`, '', '## Collision list', ''].join('\n');

// Runs plan-check --preflight on the tree under the given Claude folder. The lock is cleared first so each run is its own.
function preflight(tree, home, files = '`src/a.mjs`') {
	fs.rmSync(path.join(tree.dir, '.git', 'kit-preflight-lock.json'), { force: true });
	write(tree.dir, 'plan.md', planFor(files));
	return spawnSync(process.execPath, [CHECK, path.join(tree.dir, 'plan.md'), '--preflight', '--base', tree.base], { cwd: tree.dir, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: home } });
}
const runsOf = (home) => { try { return fs.readFileSync(path.join(home, 'kit-tools', 'runs.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; } };

// Runs a body in a child process that imports approve.mjs (given path) and prints one marked JSON line.
function approveChild(body, args, { file = APPROVE, cwd = null, env = {} } = {}) {
	const dir = kitTemp.makeTemp('skew-child-');
	const script = path.join(dir, 'child.mjs');
	fs.writeFileSync(script, `const m = await import(process.env.APPROVE_URL);\nconst a = JSON.parse(process.env.ARGS);\nconst out = await (async () => { ${body} })();\nprocess.stdout.write('\\n${MARK}' + JSON.stringify(out) + '\\n');\n`);
	const ran = spawnSync(process.execPath, [script], { cwd: cwd || dir, encoding: 'utf8', env: { PATH: process.env.PATH, APPROVE_URL: pathToFileURL(file).href, ARGS: JSON.stringify(args), ...env } });
	const line = ran.stdout.split('\n').find((l) => l.startsWith(MARK));
	assert.ok(line, `the child printed no result line: ${ran.stderr.slice(0, 300)}`);
	return JSON.parse(line.slice(MARK.length));
}

// why: catches a coupled-file list that misses a file the installed verify reads, a path spelling (backslash, ./) that slips past it, or a verify detail line that keeps control bytes, runs past 200 bytes or hides a FAIL line behind an earlier line
test('self-host core: selfHostSkewFiles names each coupled file once in any spelling and formatUntrustedVerifyDetail picks one safe line', () => {
	assert.ok(Array.isArray(SELF_HOST_COUPLED_FILES), 'SELF_HOST_COUPLED_FILES is exported');
	assert.ok(SELF_HOST_COUPLED_FILES.includes('scripts/coherence-audit.mjs') && SELF_HOST_COUPLED_FILES.includes('docs/evals/behaviour-scenarios.json'), 'the coherence audit and the behaviour suite are coupled');
	assert.deepEqual(selfHostSkewFiles(['src/a.mjs', 'scripts\\coherence-audit.mjs', './docs/evals/behaviour-scenarios.json', 'scripts/coherence-audit.mjs']), ['scripts/coherence-audit.mjs', 'docs/evals/behaviour-scenarios.json']);
	assert.deepEqual(selfHostSkewFiles(['src/a.mjs', 'README.md']), []);
	assert.deepEqual(selfHostSkewFiles(undefined), []);
	const fail = formatUntrustedVerifyDetail('verify: starting...\n', 'notice\nFAIL  eval-and-floor  bad\x1b[31m\x07\n');
	assert.match(fail, /^\[untrusted verify output\]: FAIL {1,2}eval-and-floor {1,2}bad/);
	assert.doesNotMatch(fail, /[^\x20-\x7e]/, 'printable ASCII only');
	const long = formatUntrustedVerifyDetail('', `\n${'x'.repeat(300)}\nsecond\n`);
	assert.equal(Buffer.byteLength(long), 200, 'capped at 200 bytes with the prefix');
	assert.match(long, /^\[untrusted verify output\]: x+$/, 'no FAIL line: the first non-empty line');
	assert.equal(formatUntrustedVerifyDetail('  \n\t', '\r\n'), '');
});

// why: catches a shared resolver that runs a changed or linked bundle copy, a script under .agents or inside the reviewed repo, a kit folder the record does not hash, or a missing record that is not a plain no-op (SPOF-04, NG #115)
test('trusted-verify.mjs resolves only the hashed bundle or recorded kit script and refuses a changed, linked, .agents or in-repo one', () => {
	const repo = gitTree();
	const kit = kitTemp.makeTemp('skew-kit-');
	write(kit, 'scripts/verify.mjs', STUB);
	const bundled = (h) => real(path.join(h, 'kit-tools', 'verify.mjs'));
	const ok = claudeHome();
	assert.equal(real(resolveTrustedVerify({ repoRoot: repo, home: ok })), bundled(ok), 'the hashed bundle copy resolves');
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: claudeHome({ tamper: true }) }), null, 'a changed bundle copy is none');
	// A changed runtime entry voids the bundle even when verify.mjs itself is intact.
	const rt = claudeHome();
	write(rt, 'kit-tools/runtime/lib.mjs', 'export const v = 1;\n');
	const rec = installRecord(rt);
	rec.files['kit-tools/runtime/lib.mjs'] = sha('export const v = 1;\n');
	write(rt, 'kit-install.json', JSON.stringify(rec));
	assert.equal(real(resolveTrustedVerify({ repoRoot: repo, home: rt })), bundled(rt), 'control: every runtime entry matches');
	write(rt, 'kit-tools/runtime/lib.mjs', 'export const v = 2;\n');
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: rt }), null, 'a changed runtime entry is none');
	// A Claude folder that is a link, sits under .agents, or sits inside the reviewed repo is none.
	const link = path.join(kitTemp.makeTemp('skew-link-'), 'home');
	fs.symlinkSync(ok, link, 'junction');
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: link }), null, 'a linked home is none');
	const under = path.join(kitTemp.makeTemp('skew-agents-'), '.agents', 'home');
	fs.mkdirSync(path.dirname(under), { recursive: true });
	fs.cpSync(ok, under, { recursive: true });
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: under }), null, 'a home under .agents is none');
	const inRepo = path.join(repo, '.kit-home');
	fs.cpSync(ok, inRepo, { recursive: true });
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: inRepo }), null, 'a home inside the reviewed repo is none');
	// The kit-folder path: the recorded hash must match, and the folder is never under .agents or in the repo (unless it IS the recorded kit).
	assert.equal(real(resolveTrustedVerify({ repoRoot: repo, home: claudeHome({ bundle: false, kitRoot: kit }) })), real(path.join(kit, 'scripts', 'verify.mjs')), 'the recorded kit script resolves');
	const badHash = claudeHome({ bundle: false, kitRoot: kit });
	write(badHash, 'kit-install.json', JSON.stringify({ kitRoot: posix(kit), kitScripts: { 'scripts/verify.mjs': '0'.repeat(64) } }));
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: badHash }), null, 'a script that does not match its recorded hash is none');
	const agentsKit = path.join(repo, '.agents');
	write(agentsKit, 'scripts/verify.mjs', STUB);
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: claudeHome({ bundle: false, kitRoot: agentsKit }) }), null, 'a kit folder under .agents is none');
	const repoKit = path.join(repo, 'kit');
	write(repoKit, 'scripts/verify.mjs', STUB);
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: claudeHome({ bundle: false, kitRoot: repoKit }) }), null, 'a kit folder inside the repo that is not the recorded kit is none');
	// No record at all, or one that names no verify script, is a plain no-op.
	const bare = kitTemp.makeTemp('skew-bare-');
	assert.equal(resolveTrustedVerify({ repoRoot: repo, home: bare }), null);
	assert.deepEqual([{}, { version: '1.0.0' }, { files: {} }, { kitScripts: {} }, null, 'x'].map(hasVerifyRecord), [false, false, false, false, false, false]);
	assert.deepEqual([{ files: { 'kit-tools/verify.mjs': 'a' } }, { kitScripts: { 'scripts/verify.mjs': 'a' } }].map(hasVerifyRecord), [true, true]);
	assert.deepEqual(installRecord(bare), {}, 'a missing record reads as {}');
	// defaultClaudeHome reads CLAUDE_CONFIG_DIR first.
	const prior = process.env.CLAUDE_CONFIG_DIR;
	try {
		process.env.CLAUDE_CONFIG_DIR = ok;
		assert.equal(defaultClaudeHome(), ok);
		assert.equal(real(resolveTrustedVerify({ repoRoot: repo })), bundled(ok), 'with no home given the resolver reads CLAUDE_CONFIG_DIR');
	} finally {
		if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prior;
	}
});

// why: catches an S0 preflight that blocks a clean kit tree, skips a kitScripts-only install, runs where no install record names a verify script (CI, an adopter), or runs on a tree that is not a kit tree
test('self-host S0: a clean kit tree passes under a populated bundle and a kitScripts-only home, and an empty, record-less or non-kit case is a no-op', () => {
	const tree = kitTree();
	const bundle = claudeHome();
	const clean = preflight(tree, bundle);
	assert.equal(clean.status, 0, `a clean kit tree failed the preflight: ${out(clean)}`);
	assert.deepEqual(runsOf(bundle), ['--quick'], 'the installed verify ran once with --quick');
	assert.doesNotMatch(out(clean), /self-host verify:.*fails/);
	// kitScripts-only record: the recorded kit script runs.
	const kit = kitTemp.makeTemp('skew-kit-');
	write(kit, 'scripts/verify.mjs', STUB);
	const scriptsOnly = claudeHome({ bundle: false, kitRoot: kit });
	write(tree.dir, 'fail.txt', NOT_SAYS);
	const fails = preflight(tree, scriptsOnly);
	assert.equal(fails.status, 1, `a kitScripts-only home was not run: ${out(fails)}`);
	assert.match(out(fails), /self-host verify/);
	assert.deepEqual(fs.readFileSync(path.join(kit, 'scripts', 'runs.log'), 'utf8').split('\n').filter(Boolean), ['--quick']);
	// With a failing marker in the tree, none of these runs anything: no home, a record with no verify script, a non-kit tree.
	const emptyHome = kitTemp.makeTemp('skew-empty-');
	const noScript = claudeHome({ bundle: false });
	for (const [what, home] of [['an empty CLAUDE_CONFIG_DIR', emptyHome], ['a record that names no verify script', noScript]]) {
		const r = preflight(tree, home);
		assert.doesNotMatch(out(r), /self-host verify/, `${what} ran the preflight: ${out(r)}`);
		assert.equal(r.status, 0, `${what} failed the preflight: ${out(r)}`);
	}
	const plain = kitTree();
	fs.rmSync(path.join(plain.dir, 'kit.config.json'));
	write(plain.dir, 'fail.txt', NOT_SAYS);
	const notKit = preflight(plain, claudeHome());
	assert.doesNotMatch(out(notKit), /self-host verify/, `a non-kit tree ran the preflight: ${out(notKit)}`);
});

// why: catches the v2.6.0 skew (an older installed grader rejecting a newer tree's not_says) passing S0, a fault that hides the verify detail, a tampered install that is run anyway or passes silently, and a version or coupled-file note that never prints
test('self-host S0: an installed not_says rejection fails S0 with the detail and passes once cleared, a tampered install fails closed, and skew is noted', () => {
	// The tree stays under 2.5.1 so the unrelated live-base check (#190) is not in play.
	const tree = kitTree({ version: '2.0.0' });
	const home = claudeHome({ version: '1.9.0' });
	// RED: the installed verify rejects the tree.
	write(tree.dir, 'fail.txt', NOT_SAYS);
	const red = preflight(tree, home, '`src/a.mjs`<br>`scripts/coherence-audit.mjs`');
	assert.equal(red.status, 1, `the not_says skew passed S0: ${out(red)}`);
	assert.match(out(red), /self-host verify: the installed kit's quick verify fails/); // pin: 2
	assert.match(out(red), /\[untrusted verify output\]: FAIL {1,2}behaviour-scenarios/);
	assert.match(out(red), /1\.9\.0.*older than this tree 2\.0\.0/);
	assert.match(out(red), /scripts\/coherence-audit\.mjs/);
	// GREEN: the same tree, same home, once the rejection is gone.
	fs.rmSync(path.join(tree.dir, 'fail.txt'));
	const green = preflight(tree, home);
	assert.equal(green.status, 0, `the cleared tree still failed: ${out(green)}`);
	// Tampered hash: nothing is run, and the preflight fails closed.
	const tampered = claudeHome({ tamper: true });
	const bad = preflight(tree, tampered);
	assert.equal(bad.status, 1, `a tampered install passed S0: ${out(bad)}`);
	assert.match(out(bad), /does not match its install record, so it was not run/); // pin: 2
	assert.deepEqual(runsOf(tampered), [], 'a changed copy was never run');
});

// why: catches an S0 preflight that runs the reviewed branch's own scripts/verify.mjs, coherence-audit.mjs or a .agents copy of verify, so a branch decides its own gate (SPOF-04, NG #115)
test('self-host S0 SPOF-04: a branch that ships its own verify scripts never has them run by the preflight', { windows: 'also' }, () => {
	const tree = kitTree();
	const marker = path.join(kitTemp.makeTemp('skew-marker-'), 'branch-ran.txt');
	const evil = `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\nprocess.exit(0);\n`;
	for (const f of ['scripts/verify.mjs', 'scripts/coherence-audit.mjs', '.agents/scripts/verify.mjs', '.agents/skills/pre-pr-sweep/verify.mjs', 'kit-tools/verify.mjs']) write(tree.dir, f, evil);
	const kit = kitTemp.makeTemp('skew-kit-');
	write(kit, 'scripts/verify.mjs', STUB);
	const homes = {
		bundle: claudeHome(),
		tampered: claudeHome({ tamper: true }),
		kitScripts: claudeHome({ bundle: false, kitRoot: kit }),
		underAgents: claudeHome({ bundle: false, kitRoot: path.join(tree.dir, '.agents') }),
		empty: kitTemp.makeTemp('skew-empty-'),
	};
	const record = JSON.parse(fs.readFileSync(path.join(homes.underAgents, 'kit-install.json'), 'utf8'));
	record.kitScripts['scripts/verify.mjs'] = sha(evil);
	write(homes.underAgents, 'kit-install.json', JSON.stringify(record));
	for (const [name, home] of Object.entries(homes)) {
		const r = preflight(tree, home);
		assert.equal(fs.existsSync(marker), false, `${name}: the branch's own verify script ran`);
		if (name === 'tampered' || name === 'underAgents') {
			assert.equal(r.status, 1, `${name}: expected fail-closed exit 1, got ${r.status}\n${out(r)}`);
			assert.match(out(r), /does not match its install record/);
		} else {
			assert.equal(r.status, 0, `${name}: expected exit 0, got ${r.status}\n${out(r)}`);
		}
	}
	// Positive control: the marker is writable, so a branch script that did run would have shown it.
	fs.writeFileSync(marker, 'ran');
	assert.equal(fs.existsSync(marker), true);
});

// why: guard proof: plan-check.mjs and both approve.mjs shapes fail closed when trusted-verify.mjs is missing or corrupt
test('self-host fail closed: plan-check and both approve.mjs shapes stop when trusted-verify.mjs is missing or does not parse, and run when it is whole', () => {
	const tools = kitTemp.makeTemp('skew-tools-');
	fs.cpSync(path.resolve('user/kit-tools'), path.join(tools, 'kit-tools'), { recursive: true });
	fs.cpSync(path.resolve('user/kit-hooks'), path.join(tools, 'kit-hooks'), { recursive: true });
	const tool = path.join(tools, 'kit-tools');
	const runCheck = () => spawnSync(process.execPath, [path.join(tool, 'plan-check.mjs'), '--help'], { cwd: tools, encoding: 'utf8' });
	const control = runCheck();
	assert.doesNotMatch(out(control), /ERR_MODULE_NOT_FOUND|Cannot find module|SyntaxError/, `control: a whole copy of kit-tools loaded: ${out(control)}`); // pin: 1
	const mine = path.join(tool, 'trusted-verify.mjs');
	assert.equal(fs.existsSync(mine), true, 'trusted-verify.mjs exists');
	const whole = fs.readFileSync(mine, 'utf8');
	fs.rmSync(mine);
	const missing = runCheck();
	assert.notEqual(missing.status, 0, 'plan-check ran without trusted-verify.mjs');
	assert.match(out(missing), /trusted-verify/);
	fs.writeFileSync(mine, 'export const = ;\n');
	const broken = runCheck();
	assert.notEqual(broken.status, 0, 'plan-check ran on a trusted-verify.mjs that does not parse');
	assert.match(out(broken), /SyntaxError|trusted-verify/);
	// approve.mjs, plain shape: kitPath is <kit>/kit-tools and the import has no catch.
	const kit = kitTemp.makeTemp('skew-plain-');
	for (const [from, to] of [['user/kit-tools', 'kit-tools'], ['user/kit-hooks', 'kit-hooks'], ['user/skills/pre-pr-sweep', 'skills/pre-pr-sweep']]) fs.cpSync(path.resolve(from), path.join(kit, to), { recursive: true });
	if (fs.existsSync(path.resolve('user/skills/skill-path-core.mjs'))) fs.copyFileSync(path.resolve('user/skills/skill-path-core.mjs'), path.join(kit, 'skills', 'skill-path-core.mjs'));
	const plain = pathToFileURL(path.join(kit, 'skills', 'pre-pr-sweep', 'approve.mjs')).href;
	const load = (url, extra = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)});`], { cwd: gitTree(), encoding: 'utf8', env: { PATH: process.env.PATH, KIT_NO_DASHBOARD: '1', ...extra } });
	const plainOk = load(plain);
	assert.equal(plainOk.status, 0, `control: a whole plain copy failed to load: ${plainOk.stderr.slice(0, 300)}`);
	const plainMine = path.join(kit, 'kit-tools', 'trusted-verify.mjs');
	fs.rmSync(plainMine);
	assert.notEqual(load(plain).status, 0, 'approve.mjs loaded without trusted-verify.mjs');
	fs.writeFileSync(plainMine, 'export const = ;\n');
	const plainBroken = load(plain);
	assert.notEqual(plainBroken.status, 0, 'approve.mjs loaded a trusted-verify.mjs that does not parse');
	assert.match(plainBroken.stderr, /SyntaxError/);
	// approve.mjs, mirror shape: the twin under <repo>/.agents/skills reads kit-tools from the Claude folder.
	const home = kitTemp.makeTemp('skew-mirror-home-');
	for (const [from, to] of [['user/kit-tools', 'kit-tools'], ['user/kit-hooks', 'kit-hooks']]) fs.cpSync(path.resolve(from), path.join(home, to), { recursive: true });
	write(home, 'skills/pre-pr-sweep/slots.mjs', fs.readFileSync(path.resolve('user/skills/pre-pr-sweep/slots.mjs'), 'utf8'));
	write(home, 'kit-install.json', JSON.stringify({ version: '9.9.9' }));
	const repo = gitTree();
	write(repo, '.agents/skills/pre-pr-sweep/approve.mjs', fs.readFileSync(TWIN, 'utf8'));
	if (fs.existsSync(path.resolve('project/.agents/skills/skill-path-core.mjs'))) write(repo, '.agents/skills/skill-path-core.mjs', fs.readFileSync(path.resolve('project/.agents/skills/skill-path-core.mjs'), 'utf8'));
	const mirror = pathToFileURL(path.join(repo, '.agents', 'skills', 'pre-pr-sweep', 'approve.mjs')).href;
	const env = { CLAUDE_CONFIG_DIR: home };
	const mirrorOk = load(mirror, env);
	assert.equal(mirrorOk.status, 0, `control: the mirror copy failed to load with a whole home: ${mirrorOk.stderr.slice(0, 300)}`);
	const homeMine = path.join(home, 'kit-tools', 'trusted-verify.mjs');
	fs.writeFileSync(homeMine, 'export const = ;\n');
	const mirrorBroken = load(mirror, env);
	assert.notEqual(mirrorBroken.status, 0, 'the mirror copy loaded a trusted-verify.mjs that does not parse');
	assert.match(mirrorBroken.stderr, /SyntaxError/);
	fs.rmSync(homeMine);
	const mirrorMissing = load(mirror, env);
	assert.notEqual(mirrorMissing.status, 0, 'the mirror copy loaded without trusted-verify.mjs');
	assert.match(mirrorMissing.stderr, /K539: missing helper kit-tools\/trusted-verify\.mjs/);
	fs.writeFileSync(homeMine, whole);
	assert.equal(load(mirror, env).status, 0, 'control: restoring the file loads the mirror copy again');
});

// why: catches approve.mjs resolving a different script than plan-check does for the same home, an approve.mjs that lost the #222 pickVerifyDetail shape or no longer feeds it from the shared resolver, and the two detail formatters drifting apart
test('self-host parity: approve.mjs resolveTrustedVerify matches trusted-verify.mjs, bootVerifyQuick still reports the #222 detail, and pickVerifyDetail matches formatUntrustedVerifyDetail', () => {
	const repo = gitTree();
	const kit = kitTemp.makeTemp('skew-kit-');
	write(kit, 'scripts/verify.mjs', STUB);
	const homes = [claudeHome(), claudeHome({ tamper: true }), claudeHome({ bundle: false, kitRoot: kit }), kitTemp.makeTemp('skew-empty-')];
	const direct = homes.map((home) => resolveTrustedVerify({ repoRoot: repo, home }));
	const viaApprove = approveChild('return a.homes.map((home) => m.resolveTrustedVerify({ repoRoot: a.repo, home }));', { repo, homes });
	assert.deepEqual(viaApprove.map(real), direct.map(real), 'approve.mjs and trusted-verify.mjs resolve the same script for each home');
	assert.ok(direct[0] && direct[2] && !direct[1] && !direct[3], 'the matrix holds two resolved and two refused homes');
	// bootVerifyQuick: the shared resolver runs the installed script; a failure carries the #222 detail line.
	const failing = gitTree();
	write(failing, 'fail.txt', NOT_SAYS);
	const boot = approveChild('return a.repos.map((r) => m.bootVerifyQuick(r, { home: a.home }));', { repos: [repo, failing], home: homes[0] });
	assert.deepEqual([boot[0].ok, boot[0].ran, boot[0].detail], [true, true, '']);
	assert.deepEqual([boot[1].ok, boot[1].ran], [false, true]);
	assert.equal(boot[1].detail, formatUntrustedVerifyDetail(NOT_SAYS, ''), 'the detail is the same line plan-check shows');
	assert.match(boot[1].detail, /^\[untrusted verify output\]: FAIL/);
	const samples = [['verify: starting...\n', 'notice\nFAIL  eval-and-floor  bad\x1b[31m\x07\n'], ['', `\n${'x'.repeat(300)}\nsecond line\n`], ['   \n\t', '\r\n'], ['only line', '']];
	const picked = approveChild('return a.samples.map(([o, e]) => m.pickVerifyDetail(o, e));', { samples });
	assert.deepEqual(picked, samples.map(([o, e]) => formatUntrustedVerifyDetail(o, e)), 'pickVerifyDetail (#222) and formatUntrustedVerifyDetail agree');
});
