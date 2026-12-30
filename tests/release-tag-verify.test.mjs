// Tests for scripts/release-tag-verify.mjs and untagged-base recovery in scripts/build-record.mjs (Intake #196).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { tagParity } from '../scripts/build-record.mjs';
import { verifyReleaseTag } from '../scripts/release-tag-verify.mjs';

kitTemp.sessionRoot();

const sh = (cwd, ...args) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e.invalid', ...args], { cwd, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout.trim();
};

// why: guards rule:ci-gate (Phase 2 recovery allows 1 untagged-base row on VERSION bump, rejects VERSION decrease, merges base allowlist first, and keeps self-exemption banned)
test('Phase 2 tagParity allows single untagged-base recovery, rejects VERSION decrease, merges base allowlist, and bans self-exemption', () => {
	const dir = kitTemp.makeTemp('phase2-tag-parity-');
	try {
		sh(dir, 'init', '-q', '-b', 'main');
		fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.4\n');
		fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), '{}\n');
		sh(dir, 'add', '.');
		sh(dir, 'commit', '-qm', 'release 2.4.4');
		const sha244 = sh(dir, 'rev-parse', 'HEAD');
		sh(dir, 'tag', 'v2.4.4', sha244);

		// Untagged 2.4.5 on main (red-main base).
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.5\n');
		sh(dir, 'commit', '-qam', 'release 2.4.5');
		const sha245 = sh(dir, 'rev-parse', 'HEAD');

		// 1. Valid untagged-base recovery: 2.4.5 -> 2.4.6 bundling exactly 1 untagged-base row for 2.4.5 @ sha245.
		sh(dir, 'checkout', '-q', '-b', 'pr-recover');
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.6\n');
		fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), JSON.stringify({
			'2.4.5': { commit: sha245, reason: 'main CI failed; superseded by v2.4.6 recovery' },
		}) + '\n');
		sh(dir, 'commit', '-qam', 'recover 2.4.6');
		const ok = tagParity(dir, { base: 'main', head: 'HEAD' });
		assert.deepEqual(ok.faults, [], `Phase 2 single untagged-base recovery must pass: ${ok.faults}`);

		// 2. Self-exemption (2.4.6 in allowlist) is STILL banned.
		fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), JSON.stringify({
			'2.4.5': { commit: sha245, reason: 'main CI failed; superseded by v2.4.6 recovery' },
			'2.4.6': { commit: sha245, reason: 'attempting self exemption of head version' },
		}) + '\n');
		sh(dir, 'commit', '-qam', 'self exempt');
		const selfEx = tagParity(dir, { base: 'main', head: 'HEAD' });
		assert.match(selfEx.faults.join('\n'), /self-exempt/, 'self-exemption must remain banned');

		// 3. VERSION decrease (2.4.5 -> 2.4.4) is rejected.
		sh(dir, 'checkout', '-q', 'main');
		sh(dir, 'checkout', '-q', '-b', 'pr-decrease');
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.4\n');
		sh(dir, 'commit', '-qam', 'revert version');
		const dec = tagParity(dir, { base: 'main', head: 'HEAD' });
		assert.match(dec.faults.join('\n'), /VERSION decrease is forbidden/, 'VERSION decrease must fail');

		// 4. Stale PR branch cannot clobber an allowlist entry already merged to base.
		sh(dir, 'checkout', '-q', 'main');
		sh(dir, 'checkout', '-q', '-b', 'pr-stale');
		fs.writeFileSync(path.join(dir, 'README.md'), 'hi\n');
		sh(dir, 'add', 'README.md');
		sh(dir, 'commit', '-qm', 'docs edit on stale branch');
		sh(dir, 'checkout', '-q', 'main');
		fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), JSON.stringify({
			'2.4.5': { commit: sha245, reason: 'allowlisted on base main after stale branch cut' },
		}) + '\n');
		sh(dir, 'commit', '-qam', 'allowlist 2.4.5 on main');
		sh(dir, 'checkout', '-q', 'pr-stale');
		const merged = tagParity(dir, { base: 'main', head: 'HEAD' });
		assert.deepEqual(merged.faults, [], `base allowlist must merge first so stale branch passes: ${merged.faults}`);
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:ci-gate (release-tag-verify runs RETRO-G7 on tag push, PR watched-file changes, and push event.before with root guard)
test('release-tag-verify enforces first-parent VERSION bump on tag, watches release files on PR, and guards root commit on push', () => {
	const dir = kitTemp.makeTemp('release-tag-verify-');
	try {
		sh(dir, 'init', '-q', '-b', 'main');
		fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.4\n');
		fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), '{}\n');
		sh(dir, 'add', '.');
		sh(dir, 'commit', '-qm', 'init 2.4.4');
		const sha244 = sh(dir, 'rev-parse', 'HEAD');
		sh(dir, 'tag', 'v2.4.4', sha244);

		// Root commit push guard (zero sha) passes cleanly.
		const rootPush = verifyReleaseTag({ mode: 'push', before: '0000000000000000000000000000000000000000', head: 'HEAD', root: dir });
		assert.equal(rootPush.ok, true, JSON.stringify(rootPush));

		// Bump to 2.4.5 and tag v2.4.5 -> passes tag mode.
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.5\n');
		sh(dir, 'commit', '-qam', 'bump 2.4.5');
		const sha245 = sh(dir, 'rev-parse', 'HEAD');
		sh(dir, 'tag', 'v2.4.5', sha245);
		const tagOk = verifyReleaseTag({ mode: 'tag', tag: 'v2.4.5', head: 'HEAD', checkTagHead: true, root: dir });
		assert.equal(tagOk.ok, true, JSON.stringify(tagOk));

		// 0-bump hotfix descendant commit after a real VERSION bump:
		// (1) tag still pointing at prior bump commit fails --check-tag-head;
		// (2) moving tag v2.4.5 onto the hotfix descendant passes --check-tag-head;
		// (3) wrong tag version still fails.
		fs.writeFileSync(path.join(dir, 'README.md'), 'touch\n');
		sh(dir, 'add', 'README.md');
		sh(dir, 'commit', '-qm', 'hotfix descendant commit');
		const shaHotfix = sh(dir, 'rev-parse', 'HEAD');
		const tagMismatch = verifyReleaseTag({ mode: 'tag', tag: 'v2.4.5', head: 'HEAD', checkTagHead: true, root: dir });
		assert.equal(tagMismatch.ok, false);
		assert.match(tagMismatch.faults.join('\n'), /does not match HEAD/);

		sh(dir, 'tag', '-f', 'v2.4.5', shaHotfix);
		const tagHotfixOk = verifyReleaseTag({ mode: 'tag', tag: 'v2.4.5', head: 'HEAD', checkTagHead: true, root: dir });
		assert.equal(tagHotfixOk.ok, true, JSON.stringify(tagHotfixOk));

		const tagWrongVer = verifyReleaseTag({ mode: 'tag', tag: 'v2.4.9', head: 'HEAD', checkTagHead: true, root: dir });
		assert.equal(tagWrongVer.ok, false);
		assert.match(tagWrongVer.faults.join('\n'), /does not match VERSION=2\.4\.5/);

		// Non-bump first-parent VERSION touch (parent already has the same VERSION) -> fails closed,
		// both directly on the no-op VERSION commit and on a subsequent hotfix descendant.
		sh(dir, 'checkout', '-q', '-b', 'noop-version-touch');
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.5 \n');
		sh(dir, 'commit', '-qam', 'no-op VERSION whitespace touch');
		const shaNoop = sh(dir, 'rev-parse', 'HEAD');
		sh(dir, 'tag', '-f', 'v2.4.5', shaNoop);
		const tagNoop = verifyReleaseTag({ mode: 'tag', tag: 'v2.4.5', head: 'HEAD', checkTagHead: true, root: dir });
		assert.equal(tagNoop.ok, false);
		assert.match(tagNoop.faults.join('\n'), /first-parent VERSION commit .* did not bump VERSION \(parent is already 2\.4\.5\)/);

		fs.writeFileSync(path.join(dir, 'README.md'), 'touch 2\n');
		sh(dir, 'commit', '-qam', 'descendant after no-op VERSION touch');
		sh(dir, 'tag', '-f', 'v2.4.5', sh(dir, 'rev-parse', 'HEAD'));
		const tagNoopDesc = verifyReleaseTag({ mode: 'tag', tag: 'v2.4.5', head: 'HEAD', checkTagHead: true, root: dir });
		assert.equal(tagNoopDesc.ok, false);
		assert.match(tagNoopDesc.faults.join('\n'), /first-parent VERSION commit .* did not bump VERSION \(parent is already 2\.4\.5\)/);

		// Return to main at shaHotfix (with v2.4.5 restored on shaHotfix) for PR/push checks below.
		sh(dir, 'checkout', '-q', 'main');
		sh(dir, 'tag', '-f', 'v2.4.5', shaHotfix);

		// PR mode skips when VERSION is unchanged even if another WATCHED_PATH changes (U4 hotfix decoupling),
		// while --always and explicit VERSION bumps stay 100% hard-blocking.
		const prSkip = verifyReleaseTag({ mode: 'pr', base: sha245, head: 'HEAD', root: dir });
		assert.equal(prSkip.ok, true);
		assert.equal(prSkip.skipped, true);

		fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'scripts', 'release-tag-verify.mjs'), '// hotfix touch\n');
		sh(dir, 'add', 'scripts/release-tag-verify.mjs');
		sh(dir, 'commit', '-qm', 'hotfix watched path without VERSION bump');
		const prHotfix = verifyReleaseTag({ mode: 'pr', base: sha245, head: 'HEAD', root: dir });
		assert.equal(prHotfix.ok, true, `hotfix without VERSION bump must skip tagParity: ${JSON.stringify(prHotfix)}`);
		assert.equal(prHotfix.skipped, true);

		const pushHotfix = verifyReleaseTag({ mode: 'push', before: sha245, head: 'HEAD', root: dir });
		assert.equal(pushHotfix.ok, true, `push hotfix without VERSION bump must skip tagParity: ${JSON.stringify(pushHotfix)}`);
		assert.equal(pushHotfix.skipped, true);

		fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), '{bad json\n');
		sh(dir, 'commit', '-qam', 'corrupt allowlist');
		const prAlways = verifyReleaseTag({ mode: 'pr', base: sha245, head: 'HEAD', always: true, root: dir });
		assert.equal(prAlways.ok, false);
		assert.equal(prAlways.skipped, false);
		assert.match(prAlways.faults.join('\n'), /corrupt JSON/);

		// Explicit VERSION bump remains 100% hard-blocking.
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.6\n');
		sh(dir, 'commit', '-qam', 'bump VERSION with corrupt allowlist');
		const prBump = verifyReleaseTag({ mode: 'pr', base: sha245, head: 'HEAD', root: dir });
		assert.equal(prBump.ok, false);
		assert.equal(prBump.skipped, false);
		assert.match(prBump.faults.join('\n'), /corrupt JSON/);
	} finally {
		kitTemp.removeTemp(dir);
	}
});
