// U2 (#162 BOARD-OPEN-AUTO): user/kit-tools/build-key.mjs, the one build key and the one opened latch every tool shares
// through <git common dir>/kit-dashboard-builds.json.
//
// Contract pinned here:
//   exports BUILDS_FILE ('kit-dashboard-builds.json'), BUILDS_CAP (16384), readSharedBuilds(common), updateSharedBuild(common,
//   key, change), claimOpen(common, key, reason), releaseOpen(common, key), resolveBuildKey({ root, branch, fallback, common }).
//   The file is { version: 1, builds: { <key>: { anchor, openedAt, openReason, dismissedAt, updatedAt } }, updatedAt }, pure
//   printable ASCII, at most 16384 bytes, a plain file with nlink 1; a link, a hard link, an oversized or a non-ASCII file is
//   never read or written. There is no KIT_BUILD_KEY environment variable and no flag.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(SRC, 'user', 'kit-tools', 'build-key.mjs');
const load = async () => {
	assert.ok(fs.existsSync(FILE), 'user/kit-tools/build-key.mjs is missing');
	return import(pathToFileURL(FILE).href);
};
const git = (dir, ...a) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};
const commit = (dir, msg) => {
	fs.writeFileSync(path.join(dir, `${msg}.txt`), msg);
	git(dir, 'add', '-A');
	git(dir, 'commit', '-qm', msg);
	return git(dir, 'rev-parse', 'HEAD');
};
const mainRepo = () => {
	const dir = kitTemp.makeTemp('bk-repo-');
	git(dir, 'init', '-q', '-b', 'main');
	commit(dir, 'base');
	return { dir, common: fs.realpathSync.native(path.join(dir, '.git')) };
};

// why: catches a shared record that is not plain, capped ASCII, or that follows a link out of the git folder
test('U2 #162 build-key.mjs writes kit-dashboard-builds.json as capped pure-ASCII with an atomic, locked, link-proof update', async () => {
	const mod = await load();
	assert.equal(mod.BUILDS_FILE, 'kit-dashboard-builds.json');
	assert.equal(mod.BUILDS_CAP, 16384);
	for (const name of ['readSharedBuilds', 'updateSharedBuild', 'claimOpen', 'releaseOpen', 'resolveBuildKey']) assert.equal(typeof mod[name], 'function', `build-key.mjs exports ${name}`);
	const { common } = mainRepo();
	const file = path.join(common, mod.BUILDS_FILE);

	assert.deepEqual(mod.readSharedBuilds(common).builds, {}, 'a missing file holds no builds');
	const entry = mod.updateSharedBuild(common, 'feat-a', (e) => { e.anchor = 'a'.repeat(40); e.openReason = 'auto'; });
	assert.ok(entry && entry.anchor === 'a'.repeat(40), 'the entry is returned');
	const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
	assert.equal(doc.version, 1);
	assert.ok(doc.builds['feat-a'] && typeof doc.updatedAt === 'string');
	const raw = fs.readFileSync(file, 'latin1');
	assert.match(raw, /^[\x20-\x7e\r\n]+$/, 'pure printable ASCII');
	assert.deepEqual(fs.readdirSync(common).filter((n) => n.startsWith(mod.BUILDS_FILE) && n !== mod.BUILDS_FILE), [], 'no temp or lock file is left behind');

	// A value outside the contract never reaches the disk: a non-ASCII or oversized reason is cleaned, an unknown field dropped.
	mod.updateSharedBuild(common, 'feat-a', (e) => { e.openReason = 'caf\u00e9 \u2192 open'; e.extra = 'x'; e.anchor = 'not-a-sha'; });
	const again = fs.readFileSync(file, 'latin1');
	assert.match(again, /^[\x20-\x7e\r\n]+$/, 'still pure ASCII after a hostile reason');
	assert.ok(!('extra' in JSON.parse(again).builds['feat-a']), 'an unknown field is dropped');
	assert.ok(!/not-a-sha/.test(again), 'an anchor that is not a 40-hex commit is dropped');

	// 16384 B cap: the oldest entries go first and the file stays within the cap.
	for (let i = 0; i < 300; i++) mod.updateSharedBuild(common, `build-${i}`, (e) => { e.anchor = 'b'.repeat(40); e.openedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(); });
	assert.ok(fs.statSync(file).size <= 16384, `the file is ${fs.statSync(file).size} B`);
	const kept = JSON.parse(fs.readFileSync(file, 'utf8')).builds;
	assert.ok(kept['build-299'] && !kept['build-0'], 'the newest stays, the oldest goes');
});

