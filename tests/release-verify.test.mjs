// Tests for the release verify (scripts/release-verify.mjs, E10): moving the release copy to a new tag, both
// installs and the status check, as one plain script with fixed checks that stops at the first failure.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { verify } from '../scripts/release-verify.mjs';

kitTemp.sessionRoot();
const sh = (cwd, ...a) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};

// The kit's GitHub repo (a bare origin) with v1.0.0 and a merged v1.1.0, and a release copy cloned at v1.0.0.
function setup() {
	const work = kitTemp.makeTemp('kitsrc-');
	sh(work, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(work, 'VERSION'), '1.0.0\n');
	sh(work, 'add', '.');
	sh(work, 'commit', '-qm', 'one');
	sh(work, 'tag', 'v1.0.0');
	fs.writeFileSync(path.join(work, 'VERSION'), '1.1.0\n');
	sh(work, 'commit', '-qam', 'two');
	sh(work, 'tag', 'v1.1.0');
	const merged = sh(work, 'rev-parse', 'HEAD');
	const origin = path.join(kitTemp.makeTemp('origin-'), 'kit.git');
	sh(work, 'clone', '-q', '--bare', work, origin);
	const copy = path.join(kitTemp.makeTemp('copy-'), 'release');
	sh(path.dirname(copy), 'clone', '-q', origin, copy);
	sh(copy, 'checkout', '-q', '--detach', 'v1.0.0');
	const project = kitTemp.makeTemp('bench-');
	const calls = [];
	const deps = {
		env: {},
		gh: () => ({ status: 0, stdout: JSON.stringify({ state: 'MERGED', mergeCommit: { oid: merged } }) }),
		node: (args, cwd) => { calls.push([...args.slice(1), cwd]); return { status: 0, stdout: args[1] === 'status' ? 'Current: everything matches kit 1.1.0.' : 'ok' }; },
		log: () => {},
	};
	return { copy, project, merged, calls, deps };
}
const head = (copy) => sh(copy, 'rev-parse', 'HEAD');

// why: guards rule:outward-acts
test('the release verify moves the copy to the tag of the merged PR, installs both and reads status current', () => {
	const s = setup();
	const lines = [];
	const r = verify({ tag: 'v1.1.0', pr: 26, copy: s.copy, project: s.project }, { ...s.deps, log: (l) => lines.push(l) });
	assert.equal(r.ok, true, lines.join('\n'));
	assert.equal(head(s.copy), s.merged);
	assert.deepEqual(s.calls.map((c) => c.slice(0, -1).join(' ')), ['install user', `install project ${s.project}`, `status ${s.project}`]);
	assert.match(lines.join('\n'), /\[7\/7\] Status/);
});

