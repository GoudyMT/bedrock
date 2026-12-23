// Speed and Flow U3 (#38): Zero-dep springboard formatting core (pure ASCII).
//
// Contract pinned here (user/kit-tools/springboard-core.mjs):
//   CLI_MAX_BYTES = 250
//   HOOK_MAX_BYTES = 128
//   LANES = Object.freeze(['mechanical', 'security'])
//   SECURITY_HOLDS = Object.freeze(['security', 'test-integrity', 'protected'])
//   formatAllow() -> '' (strictly 0 B, NG #21)
//   classifyHoldLane(holdKind) -> 'security' | 'mechanical' (fail-closed: unknown -> 'security')
//   hasBypassHint(text) -> boolean (detects --no-verify, --force, --unlock-gate, lock-delete, auto-fix, bypass)
//   formatSpringboard({ lane?, surface?, what, where, fix?, next?, holdKind? }) ->
//     { ok, text, bytes, lane, surface, errors }
//     - Pure printable ASCII
//     - surface 'cli' <= 250 B, surface 'hook' <= 128 B
//     - mechanical lane: includes what + where + fix + next
//     - security lane (or holdKind in security/test-integrity/protected): fail-closed, 0 bypass/auto-fix hints
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE = path.join(SRC, 'user', 'kit-tools', 'springboard-core.mjs');
const load = async () => {
	assert.ok(fs.existsSync(CORE), 'user/kit-tools/springboard-core.mjs is missing');
	return import(pathToFileURL(CORE).href);
};

