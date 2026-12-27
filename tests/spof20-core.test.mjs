// SPOF-20 (U1, v2.1.0): one canonical url.insteadOf guard and one K214-safe browser lookup, in
// user/kit-tools/spof20-core.cjs (pure CJS, no dependencies). The module is loaded inside each test, so a missing module
// fails each test on its own assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const CORE = path.resolve('user/kit-tools/spof20-core.cjs');
const core = () => {
	assert.ok(fs.existsSync(CORE), 'user/kit-tools/spof20-core.cjs exists');
	return require(CORE);
};
const WIN = process.platform === 'win32';
const EXE = WIN ? '.exe' : '';

const GOOD = [
	'https://github.com/org/repo',
	'https://github.com/org/repo.git',
	'https://github.com:443/org/repo.git',
	'ssh://github.com/org/repo.git',
	'ssh://git@github.com/org/repo',
	'ssh://git@github.com:22/org/repo.git',
	'git@github.com:org/repo.git',
];
const BAD = [
	'http://github.com/org/repo.git',
	'git://github.com/org/repo.git',
	'file:///srv/org/repo.git',
	'https://evil@github.com/org/repo.git',
	'https://user:pw@github.com/org/repo.git',
	'ssh://evil@github.com/org/repo.git',
	'evil@github.com:org/repo.git',
	'https://github.com:8443/org/repo.git',
	'ssh://git@github.com:2222/org/repo.git',
	'https://[::1]/org/repo.git',
	'git@[::1]:org/repo.git',
	'ext::sh -c id',
	'https://github.com/org/repo.git?x=1',
	'https://github.com/org/repo.git#frag',
	'https://github.com/org\\repo.git',
	'https://github.com/org/%72epo.git',
	'https://github.com/org/../other/repo.git',
	'https://github.com/org/./repo.git',
	'-oProxyCommand=id',
	'git@-oProxyCommand=id:org/repo.git',
	'https://-host.example/org/repo.git',
	'https://gith\u00fcb.com/org/repo.git',
	'',
];

// why: guards rule:outward-acts (SPOF-20: only the three canonical spellings of a repo count as that repo)
// planted: {"invariant":"only https 443, ssh 22 and scp git@ forms with a pure-ASCII host and no userinfo, query, fragment, escape or dot segment parse"}
test('spof20 parseCanonicalGitUrl takes only canonical https, ssh and scp urls', () => {
	const { parseCanonicalGitUrl } = core();
	for (const url of GOOD) assert.ok(parseCanonicalGitUrl(url), `${url}: allowed`);
	for (const url of BAD) assert.ok(!parseCanonicalGitUrl(url), `${JSON.stringify(url)}: refused`);
});

// why: guards rule:outward-acts (SPOF-20: https and ssh to one repo are one repo; another host, path or case is not)
// planted: {"invariant":"sameCanonicalRepo is true only for two canonical urls with one host and the exact path, case included"}
test('spof20 sameCanonicalRepo matches across https and ssh and keeps the exact path case', () => {
	const { sameCanonicalRepo } = core();
	for (const url of GOOD) assert.equal(sameCanonicalRepo('https://github.com/org/repo.git', url), true, url);
	for (const url of ['https://github.com/org/Repo.git', 'https://github.com/Org/repo.git', 'https://gitlab.com/org/repo.git', 'git@github.com:org/repo-x.git', 'https://github.com/org/repo/extra.git']) {
		assert.equal(sameCanonicalRepo('https://github.com/org/repo.git', url), false, url);
	}
	for (const url of BAD) assert.equal(sameCanonicalRepo(url, url), false, `${JSON.stringify(url)}: two refused urls are no match`);
});

// The bytes of `git config -z --get-regexp`: key, newline, value, NUL.
const Z = (...rows) => rows.map(([base, value]) => `url.${base}.insteadof\n${value}\0`).join('');
const REAL = 'https://github.com/org/repo.git';

// why: guards rule:outward-acts (SPOF-20: git's own rewrite choice, read NUL-split; anything ambiguous is refused)
// planted: {"invariant":"an empty prefix, an equal-length tie between bases and a second rewrite hop are all refused"}
test('spof20 resolveInsteadOf takes the longest prefix and refuses an empty prefix, a tie and a chain', () => {
	const { resolveInsteadOf } = core();
	const plain = resolveInsteadOf(REAL, Z());
	assert.equal(plain.ok, true, 'no rewrite');
	assert.equal(plain.url, REAL);
	assert.equal(plain.matched, false);
	const won = resolveInsteadOf(REAL, Z(['git@github.com:', 'https://github.com/'], ['ssh://git@github.com/x/', 'https://github.com/org/']));
	assert.equal(won.ok, true, JSON.stringify(won));
	assert.equal(won.matched, true);
	assert.equal(won.url, 'ssh://git@github.com/x/repo.git', 'the longest prefix wins');
	assert.equal(resolveInsteadOf(REAL, Z(['git@evil.example:', ''])).ok, false, 'an empty prefix matches every url');
	assert.equal(resolveInsteadOf(REAL, Z(['git@github.com:', 'https://github.com/'], ['git@evil.example:', 'https://github.com/'])).ok, false, 'two bases, one prefix');
	assert.equal(resolveInsteadOf(REAL, Z(['git@github.com:', 'https://github.com/'], ['git@evil.example:', 'git@github.com:'])).ok, false, 'a second hop');
});

