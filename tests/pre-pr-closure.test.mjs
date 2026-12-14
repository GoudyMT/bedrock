// U6 RED tests for scripts/pre-pr-closure.mjs (Speed & Flow v2.2.0).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	checkInstallClosure,
	checkProducerConsumer,
	checkCloseoutHead,
	verifyClaimReceipts,
	runClosureCheck,
} from '../scripts/pre-pr-closure.mjs';

kitTemp.sessionRoot();

const write = (root, rel, text) => {
	const full = path.join(root, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, text, 'utf8');
};

// why: catches broken install manifest references or parent-directory traversal escapes shipping unverified
test('checkInstallClosure passes when all install refs resolve and fails closed on missing files or ../ escapes', () => {
	const okRepo = kitTemp.makeTemp('ppc-install-ok-');
	write(okRepo, 'project/.claude/hook.cjs', '// hook\n');
	write(okRepo, 'scripts/install.mjs', "const FILES = ['project/.claude/hook.cjs'];\nexport default FILES;\n");
	const pass = checkInstallClosure({ repoDir: okRepo });
	assert.equal(pass.ok, true, JSON.stringify(pass));
	assert.equal(pass.findings.length, 0);

	const missingRepo = kitTemp.makeTemp('ppc-install-miss-');
	write(missingRepo, 'scripts/install.mjs', "const FILES = ['project/.claude/missing-file.cjs'];\nexport default FILES;\n");
	const miss = checkInstallClosure({ repoDir: missingRepo });
	assert.equal(miss.ok, false, 'missing install target must fail closed');
	assert.ok(miss.findings.length >= 1);

	const escapeRepo = kitTemp.makeTemp('ppc-install-esc-');
	write(escapeRepo, 'scripts/install.mjs', "const FILES = ['../outside-secret.txt'];\nexport default FILES;\n");
	const esc = checkInstallClosure({ repoDir: escapeRepo });
	assert.equal(esc.ok, false, '../ escape in install target must fail closed');
	assert.ok(esc.findings.length >= 1);
});

// why: catches orphan artifact producers, orphan consumers, and missing fence entries before PR open
test('checkProducerConsumer detects orphan producers, orphan consumers, and missing fence entries', () => {
	const wiredRepo = kitTemp.makeTemp('ppc-wire-ok-');
	write(wiredRepo, 'scripts/producer.mjs', "export const OUT = 'kit-ci-state.json';\n");
	write(wiredRepo, 'scripts/consumer.mjs', "export const IN = 'kit-ci-state.json';\n");
	write(wiredRepo, 'docs/fences.json', JSON.stringify({ artifacts: ['kit-ci-state.json'] }));
	const ok = checkProducerConsumer({
		repoDir: wiredRepo,
		artifacts: [{ name: 'kit-ci-state.json', producers: ['scripts/producer.mjs'], consumers: ['scripts/consumer.mjs'], fence: 'docs/fences.json' }],
	});
	assert.equal(ok.ok, true, JSON.stringify(ok));
	assert.equal(ok.findings.length, 0);

	const orphanProducer = checkProducerConsumer({
		repoDir: wiredRepo,
		artifacts: [{ name: 'orphan-out.json', producers: ['scripts/producer.mjs'], consumers: [], fence: 'docs/fences.json' }],
	});
	assert.equal(orphanProducer.ok, false, 'artifact with producer but no consumer must fail');
	assert.ok(orphanProducer.findings.length >= 1);

	const orphanConsumer = checkProducerConsumer({
		repoDir: wiredRepo,
		artifacts: [{ name: 'orphan-in.json', producers: [], consumers: ['scripts/consumer.mjs'], fence: 'docs/fences.json' }],
	});
	assert.equal(orphanConsumer.ok, false, 'artifact with consumer but no producer must fail');
	assert.ok(orphanConsumer.findings.length >= 1);

	const missingFenceRepo = kitTemp.makeTemp('ppc-wire-fence-');
	write(missingFenceRepo, 'scripts/producer.mjs', "export const OUT = 'unlisted-state.json';\n");
	write(missingFenceRepo, 'scripts/consumer.mjs', "export const IN = 'unlisted-state.json';\n");
	write(missingFenceRepo, 'docs/fences.json', JSON.stringify({ artifacts: [] }));
	const missingFence = checkProducerConsumer({
		repoDir: missingFenceRepo,
		artifacts: [{ name: 'unlisted-state.json', producers: ['scripts/producer.mjs'], consumers: ['scripts/consumer.mjs'], fence: 'docs/fences.json' }],
	});
	assert.equal(missingFence.ok, false, 'artifact missing from fence file must fail');
	assert.ok(missingFence.findings.length >= 1);
});