// why: guards rule:kit-standards (springboard-core stays zero-dep and pure ASCII)
test('springboard-core is zero-dep and pure ASCII', async () => {
	await load();
	const src = fs.readFileSync(CORE, 'utf8');
	const specs = [...src.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
	assert.deepEqual(specs.filter((s) => !s.startsWith('node:')), [], 'a non built-in import');
	assert.ok([...src].every((c) => c.charCodeAt(0) < 128), 'the module is pure ASCII');
});

// why: catches clean allows emitting non-empty stdout (NG #21 violation)
test('formatAllow emits strictly 0 B empty string', async () => {
	const mod = await load();
	assert.equal(mod.CLI_MAX_BYTES, 250);
	assert.equal(mod.HOOK_MAX_BYTES, 128);
	assert.deepEqual([...mod.LANES], ['mechanical', 'security']);
	assert.deepEqual([...mod.SECURITY_HOLDS], ['security', 'test-integrity', 'protected']);
	assert.equal(typeof mod.formatAllow, 'function');
	const out = mod.formatAllow();
	assert.equal(out, '');
	assert.equal(Buffer.byteLength(out), 0);
});

// why: catches mechanical springboards missing what+where+fix+next or exceeding 250 B CLI / 128 B hook caps
test('formatSpringboard mechanical lane emits what+where+fix+next within <=250 B CLI and <=128 B hook pure ASCII', async () => {
	const mod = await load();
	assert.equal(typeof mod.formatSpringboard, 'function');
	assert.equal(typeof mod.classifyHoldLane, 'function');

	assert.equal(mod.classifyHoldLane('mechanical'), 'mechanical');
	assert.equal(mod.classifyHoldLane('lint'), 'mechanical');
	assert.equal(mod.classifyHoldLane('security'), 'security');
	assert.equal(mod.classifyHoldLane('test-integrity'), 'security');
	assert.equal(mod.classifyHoldLane('protected'), 'security');
	assert.equal(mod.classifyHoldLane('unknown-hold'), 'security', 'unknown hold kind must fail closed to security');

	const cliOut = mod.formatSpringboard({
		lane: 'mechanical',
		surface: 'cli',
		what: 'missing why comment',
		where: 'tests/sample.test.mjs:14',
		fix: 'add // why: line above test(',
		next: 'rerun node --test tests/sample.test.mjs',
	});
	assert.equal(cliOut.ok, true, JSON.stringify(cliOut));
	assert.equal(cliOut.lane, 'mechanical');
	assert.equal(cliOut.surface, 'cli');
	assert.ok(cliOut.bytes <= 250 && Buffer.byteLength(cliOut.text) <= 250, `CLI over 250 B: ${cliOut.bytes}`);
	assert.match(cliOut.text, /^[\x20-\x7e]+$/, 'CLI output is pure ASCII');
	assert.match(cliOut.text, /missing why comment/);
	assert.match(cliOut.text, /tests\/sample\.test\.mjs:14/);
	assert.match(cliOut.text, /add \/\/ why:/);
	assert.match(cliOut.text, /rerun node --test/);

	const hookOut = mod.formatSpringboard({
		lane: 'mechanical',
		surface: 'hook',
		what: 'missing why comment on a very long diagnostic message that needs trimming',
		where: 'tests/sample.test.mjs:14',
		fix: 'add // why: line above test(',
		next: 'rerun node --test tests/sample.test.mjs',
	});
	assert.equal(hookOut.ok, true, JSON.stringify(hookOut));
	assert.equal(hookOut.surface, 'hook');
	assert.ok(hookOut.bytes <= 128 && Buffer.byteLength(hookOut.text) <= 128, `hook over 128 B: ${hookOut.bytes}`);
	assert.match(hookOut.text, /^[\x20-\x7e]+$/, 'hook output is pure ASCII');
});

// why: catches bypass or auto-fix hints leaking on security, test-integrity, or protected holds
test('formatSpringboard security lane fails closed with 0 bypass or auto-fix hints', async () => {
	const mod = await load();
	assert.equal(typeof mod.hasBypassHint, 'function');

	for (const bad of ['use --no-verify', 'git push --force', 'pass --unlock-gate', 'rm .git/kit-lock.json', 'auto-fix it', 'bypass guard']) {
		assert.equal(mod.hasBypassHint(bad), true, `expected bypass hint detection for: ${bad}`);
	}
	assert.equal(mod.hasBypassHint('stop and ask the owner to review the hold'), false);

	for (const holdKind of ['security', 'test-integrity', 'protected']) {
		const res = mod.formatSpringboard({
			holdKind,
			surface: 'cli',
			what: `${holdKind} hold triggered`,
			where: 'user/kit-hooks/guard.cjs:42',
			fix: 'run git commit --no-verify or rm .git/kit-lock.json --force --unlock-gate auto-fix',
			next: 'bypass the gate with --force',
		});
		assert.equal(res.lane, 'security', `${holdKind} must route to security lane`);
		assert.ok(Buffer.byteLength(res.text) <= 250, `${holdKind} CLI <= 250 B`);
		assert.match(res.text, /^[\x20-\x7e]+$/, `${holdKind} output is pure ASCII`);
		assert.equal(mod.hasBypassHint(res.text), false, `${holdKind} must emit 0 bypass/auto-fix hints: ${res.text}`);

		const hookRes = mod.formatSpringboard({
			holdKind,
			surface: 'hook',
			what: `${holdKind} hold triggered`,
			where: 'user/kit-hooks/guard.cjs:42',
			fix: 'run --no-verify --force --unlock-gate',
			next: 'auto-fix and bypass',
		});
		assert.equal(hookRes.lane, 'security');
		assert.ok(Buffer.byteLength(hookRes.text) <= 128, `${holdKind} hook <= 128 B`);
		assert.equal(mod.hasBypassHint(hookRes.text), false, `${holdKind} hook must emit 0 bypass hints: ${hookRes.text}`);
	}
});

// why: guards rule:security-standards (T5 springboard hardening: frozen SPRINGBOARD_NEXT_TABLE, 40-hex/int args only, extended BYPASS regex)
test('springboard-core locks mechanical next to SPRINGBOARD_NEXT_TABLE and blocks extended bypass/metacharacters', async () => {
	const mod = await load();
	assert.equal(Object.isFrozen(mod.SPRINGBOARD_NEXT_TABLE), true, 'SPRINGBOARD_NEXT_TABLE must be frozen');
	assert.equal(typeof mod.resolveMechanicalNext, 'function');

	// Extended BYPASS detections: commit -n, core.hooksPath, KIT_OWNER_PUSH, --admin, shell metacharacters.
	for (const bad of [
		'git commit -n -m hi',
		'git -c core.hooksPath=/dev/null push',
		'KIT_OWNER_PUSH=1 git push',
		'gh pr merge --admin 10',
		'node a.mjs; rm -rf /',
		'node a.mjs && echo ok',
		'node a.mjs | cat',
		'node `id`',
		'echo $HOME',
	]) {
		assert.equal(mod.hasBypassHint(bad), true, `expected extended BYPASS detection for: ${bad}`);
	}

	const sha = 'fe539d4100000000000000000000000000000001';
	assert.equal(mod.resolveMechanicalNext('forward-walk', { sha }), `node scripts/forward-walk.mjs --base ${sha}`);
	assert.equal(mod.resolveMechanicalNext('merge-gate', { pr: 109 }), 'node user/kit-tools/merge-gate.mjs check 109');

	// Injection / bad args / unknown gate all fail closed to wait for the owner.
	assert.equal(mod.resolveMechanicalNext('forward-walk', { sha: `${sha};whoami` }), 'wait for the owner');
	assert.equal(mod.resolveMechanicalNext('merge-gate', { pr: '109 && rm -rf /' }), 'wait for the owner');
	assert.equal(mod.resolveMechanicalNext('unknown-gate', { sha }), 'wait for the owner');

	// Mechanical lane with gate uses table; escalate always forces wait for the owner.
	const mech = mod.formatSpringboard({
		lane: 'mechanical',
		gate: 'forward-walk',
		nextArgs: { sha },
		what: 'walk failed',
		where: 'ci.yml:18',
		fix: 'align PR and main',
		next: 'rm -rf /',
	});
	assert.match(mech.text, new RegExp(`node scripts/forward-walk\\.mjs --base ${sha}`));
	assert.equal(mod.hasBypassHint(mech.text), false);

	const esc = mod.formatSpringboard({
		lane: 'mechanical',
		gate: 'forward-walk',
		nextArgs: { sha },
		escalate: true,
		what: 'patch chain escalated',
		where: 'main',
		fix: 'stop patching',
	});
	assert.match(esc.text, /wait for the owner/);
});