// why: guards rule:outward-acts (SPOF-20 U27: git push <url> hands the hook the rewritten url as both arguments' decoy)
// planted: {"invariant":"a rewrite passes only when its result is the same canonical repo, and with no remote url the first argument is checked"}
test('spof20 checkPushInsteadOf passes a same-repo rewrite and refuses a decoy, a direct-url decoy included', () => {
	const { checkPushInsteadOf } = core();
	const check = (rows, extra) => checkPushInsteadOf({ remoteName: 'origin', pushUrl: 'git@github.com:org/repo.git', rawRemoteUrl: REAL, configZ: rows, env: {}, config: '', ...extra });
	assert.equal(check(Z(['git@github.com:', 'https://github.com/'])).ok, true, 'https to ssh, one repo');
	assert.equal(check(Z(['https://github.com/', 'git@github.com:']), { pushUrl: REAL, rawRemoteUrl: 'git@github.com:org/repo.git' }).ok, true, 'ssh to https, one repo');
	assert.equal(check(Z(['git@evil.example:', 'https://github.com/']), { pushUrl: 'git@evil.example:org/repo.git' }).ok, false, 'a decoy of a named remote');
	const direct = check(Z(['git@evil.example:', 'https://github.com/']), { remoteName: REAL, pushUrl: 'git@evil.example:org/repo.git', rawRemoteUrl: '' });
	assert.equal(direct.ok, false, 'git push <url> with a decoy');
	const legit = check(Z(['git@github.com:', 'https://github.com/']), { remoteName: REAL, rawRemoteUrl: '' });
	assert.equal(legit.ok, true, `git push <url> over ssh to the same repo: ${JSON.stringify(legit)}`);
});

// why: guards rule:outward-acts (SPOF-20 U18-U30: the same url over a swapped transport is not the same destination)
// planted: {"invariant":"any command, proxy, variant, protocol or TLS override makes hasTransportHijack true"}
test('spof20 hasTransportHijack flags every transport override and passes a clean setup', () => {
	const { hasTransportHijack } = core();
	const cfg = (...rows) => rows.map(([k, v]) => `${k}\n${v}\0`).join('');
	assert.equal(hasTransportHijack({ env: { PATH: '/usr/bin' }, config: cfg(['user.name', 't']) }), false, 'clean');
	for (const key of ['GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_PROXY_COMMAND', 'GIT_SSL_NO_VERIFY']) {
		assert.equal(hasTransportHijack({ env: { [key]: '1' }, config: '' }), true, key);
	}
	for (const [key, value] of [['core.sshcommand', 'ssh -o ProxyCommand=id'], ['core.gitproxy', 'proxy.sh'], ['ssh.variant', 'simple'], ['protocol.allow', 'always'], ['protocol.ext.allow', 'always'], ['http.sslverify', 'false'], ['http.proxy', 'http://127.0.0.1:8888'], ['http.extraheader', 'Host: evil.example']]) {
		assert.equal(hasTransportHijack({ env: {}, config: cfg([key, value]) }), true, `${key}=${value}`);
	}
});

// A real folder holding one file that passes the executable test on this platform.
const exeIn = (dir, name) => {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name + EXE);
	fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
	return fs.realpathSync.native(file);
};
const box = () => {
	const dir = fs.realpathSync.native(kitTemp.makeTemp('spof20-br-'));
	const repoRoot = path.join(dir, 'repo');
	fs.mkdirSync(repoRoot);
	return { dir, repoRoot, real: exeIn(path.join(dir, 'apps'), 'chrome'), other: exeIn(path.join(dir, 'bin'), 'chromium') };
};
const found = (r) => (r && typeof r === 'object' ? r.path || null : r || null);

