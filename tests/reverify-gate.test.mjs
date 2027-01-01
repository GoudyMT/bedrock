import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';

import {
	MAX_PATCH_REGRESSIONS,
	MAX_ROUNDS,
	computeHmac,
	evaluateReverify,
	getRealDiffFiles,
	initKey,
	loadLedger,
	sealManifest,
} from '../user/kit-tools/reverify-gate.mjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const { hashOf, FRESH_MS } = require('../user/kit-tools/owner-grant.cjs');

const GATE_SCRIPT = path.resolve('user/kit-tools/reverify-gate.mjs');

function makeTempDir(prefix = 'reverify-gate-test-') {
	return kitTemp.makeTemp(prefix);
}

function git(dir, args) {
	return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

function initFixtureRepo() {
	const root = makeTempDir();
	const repoDir = path.join(root, 'repo');
	const keyDir = path.join(root, 'outside-key');
	fs.mkdirSync(repoDir, { recursive: true });
	fs.mkdirSync(keyDir, { recursive: true });

	git(repoDir, ['init', '-b', 'main']);
	git(repoDir, ['config', 'user.email', 'test@example.com']);
	git(repoDir, ['config', 'user.name', 'Test User']);

	fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const a = 1;\n', 'utf8');
	fs.writeFileSync(path.join(repoDir, 'b.js'), 'export const b = 1;\n', 'utf8');
	git(repoDir, ['add', '.']);
	git(repoDir, ['commit', '-m', 'base commit']);
	const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

	// Second commit modifies a.js only (real git diff baseSha..HEAD = ['a.js'])
	fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const a = 2;\n', 'utf8');
	git(repoDir, ['add', 'a.js']);
	git(repoDir, ['commit', '-m', 'fix a']);
	const headSha = git(repoDir, ['rev-parse', 'HEAD']);

	const keyPath = path.join(keyDir, 'hmac.key');
	const keyHex = initKey(keyPath);
	const commonDir = path.resolve(repoDir, git(repoDir, ['rev-parse', '--git-common-dir']));
	const ledgerPath = path.join(commonDir, 'kit-reverify-ledger.json');

	return { root, repoDir, keyDir, keyPath, keyHex, commonDir, ledgerPath, baseSha, headSha };
}

function makeManifest(baseSha, findings = [{ id: 'F1', file: 'a.js', severity: 'high' }]) {
	return {
		version: 1,
		baseSha,
		findings,
	};
}

function makeGrant(grantPath, { now = Date.now(), expired = false } = {}) {
	const at = new Date(expired ? now - FRESH_MS - 60_000 : now).toISOString();
	const grant = {
		id: crypto.randomBytes(16).toString('hex'),
		session: '11111111-2222-3333-4444-555555555555',
		tool: 'Bash',
		act: 'reverify R3 pattern-break',
		card: 'card-test-r3',
		at,
	};
	grant.hash = hashOf(grant);
	fs.writeFileSync(grantPath, JSON.stringify(grant), 'utf8');
	return grant;
}

// why: catches tampered or unsigned reverify manifests bypassing integrity checks
test('manifest HMAC verification rejects missing or tampered manifestHmac', () => {
	const fx = initFixtureRepo();
	try {
		const raw = makeManifest(fx.baseSha);
		const sealed = sealManifest({ manifest: raw, keyHex: fx.keyHex, repoDir: fx.repoDir, ledgerPath: fx.ledgerPath });
		assert.match(sealed.manifestHmac, /^[0-9a-f]{64}$/);

		const tampered = { ...sealed, findings: [{ id: 'F1', file: 'b.js', severity: 'low' }] };
		const res = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: tampered,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(res.ok, false);
		assert.equal(res.code, 'MANIFEST_HMAC_INVALID');
		assert.equal(res.exitCode, 3);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches resealing a reverify ledger against a shifted baseSha
test('write-once baseSha forbids resealing ledger with a different baseSha', () => {
	const fx = initFixtureRepo();
	try {
		const m1 = makeManifest(fx.baseSha);
		sealManifest({ manifest: m1, keyHex: fx.keyHex, repoDir: fx.repoDir, ledgerPath: fx.ledgerPath });

		const m2 = makeManifest(fx.headSha);
		assert.throws(
			() => sealManifest({ manifest: m2, keyHex: fx.keyHex, repoDir: fx.repoDir, ledgerPath: fx.ledgerPath }),
			(err) => err.code === 'RESEAL_FORBIDDEN'
		);

		const m2Signed = { ...m2, manifestHmac: computeHmac(m2, fx.keyHex) };
		const res = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: m2Signed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(res.ok, false);
		assert.equal(res.code, 'RESEAL_FORBIDDEN');
		assert.equal(res.exitCode, 3);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches out-of-scope R2 bug hunts failing a clean patch-only reverify round
test('out-of-scope R2 hunts quarantine to deferred[] and clean R1 fixes return PASS', () => {
	const fx = initFixtureRepo();
	try {
		const sealed = sealManifest({
			manifest: makeManifest(fx.baseSha),
			keyHex: fx.keyHex,
			repoDir: fx.repoDir,
			ledgerPath: fx.ledgerPath,
		});
		const res = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [
				{ id: 'F1', status: 'PASS', file: 'a.js' },
				{ id: 'HUNT-99', status: 'FAIL', file: 'b.js', severity: 'low', summary: 'new nit outside R1' },
			],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(res.ok, true);
		assert.equal(res.verdict, 'PASS');
		assert.equal(res.exitCode, 0);
		assert.equal(res.deferred.length, 1);
		assert.equal(res.deferred[0].id, 'HUNT-99');
		assert.equal(res.deferred[0].round, 2);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches silently dropped prior findings without recorded reason and round
test('absorbed #248 C3 dropped[] preserves explicit reason+round and blocks silent drops', () => {
	const fx = initFixtureRepo();
	try {
		const sealed = sealManifest({
			manifest: makeManifest(fx.baseSha, [
				{ id: 'F1', file: 'a.js', severity: 'high' },
				{ id: 'F2', file: 'a.js', severity: 'low' },
			]),
			keyHex: fx.keyHex,
			repoDir: fx.repoDir,
			ledgerPath: fx.ledgerPath,
		});

		// Silent drop of F2 (not in findings and not in dropped[]) must fail closed
		const silent = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(silent.ok, false);
		assert.equal(silent.code, 'SILENT_DROP_FORBIDDEN');
		assert.equal(silent.exitCode, 3);

		// Missing reason in dropped[] must fail closed
		const noReason = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			dropped: [{ id: 'F2', reason: '   ' }],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(noReason.ok, false);
		assert.equal(noReason.code, 'DROPPED_REASON_REQUIRED');
		assert.equal(noReason.exitCode, 3);

		// Explicit reason + round records in dropped[] and persists in ledger
		const okRes = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			dropped: [{ id: 'F2', reason: 'accepted duplicate of F1' }],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(okRes.ok, true);
		assert.equal(okRes.verdict, 'PASS');
		assert.equal(okRes.dropped.length, 1);
		assert.equal(okRes.dropped[0].id, 'F2');
		assert.equal(okRes.dropped[0].round, 2);
		assert.equal(okRes.dropped[0].reason, 'accepted duplicate of F1');

		const ledger = loadLedger(fx.ledgerPath, fx.keyHex);
		assert.equal(ledger.dropped.length, 1);
		assert.equal(ledger.dropped[0].id, 'F2');
		assert.equal(ledger.dropped[0].round, 2);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches caller-supplied patchFiles outside the real git diff range
test('real git diff subset check rejects caller patchFiles outside baseSha..HEAD', () => {
	const fx = initFixtureRepo();
	try {
		const diffFiles = getRealDiffFiles(fx.repoDir, fx.baseSha);
		assert.deepEqual(diffFiles, ['a.js']);

		const sealed = sealManifest({
			manifest: makeManifest(fx.baseSha),
			keyHex: fx.keyHex,
			repoDir: fx.repoDir,
			ledgerPath: fx.ledgerPath,
		});
		const bad = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			patchFiles: ['a.js', 'b.js'],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(bad.ok, false);
		assert.equal(bad.code, 'PATCH_FILES_NOT_IN_DIFF');
		assert.equal(bad.exitCode, 3);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches unverified or excessive PATCH_REGRESSION entries bypassing patch-only scope
test('PATCH_REGRESSION hatch enforces strict evidence and <=2 per-round cap', () => {
	assert.equal(MAX_PATCH_REGRESSIONS, 2);
	const fx = initFixtureRepo();
	try {
		const sealed = sealManifest({
			manifest: makeManifest(fx.baseSha),
			keyHex: fx.keyHex,
			repoDir: fx.repoDir,
			ledgerPath: fx.ledgerPath,
		});

		// Missing reproCmd fails closed
		const missingEvidence = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [
				{ id: 'F1', status: 'PASS', file: 'a.js' },
				{ id: 'R1', kind: 'PATCH_REGRESSION', severity: 'critical', status: 'FAIL', file: 'a.js', line: 1 },
			],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(missingEvidence.ok, false);
		assert.equal(missingEvidence.code, 'INVALID_REGRESSION_EVIDENCE');
		assert.equal(missingEvidence.exitCode, 3);

		// 3 regressions exceed MAX_PATCH_REGRESSIONS cap (checked before committing round 2 to ledger)
		const threeReg = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [
				{ id: 'F1', status: 'PASS', file: 'a.js' },
				{ id: 'R1', kind: 'PATCH_REGRESSION', severity: 'critical', status: 'FAIL', file: 'a.js', line: 1, reproCmd: 'cmd1' },
				{ id: 'R2', kind: 'PATCH_REGRESSION', severity: 'critical', status: 'FAIL', file: 'a.js', line: 1, reproCmd: 'cmd2' },
				{ id: 'R3', kind: 'PATCH_REGRESSION', severity: 'critical', status: 'FAIL', file: 'a.js', line: 1, reproCmd: 'cmd3' },
			],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(threeReg.ok, false);
		assert.equal(threeReg.code, 'REGRESSION_CAP_EXCEEDED');
		assert.equal(threeReg.exitCode, 3);

		// Valid <=2 regressions block the round as FAIL (not PASS)
		const twoReg = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [
				{ id: 'F1', status: 'PASS', file: 'a.js' },
				{ id: 'R1', kind: 'PATCH_REGRESSION', severity: 'critical', status: 'FAIL', file: 'a.js', line: 1, reproCmd: 'node -e "process.exit(1)"' },
				{ id: 'R2', kind: 'PATCH_REGRESSION', tier: 'tier0', status: 'FAIL', file: 'a.js', line: 1, reproCmd: 'node -e "process.exit(1)"' },
			],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(twoReg.ok, false);
		assert.equal(twoReg.verdict, 'FAIL');
		assert.equal(twoReg.regressions.length, 2);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches unauthorized R3+ reverify rounds without owner grant and stop conditions
test('MAX_ROUNDS=2 blocks R3+ without owner-grant.cjs grant, pattern-break, and hard-stop', () => {
	assert.equal(MAX_ROUNDS, 2);
	const fx = initFixtureRepo();
	try {
		const sealed = sealManifest({
			manifest: makeManifest(fx.baseSha),
			keyHex: fx.keyHex,
			repoDir: fx.repoDir,
			ledgerPath: fx.ledgerPath,
		});

		const blocked = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 3,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(blocked.ok, false);
		assert.equal(blocked.code, 'ROUND_LIMIT_EXCEEDED');
		assert.equal(blocked.exitCode, 3);

		const grantPath = path.join(fx.keyDir, 'r3-grant.json');
		makeGrant(grantPath);
		const allowed = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 3,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
			ownerGrantPath: grantPath,
			patternBreak: 'fix root helper instead of symptom',
			hardStop: 'stop after R3 no matter what',
		});
		assert.equal(allowed.ok, true);
		assert.equal(allowed.verdict, 'PASS');

		// CLI refuses forbidden bypass flags
		const cli = spawnSync(process.execPath, [GATE_SCRIPT, 'verify', '--max-rounds', '5'], { encoding: 'utf8' });
		assert.equal(cli.status, 3);
		assert.match(cli.stderr + cli.stdout, /BYPASS_FLAG_FORBIDDEN/);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches symlinked ledger or HMAC key files redirecting gate state
test('symlink refusal rejects symlinked ledger and key files', () => {
	const fx = initFixtureRepo();
	try {
		const realKey = path.join(fx.keyDir, 'real.key');
		initKey(realKey);
		const linkKey = path.join(fx.keyDir, 'link.key');
		let linked = false;
		try {
			fs.symlinkSync(realKey, linkKey, 'file');
			linked = true;
		} catch {
			// On Windows without symlink privilege, test symlink refusal via CLI/error check using folder/file if allowed
		}
		const sealed = sealManifest({
			manifest: makeManifest(fx.baseSha),
			keyHex: fx.keyHex,
			repoDir: fx.repoDir,
			ledgerPath: fx.ledgerPath,
		});
		if (linked) {
			const res = evaluateReverify({
				repoDir: fx.repoDir,
				manifest: sealed,
				findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
				round: 2,
				keyPath: linkKey,
				ledgerPath: fx.ledgerPath,
			});
			assert.equal(res.ok, false);
			assert.equal(res.code, 'SYMLINK_REJECTED');
			assert.equal(res.exitCode, 3);
		}
		// Ensure round rollback protection also works regardless of symlink privileges
		const r2 = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(r2.ok, true);
		const r1Rollback = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 1,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(r1Rollback.ok, false);
		assert.equal(r1Rollback.code, 'ROUND_ROLLBACK');
		assert.equal(r1Rollback.exitCode, 3);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches replaying round 2 to overwrite a finalized reverify verdict
test('re-running round 2 fails closed (strictly monotonic round progression)', () => {
	const fx = initFixtureRepo();
	try {
		const sealed = sealManifest({
			manifest: makeManifest(fx.baseSha),
			keyHex: fx.keyHex,
			repoDir: fx.repoDir,
			ledgerPath: fx.ledgerPath,
		});
		const first = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(first.ok, true);

		const replay = evaluateReverify({
			repoDir: fx.repoDir,
			manifest: sealed,
			findings: [{ id: 'F1', status: 'PASS', file: 'a.js' }],
			round: 2,
			keyHex: fx.keyHex,
			ledgerPath: fx.ledgerPath,
		});
		assert.equal(replay.ok, false);
		assert.equal(replay.code, 'ROUND_ROLLBACK');
		assert.equal(replay.exitCode, 3);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches re-sealing an already sealed ledger with a reduced findings list
test('re-sealing an existing sealed ledger fails closed even with the same baseSha', () => {
	const fx = initFixtureRepo();
	try {
		sealManifest({
			manifest: makeManifest(fx.baseSha, [
				{ id: 'F1', file: 'a.js', severity: 'high' },
				{ id: 'F2', file: 'a.js', severity: 'low' },
			]),
			keyHex: fx.keyHex,
			repoDir: fx.repoDir,
			ledgerPath: fx.ledgerPath,
		});
		assert.throws(
			() => sealManifest({
				manifest: makeManifest(fx.baseSha, [{ id: 'F1', file: 'a.js', severity: 'high' }]),
				keyHex: fx.keyHex,
				repoDir: fx.repoDir,
				ledgerPath: fx.ledgerPath,
			}),
			(err) => err.code === 'RESEAL_FORBIDDEN'
		);
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

// why: catches CLI flag overrides redirecting the ledger or HMAC key path
test('CLI rejects --ledger and --hmac-key bypass flags', () => {
	for (const args of [
		['verify', '--ledger', '/tmp/other.json'],
		['verify', '--ledger=/tmp/other.json'],
		['verify', '--hmac-key', '/tmp/other.key'],
		['verify', '--hmac-key=/tmp/other.key'],
		['seal', '--ledger', '/tmp/other.json'],
		['seal', '--hmac-key', '/tmp/other.key'],
	]) {
		const cli = spawnSync(process.execPath, [GATE_SCRIPT, ...args], { encoding: 'utf8' });
		assert.equal(cli.status, 3, `expected exit 3 for ${args.join(' ')}`);
		assert.match(cli.stderr + cli.stdout, /BYPASS_FLAG_FORBIDDEN/);
	}
});