// why: catches stale or missing closeout head SHA allowing a PR to close out against the wrong commit
test('checkCloseoutHead requires exact closeout.head match against headSha and fails closed when missing', () => {
	const headSha = 'a'.repeat(40);
	const otherSha = 'b'.repeat(40);

	const match = checkCloseoutHead({ closeout: { head: headSha }, headSha });
	assert.equal(match.ok, true, JSON.stringify(match));

	for (const bad of [
		{ closeout: { head: otherSha }, headSha },
		{ closeout: {}, headSha },
		{ closeout: null, headSha },
		{ closeout: { head: headSha }, headSha: '' },
	]) {
		const res = checkCloseoutHead(bad);
		assert.equal(res.ok, false, `expected failure for ${JSON.stringify(bad)}`);
		assert.ok(res.findings.length >= 1);
	}
});

// why: catches unreceipted claims or non-integer exit codes bypassing red-first command verification
test('verifyClaimReceipts requires at least one red command with finite integer exitCode per claim', () => {
	const valid = verifyClaimReceipts([
		{ claim: 'C1', commands: [{ command: 'node --test tests/a.test.mjs', exitCode: 1 }] },
		{ claim: 'C2', commands: [{ command: 'node --test tests/b.test.mjs', exitCode: 2 }, { command: 'node --test tests/b.test.mjs', exitCode: 0 }] },
	]);
	assert.equal(valid.ok, true, JSON.stringify(valid));
	assert.equal(valid.findings.length, 0);

	for (const bad of [
		[],
		[{ claim: 'C1', commands: [] }],
		[{ claim: 'C1', commands: [{ command: 'node --test tests/a.test.mjs', exitCode: 0 }] }],
		[{ claim: 'C1', commands: [{ command: 'node --test tests/a.test.mjs', exitCode: Number.NaN }] }],
		[{ claim: 'C1', commands: [{ command: 'node --test tests/a.test.mjs', exitCode: Number.POSITIVE_INFINITY }] }],
		[{ claim: 'C1', commands: [{ command: 'node --test tests/a.test.mjs', exitCode: 1.5 }] }],
		[{ claim: 'C1', commands: [{ command: 'node --test tests/a.test.mjs', exitCode: '1' }] }],
	]) {
		const res = verifyClaimReceipts(bad);
		assert.equal(res.ok, false, `expected failure for ${JSON.stringify(bad)}`);
		assert.ok(res.findings.length >= 1);
	}
});

// why: catches runClosureCheck dropping subcheck findings instead of aggregating them into one ok/findings verdict
test('runClosureCheck aggregates all closure checks and returns ok and findings', () => {
	const repoDir = kitTemp.makeTemp('ppc-agg-');
	const headSha = 'c'.repeat(40);
	write(repoDir, 'project/.claude/hook.cjs', '// hook\n');
	write(repoDir, 'scripts/install.mjs', "const FILES = ['project/.claude/hook.cjs'];\nexport default FILES;\n");
	write(repoDir, 'scripts/producer.mjs', "export const OUT = 'kit-ci-state.json';\n");
	write(repoDir, 'scripts/consumer.mjs', "export const IN = 'kit-ci-state.json';\n");
	write(repoDir, 'docs/fences.json', JSON.stringify({ artifacts: ['kit-ci-state.json'] }));

	const good = runClosureCheck({
		repoDir,
		artifacts: [{ name: 'kit-ci-state.json', producers: ['scripts/producer.mjs'], consumers: ['scripts/consumer.mjs'], fence: 'docs/fences.json' }],
		closeout: { head: headSha },
		headSha,
		receipts: [{ claim: 'C1', commands: [{ command: 'node --test tests/a.test.mjs', exitCode: 1 }] }],
	});
	assert.equal(good.ok, true, JSON.stringify(good));
	assert.deepEqual(good.findings, []);

	const bad = runClosureCheck({
		repoDir,
		artifacts: [{ name: 'orphan.json', producers: ['scripts/producer.mjs'], consumers: [], fence: 'docs/fences.json' }],
		closeout: { head: 'd'.repeat(40) },
		headSha,
		receipts: [{ claim: 'C1', commands: [] }],
	});
	assert.equal(bad.ok, false);
	assert.ok(Array.isArray(bad.findings) && bad.findings.length >= 3, `expected findings from all failing checks: ${JSON.stringify(bad.findings)}`);
});