// why: catches a symlink, junction, hard link, oversized or non-ASCII shared file being read or written through
test('U2 #162 build-key.mjs refuses a symlink or junction, nlink !== 1, a file over 16384 B and non-ASCII text', async () => {
	const mod = await load();
	const { common } = mainRepo();
	const file = path.join(common, mod.BUILDS_FILE);
	const victim = path.join(kitTemp.makeTemp('bk-victim-'), 'victim.json');
	fs.writeFileSync(victim, '{"version":1,"builds":{}}\n');

	let linked = true;
	try { fs.symlinkSync(victim, file, 'file'); } catch { linked = false; }
	if (!linked) {
		try { fs.symlinkSync(path.dirname(victim), file, 'junction'); linked = true; } catch { /* no link right on this machine */ }
	}
	if (linked) {
		assert.equal(mod.readSharedBuilds(common).ok, false, 'a link is not read');
		assert.equal(mod.updateSharedBuild(common, 'feat-a', (e) => { e.openedAt = 'x'; }), null, 'a link is not written');
		assert.equal(fs.readFileSync(victim, 'utf8'), '{"version":1,"builds":{}}\n', 'the link target is untouched');
		fs.rmSync(file, { recursive: true, force: true });
	}

	fs.writeFileSync(file, '{"version":1,"builds":{}}\n');
	fs.linkSync(file, path.join(common, 'hardlink-copy'));
	assert.equal(mod.readSharedBuilds(common).ok, false, 'nlink 2 is not read');
	assert.equal(mod.updateSharedBuild(common, 'feat-a', (e) => { e.openedAt = 'x'; }), null, 'nlink 2 is not written');
	fs.rmSync(path.join(common, 'hardlink-copy'));

	fs.writeFileSync(file, `{"version":1,"builds":{},"pad":"${'x'.repeat(17000)}"}\n`);
	assert.equal(mod.readSharedBuilds(common).ok, false, 'a file over 16384 B is not read');
	fs.writeFileSync(file, '{"version":1,"builds":{"caf\u00e9":{}}}\n');
	assert.equal(mod.readSharedBuilds(common).ok, false, 'non-ASCII text is not read');
	fs.writeFileSync(file, '{not json');
	assert.deepEqual(mod.readSharedBuilds(common).builds, {}, 'a damaged file holds no builds');
	assert.ok(mod.updateSharedBuild(common, 'feat-a', (e) => { e.openedAt = '2026-01-01T00:00:00.000Z'; }), 'a damaged file is replaced whole');
});

// why: catches two tools both opening the page for one build, or an opened latch kept after the start failed
test('U2 #162 build-key.mjs claimOpen is won once under the lock, and releaseOpen gives it back', async () => {
	const mod = await load();
	const { common } = mainRepo();
	const first = mod.claimOpen(common, 'feat-a', 'auto');
	assert.equal(first.claimed, true);
	assert.ok(first.entry.openedAt && first.entry.openReason === 'auto');
	assert.equal(mod.claimOpen(common, 'feat-a', 'auto').claimed, false, 'the second claim loses');
	assert.equal(mod.claimOpen(common, 'feat-a', 'auto').reason, 'already_opened');
	mod.releaseOpen(common, 'feat-a');
	assert.equal(mod.readSharedBuilds(common).builds['feat-a'].openedAt, null, 'released');
	assert.equal(mod.claimOpen(common, 'feat-a', 'flag').claimed, true, 'a released claim can be won again');
	mod.updateSharedBuild(common, 'feat-b', (e) => { e.dismissedAt = '2026-01-01T00:00:00.000Z'; });
	const dismissed = mod.claimOpen(common, 'feat-b', 'auto');
	assert.equal(dismissed.claimed, false);
	assert.equal(dismissed.reason, 'dismissed');

	// Ten claimers at once: exactly one wins.
	const racer = `import { claimOpen } from ${JSON.stringify(pathToFileURL(FILE).href)}; process.stdout.write(String(claimOpen(${JSON.stringify(common)}, 'race', 'auto').claimed));`;
	const out = await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve) => {
		const child = spawn(process.execPath, ['--input-type=module', '-e', racer], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
		let text = '';
		child.stdout.on('data', (d) => { text += d; });
		child.on('close', () => resolve(text));
	})));
	assert.equal(out.filter((s) => s === 'true').length, 1, `claims won: ${out.join(',')}`);
});