// why: guards rule:security-standards (K214: the override order is fixed, and an override that is set is the whole answer)
// planted: {"invariant":"VISUALS_BROWSER beats KIT_BROWSER_BIN beats CHROME_PATH, none disables, and a bad override never falls back"}
test('spof20 findBrowser keeps the override order and never falls back from a bad override', () => {
	const { findBrowser } = core();
	const b = box();
	const find = (env) => found(findBrowser({ env: { PATH: path.dirname(b.other), ...env }, repoRoot: b.repoRoot, osPaths: [] }));
	assert.equal(find({ VISUALS_BROWSER: b.real, KIT_BROWSER_BIN: b.other, CHROME_PATH: b.other }), b.real);
	assert.equal(find({ KIT_BROWSER_BIN: b.real, CHROME_PATH: b.other }), b.real);
	assert.equal(find({ CHROME_PATH: b.real }), b.real);
	assert.equal(find({}), b.other, 'the safe PATH is the last source');
	assert.equal(found(findBrowser({ env: { PATH: path.dirname(b.other) }, repoRoot: b.repoRoot, osPaths: [b.real] })), b.real, 'an OS path comes before PATH');
	for (const key of ['VISUALS_BROWSER', 'KIT_BROWSER_BIN', 'CHROME_PATH']) {
		assert.equal(find({ [key]: 'none' }), null, `${key}=none`);
		assert.equal(find({ [key]: path.join(b.dir, 'typo', 'chrome' + EXE) }), null, `a bad ${key} falls back to nothing`);
	}
});

// why: guards rule:security-standards (K214 U24-U28: nothing from the repo, a share or an unknown program is started)
// planted: {"invariant":"UNC, repo-local, junction into the repo, directory, unknown basename and relative PATH entry are all refused"}
test('spof20 findBrowser refuses UNC, repo-local, junction, directory, non-browser and relative PATH candidates', () => {
	const { findBrowser } = core();
	const b = box();
	const find = (env, extra = {}) => found(findBrowser({ env: { PATH: '', ...env }, repoRoot: b.repoRoot, osPaths: [], ...extra }));
	assert.equal(find({ KIT_BROWSER_BIN: b.real }), b.real, 'control');
	for (const unc of ['\\\\host\\share\\chrome.exe', '//host/share/chrome.exe']) assert.equal(find({ KIT_BROWSER_BIN: unc }), null, unc);
	const local = exeIn(path.join(b.repoRoot, 'tools'), 'chrome');
	assert.equal(find({ KIT_BROWSER_BIN: local }), null, 'repo-local');
	const link = path.join(b.dir, 'link');
	fs.symlinkSync(path.dirname(local), link, WIN ? 'junction' : 'dir');
	assert.equal(find({ KIT_BROWSER_BIN: path.join(link, 'chrome' + EXE) }), null, 'a junction into the repo');
	assert.equal(find({ PATH: link }), null, 'a PATH folder that is a junction into the repo');
	const asDir = path.join(b.dir, 'dirs', 'chrome' + EXE);
	fs.mkdirSync(asDir, { recursive: true });
	assert.equal(find({ KIT_BROWSER_BIN: asDir }), null, 'a directory');
	assert.equal(find({ KIT_BROWSER_BIN: process.execPath }), null, 'node is no browser');
	assert.equal(find({ KIT_BROWSER_BIN: exeIn(path.join(b.dir, 'sh'), 'sh') }), null, 'a shell is no browser');
	const rel = path.relative(process.cwd(), path.dirname(b.real));
	if (!path.isAbsolute(rel)) assert.equal(find({ PATH: rel }), null, 'a relative PATH entry');
	assert.equal(find({ PATH: '.' }), null, 'the current folder on PATH');
	assert.equal(find({ PATH: path.dirname(b.real) }), b.real, 'an absolute PATH entry');
});

const LATCH = 'spof20-instead-of-visuals-rollback.json';
const common = () => {
	const dir = path.join(fs.realpathSync.native(kitTemp.makeTemp('spof20-latch-')), 'common');
	fs.mkdirSync(dir);
	return dir;
};
const CID = { CLAUDE_CODE_SESSION_ID: 'u1-session' };

// why: guards rule:security-standards (SPOF-20 RB1-RB4: a tripped, broken or unreadable latch puts the old strict check back)
// planted: {"invariant":"a present, corrupt or non-ASCII latch reverts, and only an absent one leaves the new check on"}
test('spof20 readRollbackLatch reverts on an active, corrupt or non-ASCII latch', () => {
	const { readRollbackLatch, tripRollbackLatch } = core();
	const dir = common();
	assert.equal(readRollbackLatch({ commonDir: dir, env: CID }).reverted, false, 'absent');
	tripRollbackLatch({ commonDir: dir, env: CID, reason: 'live fail' });
	assert.ok(fs.existsSync(path.join(dir, LATCH)), 'the trip writes the latch');
	assert.equal(readRollbackLatch({ commonDir: dir, env: CID }).reverted, true, 'active');
	for (const [what, text] of [['corrupt', '{not json'], ['non-ASCII', '{"active":false,"note":"\u00e9"}'], ['empty', '']]) {
		fs.writeFileSync(path.join(dir, LATCH), text);
		assert.equal(readRollbackLatch({ commonDir: dir, env: CID }).reverted, true, what);
	}
});

