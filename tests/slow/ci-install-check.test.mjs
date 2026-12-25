// T15 D1 and D2 (the owner, 2026-11-10): the install check proves in CI what the release verify proves on the
// owner's PC, so it must go red on a broken install and on a guard that lets a push through.
import { test } from '../harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

// why: guards rule:outward-acts and the owner's rule never to lower a gate (2026-11-10): a check that passes a kit
// whose push guard holds nothing, or whose install leaves a part unwired, is no check.
// planted: {"file":"scripts/ci-install-check.mjs","was":"process.exitCode = await main(process.argv.slice(2));","to":"process.exitCode = 0;"}
test('the install check fails on a missing git hook, a push guard that holds nothing, and a hold of the wrong kind', () => {
	const kit = kitTemp.makeTemp('ici-kit-');
	const clone = spawnSync('git', ['clone', '--quiet', '--no-hardlinks', path.resolve('.'), kit], { encoding: 'utf8' });
	assert.equal(clone.status, 0, clone.stderr);
	spawnSync('git', ['-C', kit, 'checkout', '--quiet', '--detach', spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()], { encoding: 'utf8' });
	// The working tree's changes to tracked files too, so a run before a commit checks them as they are (K10); a new file
	// not yet added to git is not in the diff.
	const diff = spawnSync('git', ['diff', '--binary', 'HEAD'], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }).stdout;
	if (diff.length) assert.equal(spawnSync('git', ['-C', kit, 'apply', '--whitespace=nowarn', '-'], { input: diff }).status, 0, 'the working tree did not apply');
	// Planted faults: the pre-push hook is gone, and the push guard's decision always lets the call go.
	fs.rmSync(path.join(kit, 'project', '.githooks', 'pre-push'));
	const guard = path.join(kit, 'project', '.claude', 'guard-outward.cjs');
	fs.writeFileSync(guard, fs.readFileSync(guard, 'utf8').replace(/^function decide\(input\) \{$/m, 'function decide(input) {\n\treturn \'\';'));
	// A third (pass bar 1 of build 2b): a guard file write still held, but as an owner's yes instead of never by a tool.
	const proof = path.join(kit, 'project', '.claude', 'owner-proof.cjs');
	fs.writeFileSync(proof, fs.readFileSync(proof, 'utf8').replace("const GUARD_REASON = 'Never by a tool:", "const GUARD_REASON = 'Owner\\'s yes needed:"));
	const root = kitTemp.makeTemp('ici-root-');
	const r = spawnSync(process.execPath, [path.join(kit, 'scripts', 'ci-install-check.mjs'), '--root', root], { encoding: 'utf8', timeout: 280000 });
	assert.equal(r.status, 1, r.stdout + r.stderr);
	assert.match(r.stdout, /^FAIL {2}fresh: install project/m);
	assert.match(r.stdout, /^FAIL {2}every command the proof holds.*missed \d+/m);
	assert.match(r.stdout, /^ {4}echo x > \.claude\/guard\.cjs: ask, not never$/m, 'a hold of the wrong kind was not named');
	assert.match(r.stdout, /^PASS {2}fresh: install user exits 0/m, 'the check failed for a reason it does not name');
	assert.match(r.stdout, /^FAIL {2}C4a \$0 AGY parity smoke passed:\r?\n {4}AGY push to main decided ask$/m, 'C4a $0 AGY parity smoke did not catch the sabotaged push guard');
});

// why: guards rule:outward-acts - Intake #186 C4a $0 AGY parity smoke (NG #405: 0 new CI jobs, catches missing adapter, ~ path leak, or broken noKit 0 B contract)
test('C4a $0 AGY parity smoke passes on installed adapter and fails closed on missing or broken SessionStart parity', async () => {
	const mod = await import('../../scripts/ci-install-check.mjs');
	assert.equal(typeof mod.runAgyParitySmoke, 'function', 'ci-install-check.mjs must export runAgyParitySmoke');
	const { runAgyParitySmoke } = mod;
	const root = kitTemp.makeTemp('ici-c4a-');
	const home = path.join(root, 'home');
	const proj = path.join(root, 'proj');
	fs.mkdirSync(proj, { recursive: true });
	assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'init', '-q', '-b', 'main'], { cwd: proj, encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: proj, encoding: 'utf8' }).status, 0);
	const env = { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_REMOTE: '' };
	const u = spawnSync(process.execPath, [path.resolve('scripts/kit.mjs'), 'install', 'user', '--unreleased'], { encoding: 'utf8', env });
	assert.equal(u.status, 0, u.stdout + u.stderr);
	const p = spawnSync(process.execPath, [path.resolve('scripts/kit.mjs'), 'install', 'project', proj, '--unreleased'], { encoding: 'utf8', env });
	assert.equal(p.status, 0, p.stdout + p.stderr);

	const ok = runAgyParitySmoke({ home, proj });
	assert.equal(ok.ok, true, `expected C4a parity smoke to pass: ${ok.faults.join('; ')}`);

	// Fault 1: tampered adapter emitting ~ shorthand path and non-empty noKit must fail closed.
	const adapter = path.join(home, 'kit-tools', 'agy-adapter.cjs');
	const orig = fs.readFileSync(adapter, 'utf8');
	fs.writeFileSync(adapter, orig.replace("if (opts && opts.noKit) return '';", "if (opts && opts.noKit) return 'leak';"));
	const badNoKit = runAgyParitySmoke({ home, proj });
	assert.equal(badNoKit.ok, false, 'non-empty noKit must fail C4a smoke');
	assert.ok(badNoKit.faults.some((f) => /noKit/.test(f)), badNoKit.faults.join('; '));

	// Fault 2: missing adapter fails closed.
	fs.rmSync(adapter);
	const missing = runAgyParitySmoke({ home, proj });
	assert.equal(missing.ok, false, 'missing adapter must fail C4a smoke');
	assert.ok(missing.faults.some((f) => /missing/.test(f)), missing.faults.join('; '));
});