// why: catches one build getting two keys (and so two dashboard opens) across linked worktrees, or a branch-only key
test('U2 #162 build-key.mjs resolveBuildKey gives one key to a branch and to its linked worktrees, with no env override', async () => {
	const mod = await load();
	const { dir, common } = mainRepo();
	git(dir, 'checkout', '-q', '-b', 'feat-first');
	const head1 = commit(dir, 'work-1');
	commit(dir, 'work-2');
	// This branch's own record wins.
	mod.updateSharedBuild(common, 'feat-first', (e) => { e.anchor = head1; });
	assert.equal(mod.resolveBuildKey({ root: dir, branch: 'feat-first', fallback: 'x', common }).key, 'feat-first');

	// A linked worktree on another branch that shares the build's commits takes the build's key.
	const wt = path.join(kitTemp.makeTemp('bk-wt-'), 'wt');
	git(dir, 'worktree', 'add', '-q', '-b', 'agent-u3', wt, 'HEAD');
	commit(wt, 'unit-3');
	const viaShare = mod.resolveBuildKey({ root: wt, branch: 'agent-u3', fallback: 'agent-u3', common });
	assert.equal(viaShare.key, 'feat-first', 'one key for the build');

	// A linked worktree with no own commit takes the key of the record made at this commit.
	const bare = path.join(kitTemp.makeTemp('bk-wt2-'), 'wt');
	git(dir, 'worktree', 'add', '-q', '-b', 'agent-u4', bare, 'HEAD');
	assert.equal(mod.resolveBuildKey({ root: bare, branch: 'agent-u4', fallback: 'agent-u4', common }).key, 'feat-first');

	// Nothing recorded: the branch name, or the fallback on main.
	const other = mainRepo();
	assert.equal(mod.resolveBuildKey({ root: other.dir, branch: 'feat/odd name', fallback: 'x', common: other.common }).key, 'feat-odd-name');
	assert.equal(mod.resolveBuildKey({ root: other.dir, branch: 'main', fallback: 'plan-file', common: other.common }).key, 'plan-file');
	assert.equal(mod.resolveBuildKey({ root: other.dir, branch: null, fallback: '', common: other.common }).key, 'build');

	// No environment variable or flag chooses the key.
	assert.equal(mod.resolveBuildKey({ root: other.dir, branch: 'feat-z', fallback: 'x', common: other.common, env: { KIT_BUILD_KEY: 'evil' } }).key, 'feat-z');
	const src = fs.readFileSync(FILE, 'utf8');
	assert.doesNotMatch(src, /KIT_BUILD_KEY/, 'build-key.mjs knows no KIT_BUILD_KEY');
	assert.doesNotMatch(src, /process\.env/, 'build-key.mjs reads no environment');
});

// why: Sweep L1 R1-F6 & R1-F7: refuses symlink/junction on common or any ancestor, and routes git through safeSpawn.gitRead
test('Sweep L1 R1-F6/R1-F7: build-key.mjs refuses symlinked common/ancestors and routes gitIn through safeSpawn.gitRead', async () => {
	const mod = await load();
	const { dir, common } = mainRepo();
	const linkBase = kitTemp.makeTemp('bk-anc-');
	const linkedRepo = path.join(linkBase, 'repo-link');
	fs.symlinkSync(dir, linkedRepo, process.platform === 'win32' ? 'junction' : 'dir');
	const commonViaAncestorLink = path.join(linkedRepo, '.git');

	const rAnc = mod.readSharedBuilds(commonViaAncestorLink);
	assert.equal(rAnc.ok, false, 'readSharedBuilds must refuse symlinked ancestor');
	assert.equal(rAnc.reason, 'link');
	assert.equal(mod.updateSharedBuild(commonViaAncestorLink, 'feat-a', (e) => { e.openedAt = '2026-01-01T00:00:00.000Z'; }), null, 'updateSharedBuild must refuse symlinked ancestor');

	const linkedCommon = path.join(linkBase, 'common-link');
	fs.symlinkSync(common, linkedCommon, process.platform === 'win32' ? 'junction' : 'dir');
	const rDir = mod.readSharedBuilds(linkedCommon);
	assert.equal(rDir.ok, false, 'readSharedBuilds must refuse symlinked common dir');
	assert.equal(rDir.reason, 'link');
	assert.equal(mod.updateSharedBuild(linkedCommon, 'feat-a', (e) => { e.openedAt = '2026-01-01T00:00:00.000Z'; }), null, 'updateSharedBuild must refuse symlinked common dir');

	// R1-F7: gitIn routes through safeSpawn.gitRead (no direct spawnSync)
	const src = fs.readFileSync(FILE, 'utf8');
	assert.match(src, /safeSpawn\.gitRead\(/, 'build-key.mjs must route gitIn through safeSpawn.gitRead');
	assert.doesNotMatch(src, /\bspawnSync\b/, 'build-key.mjs must not call raw spawnSync');
});
