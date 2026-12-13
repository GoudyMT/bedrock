// Reverse code-to-doc freshness (Intake #121 C5). Warning-only; every fact is read from the HEAD commit tree.
// The script is not on this commit: each test asserts it exists before loading it, so a missing file fails on an assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SCRIPT = path.resolve('scripts/doc-freshness.mjs');
const VERIFY = path.resolve('scripts/verify.mjs');
const LATCH = 'c5-doc-freshness-rollback.json';
const SKILL_DIR = 'user/skills/demo';
const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';
const AGENT_KEYS = ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID'];
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !AGENT_KEYS.includes(k)));

const load = async () => {
	assert.equal(fs.existsSync(SCRIPT), true, 'scripts/doc-freshness.mjs is missing');
	const mod = await import(pathToFileURL(SCRIPT).href);
	assert.equal(typeof mod.docFreshnessDiff, 'function', 'doc-freshness.mjs exports docFreshnessDiff');
	return mod;
};

const git = (root, ...args) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', root, ...args], { encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};
const put = (root, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
};
const commit = (root, files) => {
	for (const [rel, text] of Object.entries(files)) {
		if (text === null) fs.rmSync(path.join(root, rel));
		else put(root, rel, text);
	}
	git(root, 'add', '-A');
	git(root, 'commit', '-q', '--allow-empty', '-m', 'test: fixture');
	return git(root, 'rev-parse', 'HEAD');
};

// The role list is the user/agents/ row under "What is in it"; the later section names words that must not count.
const readme = (roles, elsewhere = '') => `# Kit\n\n## What is in it\n\n| Folder | Installs to | What |\n| --- | --- | --- |\n| \`user/agents/\` | \`~/.claude/agents/\` | Agent roles: ${roles.join(', ')}. |\n\n## Use it\n\nRun the installer. ${elsewhere}\n`;
const repo = () => {
	const root = fs.realpathSync.native(kitTemp.makeTemp('docfresh-'));
	git(root, 'init', '-q', '-b', 'main');
	const base = commit(root, {
		'README.md': readme(['builder', 'tester']),
		'user/agents/builder.md': 'builder role\n',
		'user/agents/tester.md': 'tester role\n',
		[`${SKILL_DIR}/SKILL.md`]: '# demo\n\nUsage: node run.mjs [--tapestry]\n',
		[`${SKILL_DIR}/run.mjs`]: 'const a = process.argv;\nif (a.includes("--tapestry")) console.log(1);\n',
	});
	return { root, base };
};
const run = async (root, base, extra = {}) => (await load()).docFreshnessDiff({ root, base, env: cleanEnv(), ...extra });
const hits = (res, surface, word) => res.warnings.filter((w) => w.surface === surface && JSON.stringify(w).includes(word)).length;
const fault = (res, what) => {
	assert.equal(res.exitCode, 2, what);
	assert.equal(res.hookFault, true, what);
};
const looseBlob = (root, rel) => {
	const sha = git(root, 'rev-parse', `HEAD:${rel}`);
	const file = path.join(root, '.git', 'objects', sha.slice(0, 2), sha.slice(2));
	fs.chmodSync(file, 0o666);
	return file;
};

// why: catches a new or removed agent role that passes without a README role list change, or a warning that blocks
test('doc freshness warns in shadow mode, exit 0, when an agent role is added or removed without the role list', async () => {
	const { root, base } = repo();
	commit(root, { 'user/agents/newrole.md': 'new\n', 'README.md': readme(['builder', 'tester'], 'The newrole is mentioned here only.') });
	const added = await run(root, base);
	assert.equal(added.mode, 'shadow', 'shadow is the default');
	assert.equal(added.exitCode, 0);
	assert.equal(Boolean(added.hookFault), false);
	assert.ok(hits(added, 'S_AGENT', 'newrole') > 0, `a name outside the role list section counted as listed: ${JSON.stringify(added.warnings)}`);
	const listed = commit(root, { 'README.md': readme(['builder', 'tester', 'newrole']) });
	assert.deepEqual((await run(root, base)).warnings, [], 'control: a listed role is quiet');
	commit(root, { 'user/agents/tester.md': null });
	assert.ok(hits(await run(root, listed), 'S_AGENT', 'tester') > 0, 'a removed role still listed is not warned');
});