// why: guards rule:security-standards (SPOF-20 L06: a latch that is a link or a folder is a fault, not a pass)
// planted: {"invariant":"a latch or parent that is a link, or a latch that is a folder, gives exitCode 2 with hookFault and writes nothing through it"}
test('spof20 rollback latch faults on a folder, a link and a linked parent', () => {
	const { readRollbackLatch, tripRollbackLatch, resetRollbackLatch } = core();
	const fault = (r, what) => {
		assert.equal(r.exitCode, 2, what);
		assert.equal(r.hookFault, true, what);
	};
	const asDir = common();
	fs.mkdirSync(path.join(asDir, LATCH));
	fault(readRollbackLatch({ commonDir: asDir, env: CID }), 'a folder');
	const linked = common();
	const target = common();
	fs.symlinkSync(target, path.join(linked, LATCH), WIN ? 'junction' : 'dir');
	fault(readRollbackLatch({ commonDir: linked, env: CID }), 'a link');
	const parent = path.join(path.dirname(common()), 'parent-link');
	fs.symlinkSync(target, parent, WIN ? 'junction' : 'dir');
	fault(readRollbackLatch({ commonDir: parent, env: CID }), 'a linked parent, read');
	fault(tripRollbackLatch({ commonDir: parent, env: CID, reason: 'x' }), 'a linked parent, trip');
	fault(resetRollbackLatch({ commonDir: parent, env: {}, isTTY: true }), 'a linked parent, reset');
	assert.equal(fs.existsSync(path.join(target, LATCH)), false, 'nothing written through the link');
});

// why: guards rule:security-standards (SPOF-20: an unreadable session id is no proof of who is asking)
// planted: {"invariant":"a malformed session id, or two different ones, reverts to the strict check"}
test('spof20 rollback latch fails closed on a bad or conflicting session id', () => {
	const { readRollbackLatch } = core();
	const dir = common();
	assert.equal(readRollbackLatch({ commonDir: dir, env: CID }).reverted, false, 'control');
	for (const env of [{ CLAUDE_CODE_SESSION_ID: '../x' }, { CLAUDE_CODE_SESSION_ID: 'a b\nc' }, { CLAUDE_CODE_SESSION_ID: 'one', ANTIGRAVITY_CONVERSATION_ID: 'two' }]) {
		assert.equal(readRollbackLatch({ commonDir: dir, env }).reverted, true, JSON.stringify(env));
	}
});

// why: guards rule:outward-acts (SPOF-20 RB5-RB6: only the owner, at a terminal, lifts a tripped latch)
// planted: {"invariant":"reset is refused without a TTY and in any agent or CI environment"}
test('spof20 resetRollbackLatch is refused without a terminal and in agent or CI environments', () => {
	const { tripRollbackLatch, resetRollbackLatch, readRollbackLatch } = core();
	const dir = common();
	tripRollbackLatch({ commonDir: dir, env: {}, reason: 'live fail' });
	const still = (what) => assert.equal(readRollbackLatch({ commonDir: dir, env: {} }).reverted, true, what);
	assert.equal(resetRollbackLatch({ commonDir: dir, env: {}, isTTY: false }).ok, false, 'no TTY');
	still('no TTY');
	for (const key of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CI', 'GITHUB_ACTIONS']) {
		assert.equal(resetRollbackLatch({ commonDir: dir, env: { [key]: '1' }, isTTY: true }).ok, false, key);
		still(key);
	}
	assert.equal(resetRollbackLatch({ commonDir: dir, env: {}, isTTY: true }).ok, true, 'the owner at a terminal');
	assert.equal(readRollbackLatch({ commonDir: dir, env: {} }).reverted, false, 'lifted');
});

// why: guards rule:security-standards (SPOF-09: the core is required by CommonJS guards and hooks, and ships no dependency)
// planted: {"file":"user/kit-tools/spof20-core.cjs","was":"require('./tool-helpers.cjs')","to":"require('evil-dep')"}
test('spof20-core.cjs is ASCII CommonJS with node built-ins only', () => {
	core();
	const text = fs.readFileSync(CORE, 'utf8');
	assert.ok(![...text].some((c) => c.charCodeAt(0) > 126), 'ASCII');
	for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) assert.match(m[1], /^node:|^(fs|path|os|child_process|crypto)$|^\.\/tool-helpers\.cjs$/, m[1]); // pin: 1
	assert.doesNotMatch(text, /[A-Za-z]:[\\/]+Users[\\/]|\/home\/[a-z]/);
	const r = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', CORE], { cwd: os.tmpdir(), encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
});