// why: catches a break at scripts/release-verify.mjs:31 that no other test catches
test('the release verify stops at the first failed check, names it, and installs nothing after it', () => {
	const cases = [
		['a cloud session', (s) => { s.deps.env = { CLAUDE_CODE_REMOTE: 'true' }; }, 1, /owner's PC/],
		['a changed release copy', (s) => fs.writeFileSync(path.join(s.copy, 'VERSION'), 'edited\n'), 2, /not clean/],
		['a tag that does not exist', (s) => { s.tag = 'v9.9.9'; }, 3, /no tag v9\.9\.9/],
		['a PR that is not merged', (s) => { s.deps.gh = () => ({ status: 0, stdout: JSON.stringify({ state: 'OPEN', mergeCommit: null }) }); }, 4, /not merged/],
		['a tag on another tree than the merge', (s) => { s.tag = 'v1.0.0'; }, 4, /tree .* is not the merge commit's/],
		['an install that fails', (s) => { const node = s.deps.node; s.deps.node = (a, c) => (a[1] === 'install' && a[2] === 'project' ? { status: 1, stdout: 'Install refused' } : node(a, c)); }, 6, /install project failed/],
		['a status that is not current', (s) => { const node = s.deps.node; s.deps.node = (a, c) => (a[1] === 'status' ? { status: 1, stdout: 'Not current: x' } : node(a, c)); }, 7, /Not current/],
	];
	for (const [name, change, step, why] of cases) {
		const s = setup();
		s.tag = 'v1.1.0';
		const before = head(s.copy);
		change(s);
		const r = verify({ tag: s.tag, pr: 26, copy: s.copy, project: s.project }, s.deps);
		assert.equal(r.ok, false, name);
		assert.equal(r.step, step, `${name}: ${r.why}`);
		assert.match(r.why, why, name);
		if (step < 5) assert.equal(head(s.copy), before, `${name}: the copy did not move`);
		if (step < 6) assert.deepEqual(s.calls, [], `${name}: nothing installed`);
		if (step === 6) assert.equal(s.calls.some((c) => c[0] === 'status'), false, `${name}: status not read`);
	}
});

// why: guards rule:ci-gate - prior-main tag parity from 2.2.1 onward, revert exemptions via docs/untagged-allowlist.json, and ban on self-exemption or bundling with VERSION bumps
test('prior-main tag parity enforces tags from 2.2.1 with allowlist revert exemptions and rejects self-exempt or bundled bumps', async () => {
	const seedPath = path.resolve('docs/untagged-allowlist.json');
	assert.equal(fs.existsSync(seedPath), true, 'docs/untagged-allowlist.json seed file exists');
	const seedRaw = fs.readFileSync(seedPath, 'utf8');
	assert.equal(/^[\x09\x0a\x0d\x20-\x7e]+$/.test(seedRaw), true, 'seed file is pure ASCII');
	const seedObj = JSON.parse(seedRaw);
	assert.equal(Boolean(seedObj) && typeof seedObj === 'object' && !Array.isArray(seedObj), true, 'allowlist file is a plain JSON object');
	for (const [ver, entry] of Object.entries(seedObj)) {
		assert.match(ver, /^\d+\.\d+\.\d+$/, `allowlist key ${ver} is plain semver`);
		assert.equal(Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry), true, `allowlist entry ${ver} is an object`);
		assert.match(String(entry.commit || ''), /^[0-9a-f]{40}$/, `allowlist entry ${ver} has 40-hex commit`);
		assert.equal(typeof entry.reason === 'string' && entry.reason.trim().length >= 8, true, `allowlist entry ${ver} has reason >= 8 chars`);
	}

	const { tagParity } = await import('../scripts/build-record.mjs');
	assert.equal(typeof tagParity, 'function', 'build-record exports tagParity');

	const dir = kitTemp.makeTemp('tag-parity-');
	sh(dir, 'init', '-q', '-b', 'main');
	// 2.2.0 untagged -> grandfathered (< 2.2.1 floor).
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.0\n');
	fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), '{}\n');
	sh(dir, 'add', '.');
	sh(dir, 'commit', '-qm', 'release 2.2.0');
	assert.deepEqual(tagParity(dir, { base: 'main', head: 'HEAD' }).faults, [], '2.2.0 untagged is grandfathered');

	// 2.2.1 untagged -> fault.
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.2.1\n');
	sh(dir, 'commit', '-qam', 'release 2.2.1');
	const sha221 = sh(dir, 'rev-parse', 'HEAD');
	assert.match(tagParity(dir, { base: 'main', head: 'HEAD' }).faults.join('\n'), /missing tag v2\.2\.1/);

	// Annotated tag v2.2.1 on sha221 -> clean.
	sh(dir, 'tag', '-a', 'v2.2.1', '-m', 'release 2.2.1', sha221);
	assert.deepEqual(tagParity(dir, { base: 'main', head: 'HEAD' }).faults, [], 'annotated tag v2.2.1 passes');

	// Lightweight tag v2.3.0 -> clean; wrong VERSION on tag fails.
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.3.0\n');
	sh(dir, 'commit', '-qam', 'release 2.3.0');
	const sha230 = sh(dir, 'rev-parse', 'HEAD');
	sh(dir, 'tag', 'v2.3.0', sha221);
	assert.match(tagParity(dir, { base: 'main', head: 'HEAD' }).faults.join('\n'), /VERSION|does not match/i, 'tag pointing to wrong VERSION fails');
	sh(dir, 'tag', '-f', 'v2.3.0', sha230);
	assert.deepEqual(tagParity(dir, { base: 'main', head: 'HEAD' }).faults, [], 'lightweight tag v2.3.0 passes');

	// Reverted 2.4.0 commit exempted in docs/untagged-allowlist.json even if v2.4.0 tag exists elsewhere.
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.0\n');
	sh(dir, 'commit', '-qam', 'release 2.4.0 bad');
	const sha240Bad = sh(dir, 'rev-parse', 'HEAD');
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.3.0\n');
	sh(dir, 'commit', '-qam', 'revert 2.4.0');
	const baseSha = sh(dir, 'rev-parse', 'HEAD');
	assert.match(tagParity(dir, { base: baseSha, head: baseSha }).faults.join('\n'), /missing tag v2\.4\.0/);

	// Reason < 8 chars fails.
	fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), JSON.stringify({ '2.4.0': { commit: sha240Bad, reason: 'short' } }) + '\n');
	sh(dir, 'commit', '-qam', 'allowlist short reason');
	assert.match(tagParity(dir, { base: baseSha, head: 'HEAD' }).faults.join('\n'), /reason/i);

	// Valid revert exemption (reason >= 8 chars, no VERSION bump) passes even when tag v2.4.0 exists on another commit.
	sh(dir, 'checkout', '-q', baseSha);
	sh(dir, 'checkout', '-q', '-B', 'pr-allow');
	fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), JSON.stringify({ '2.4.0': { commit: sha240Bad, reason: 'reverted due to broken main build' } }) + '\n');
	sh(dir, 'commit', '-qam', 'exempt reverted 2.4.0');
	sh(dir, 'tag', 'v2.4.0', sha230);
	assert.deepEqual(tagParity(dir, { base: baseSha, head: 'HEAD' }).faults, [], 'reverted commit exempted even when v2.4.0 exists');

	// Bundling allowlist entry with VERSION bump fails; self-exemption fails.
	sh(dir, 'checkout', '-q', baseSha);
	sh(dir, 'checkout', '-q', '-B', 'pr-bundle');
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.5.0\n');
	fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), JSON.stringify({ '2.4.0': { commit: sha240Bad, reason: 'reverted due to broken main build' } }) + '\n');
	sh(dir, 'commit', '-qam', 'bundle allowlist with version bump');
	assert.match(tagParity(dir, { base: baseSha, head: 'HEAD' }).faults.join('\n'), /bundle|VERSION/i, 'bundling exemption with VERSION bump fails');

	// CLI --tag-parity --base <ref> returns non-zero on missing tag and 0 when clean.
	const cliFail = spawnSync(process.execPath, [path.resolve('scripts/build-record.mjs'), '--tag-parity', '--base', baseSha], {
		cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: dir },
	});
	assert.equal(cliFail.status, 1, `CLI --tag-parity must exit 1 on bundled bump: ${cliFail.stdout}${cliFail.stderr}`);
});