// why: catches a flag counted as documented by a longer word, an unrelated doc, or a flag the script passes to a child
test('doc freshness matches skill flags as whole tokens in the skill own docs', async () => {
	const { root, base } = repo();
	const code = 'import { spawnSync } from "node:child_process";\nconst a = process.argv;\nif (a.includes("--tapestry") || a.includes("--tap")) console.log(1);\nspawnSync("git", ["status", "--porcelain"]);\n';
	commit(root, { [`${SKILL_DIR}/run.mjs`]: code, 'README.md': readme(['builder', 'tester'], 'The --tap flag, in an unrelated doc.') });
	const res = await run(root, base);
	assert.equal(res.exitCode, 0);
	assert.ok(hits(res, 'S_SKILL', '--tap') > 0, `--tapestry or an unrelated doc counted for --tap: ${JSON.stringify(res.warnings)}`);
	assert.equal(hits(res, 'S_SKILL', '--porcelain'), 0, 'a child process flag is not the skill flag');
	commit(root, { [`${SKILL_DIR}/references/flags.md`]: 'Pass `--tap` to tap.\n' });
	assert.deepEqual((await run(root, base)).warnings, [], 'control: a references doc counts');
});

// why: catches a check that reads the working tree instead of the HEAD commit
test('doc freshness reads the HEAD commit tree and never the working tree', async () => {
	const { root, base } = repo();
	commit(root, { 'user/agents/newrole.md': 'new\n' });
	put(root, 'README.md', readme(['builder', 'tester', 'newrole']));
	put(root, 'user/agents/draft.md', 'not committed\n');
	const res = await run(root, base);
	assert.ok(hits(res, 'S_AGENT', 'newrole') > 0, 'an uncommitted README edit silenced the warning');
	assert.equal(hits(res, 'S_AGENT', 'draft'), 0, 'an uncommitted agent file was read');
});

// why: guards rule:security-standards (C5: a blob that cannot be read is a fault, never a clean pass)
test('doc freshness fails closed on a missing or corrupt commit blob', async () => {
	await load();
	for (const [what, damage, code] of [['missing', (f) => fs.rmSync(f), 'MISSING_COMMIT_BLOB'], ['corrupt', (f) => fs.writeFileSync(f, 'not a git object'), 'GIT_CAT_FILE_FAILED']]) {
		const { root, base } = repo();
		commit(root, { 'user/agents/newrole.md': 'new\n' });
		damage(looseBlob(root, 'README.md'));
		const res = await run(root, base);
		fault(res, what);
		assert.equal(res.code, code, what);
	}
});

// why: guards rule:security-standards (C5: a linked root, a non-git folder or a dash ref is refused)
test('doc freshness fails closed on a linked root, a non-git folder and a dash or unknown ref', async () => {
	const { root, base } = repo();
	const link = path.join(kitTemp.makeTemp('docfresh-link-'), 'root');
	fs.symlinkSync(root, link, DIR_LINK);
	for (const [label, res] of [
		['linked root', await run(link, base)],
		['non-git folder', await run(kitTemp.makeTemp('docfresh-nogit-'), base)],
		['dash base', await run(root, '--output=x')],
		['unknown base', await run(root, 'no-such-ref')],
		['dash head', await run(root, base, { head: '-x' })],
	]) {
		fault(res, label);
		assert.equal(res.exitCode, 2, label);
	}
});

// why: catches a tripped rollback latch that the check ignores, so the owner's rollback still warns or faults
test('S1 M-S1: doc freshness stands down on a tripped rollback latch and still runs on an untripped one', async () => {
	const { root, base } = repo();
	commit(root, { 'user/agents/newrole.md': 'new\n' });
	fs.writeFileSync(path.join(root, '.git', LATCH), '{"tripped":true}');
	const off = await run(root, base, { head: 'no-such-ref' });
	assert.deepEqual([off.exitCode, off.tripped, off.warnings], [0, true, []], JSON.stringify(off));
	fs.writeFileSync(path.join(root, '.git', LATCH), '{"tripped":false}');
	const on = await run(root, base);
	assert.ok(hits(on, 'S_AGENT', 'newrole') > 0, `an untripped latch must still warn: ${JSON.stringify(on)}`);
});

// why: guards rule:security-standards (C5: a linked, non-file or corrupt rollback latch is a fault)
test('doc freshness fails closed on a linked, folder or corrupt rollback latch', async () => {
	await load();
	const cases = [
		['folder', (f) => fs.mkdirSync(f)],
		['link', (f) => fs.symlinkSync(fs.realpathSync.native(kitTemp.makeTemp('docfresh-latch-')), f, DIR_LINK)],
		['bad json', (f) => fs.writeFileSync(f, '{not json')],
		['non-boolean tripped', (f) => fs.writeFileSync(f, '{"tripped":"no"}')],
	];
	for (const [what, plant] of cases) {
		const { root, base } = repo();
		plant(path.join(root, '.git', LATCH));
		const res = await run(root, base);
		fault(res, what);
		assert.equal(res.exitCode, 2, what);
	}
});

// why: catches an explicit --cid losing to the Claude session id, or a bad or clashing id passing
test('doc freshness takes an explicit cid over CLAUDE_CODE_SESSION_ID and refuses a bad or clashing one', async () => {
	const { root, base } = repo();
	const res = await run(root, base, { cid: 'explicit-1', env: { ...cleanEnv(), CLAUDE_CODE_SESSION_ID: 'session-2' } });
	assert.equal(res.exitCode, 0, JSON.stringify(res));
	assert.equal(res.cid, 'explicit-1');
	fault(await run(root, base, { cid: '../x' }), 'bad cid');
	fault(await run(root, base, { cid: 'one', env: { ...cleanEnv(), ANTIGRAVITY_CONVERSATION_ID: 'two' } }), 'clashing AGY cid');
});

// why: guards rule:outward-acts (C5: blocking stays locked until 10 clean live shadow runs, in code)
test('doc freshness refuses enforce mode until 10 distinct clean live runs', async () => {
	const mod = await load();
	assert.equal(typeof mod.canGraduate, 'function', 'exports canGraduate');
	const rows = (n, over = {}) => Array.from({ length: n }, (_, i) => ({ rowSha256: String(i).padStart(64, '0'), canary: false, clean: true, ...over }));
	assert.equal(mod.canGraduate(rows(10)), true, 'ten clean live runs');
	assert.equal(mod.canGraduate(rows(9)), false, 'nine');
	assert.equal(mod.canGraduate(rows(10, { canary: true })), false, 'canaries do not count');
	assert.equal(mod.canGraduate(rows(10, { rowSha256: 'a'.repeat(64) })), false, 'one row ten times');
	assert.equal(mod.canGraduate([...rows(10), { rowSha256: 'f'.repeat(64), canary: false, clean: false }]), false, 'a later miss resets');
	const { root, base } = repo();
	const res = await run(root, base, { mode: 'enforce' });
	assert.equal(res.exitCode, 2);
	assert.equal(res.code, 'ENFORCE_LOCKED');
});

// why: catches verify.mjs not wiring --doc-freshness, a shadow warning that exits non-zero, or a doubled flag accepted
test('verify --doc-freshness warns with exit 0 and exits 2 on a doubled flag or a locked enforce', async () => {
	await load();
	const { root, base } = repo();
	commit(root, { 'user/agents/newrole.md': 'new\n' });
	const cli = (...args) => spawnSync(process.execPath, [VERIFY, '--doc-freshness', base, ...args], { cwd: root, encoding: 'utf8', env: cleanEnv(), timeout: 60000 });
	const ok = cli('--json');
	assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
	const out = JSON.parse(ok.stdout);
	assert.equal(out.mode, 'shadow');
	assert.ok(hits(out, 'S_AGENT', 'newrole') > 0, ok.stdout);
	for (const args of [['--mode', 'shadow', '--mode', 'shadow'], ['--mode', 'bogus'], ['--mode', 'enforce']]) {
		const bad = cli(...args);
		assert.equal(bad.status, 2, `${args.join(' ')}: ${bad.stdout}${bad.stderr}`);
	}
});
