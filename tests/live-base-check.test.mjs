// Intake #190 Stage 2: tests for live-base-check.mjs and plan-preflight-core.mjs live-base helpers.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	LIVE_BASE_MIN_VERSION,
	compareSemver,
	extractLiveBaseVersion,
	floorOf,
	isVersionAtLeast,
	parseSemver,
	shouldCheckLiveBase,
} from '../user/kit-tools/plan-preflight-core.mjs';
import {
	GATE_ANCHORS_REL,
	NG125_PARITY_BEHAVE,
	NG125_PARITY_WORDING,
	ROLLBACK_ENV,
	checkLiveBase,
	inspectRollbackEnv,
	seatHashOf,
	validateGateAnchorsDoc,
} from '../user/kit-tools/live-base-check.mjs';

kitTemp.sessionRoot();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'user', 'kit-tools', 'live-base-check.mjs');

function makeRepo(files) {
	const dir = kitTemp.makeTemp('live-base-');
	const g = (...a) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	g('init', '-q', '-b', 'main');
	for (const [rel, body] of Object.entries(files)) {
		const abs = path.join(dir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, body);
	}
	g('add', '-A');
	g('commit', '-q', '-m', 'init');
	return { dir, sha: g('rev-parse', 'HEAD') };
}

function validAnchorsDoc(over = {}) {
	const anchor = {
		provider: 'google',
		model: 'gemini-4-neon',
		reasoningOption: 'high',
		seatHash: seatHashOf({ provider: 'google', modelFamily: 'google', model: 'gemini-4-neon', reasoningOption: 'high' }),
		k: 3,
		releaseMedian: 29,
		behaviourReleaseMedian: 17,
		controlRate: 0.1765,
		plantedCatch: 1,
		evidence: ['r1', 'r2', 'r3'],
	};
	const licence = {
		provider: 'anthropic',
		model: 'claude-haiku-5-5',
		reasoningOption: 'medium',
		seatHash: seatHashOf({ provider: 'anthropic', modelFamily: 'anthropic', model: 'claude-haiku-5-5', reasoningOption: 'medium' }),
		rank: 1,
		k: 3,
		parityWording: NG125_PARITY_WORDING,
		parityBehave: NG125_PARITY_BEHAVE,
		lowerTwiceCount: 0,
		controlRate: 0.1765,
		plantedCatch: 1,
	};
	return {
		schema: 'kit-gate-anchors/v1',
		floors: { wording: 29, behaviour: 17 },
		minK: 3,
		maxControlRate: 0.25,
		anchors: [anchor],
		seatLicences: [licence],
		...over,
	};
}

// why: pin: catches non-ASCII bytes or external dependencies creeping into live-base-check.mjs
test('live-base-check.mjs is pure ASCII and imports only node built-ins or sibling kit modules', () => {
	const src = fs.readFileSync(CLI, 'utf8');
	assert.ok([...src].every((c) => c.charCodeAt(0) < 128), 'live-base-check.mjs must be pure ASCII');
	const specs = [...src.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
	assert.deepEqual(specs.filter((s) => !s.startsWith('node:') && !s.startsWith('./')), []);
});

// why: catches floorOf or SemVer helper drift from recall.mjs (29->28, 17->16) and #190 Suite E version parsing
test('floorOf and SemVer helpers match recall.mjs and reject malformed strings', () => {
	assert.equal(LIVE_BASE_MIN_VERSION, '2.5.1');
	assert.equal(floorOf(29), 28);
	assert.equal(floorOf(17), 16);
	assert.equal(floorOf(13), null);
	assert.equal(floorOf(29.5), null);
	assert.equal(parseSemver('v2.6.0'), null);
	assert.equal(parseSemver('2.5'), null);
	assert.equal(compareSemver('2.5.1-beta.1', '2.5.1'), -1);
	assert.equal(compareSemver('2.5.1', '2.5.1'), 0);
	assert.equal(isVersionAtLeast('2.5.2', '2.5.1'), true);
	assert.equal(isVersionAtLeast('2.5.0', '2.5.1'), false);
	assert.equal(isVersionAtLeast('corrupt', '2.5.1'), false);
});

// why: catches extractLiveBaseVersion reading code blocks, HTML comments, or partial identifier matches
test('extractLiveBaseVersion normalizes slashes, ignores comments/fences, and enforces token boundaries', () => {
	const md = [
		'<!-- liveBaseVersion: 9.9.9 -->',
		'```md',
		'liveBaseVersion: 8.8.8',
		'```',
		'notliveBaseVersion: 7.7.7',
		'- **liveBaseVersion:** `2.5.2`',
	].join('\n');
	assert.equal(extractLiveBaseVersion(md), '2.5.2');
	assert.equal(extractLiveBaseVersion('- **Live Base:** `v2.4.1` @ HEAD'), '2.4.1');
	assert.equal(extractLiveBaseVersion('no declared base here'), null);
});

// why: catches #190 Suite E adopter repos being gated or Bedrock >= 2.5.1 / corrupt VERSION failing open
test('shouldCheckLiveBase and checkLiveBase pass Suite E adopter safety and Bedrock gating', () => {
	assert.equal(shouldCheckLiveBase({ explicitFlag: false, hasKitMjs: false, hasGateAnchors: false, versionText: '1.0.0' }), false);
	assert.equal(shouldCheckLiveBase({ explicitFlag: false, hasKitMjs: false, hasGateAnchors: false, versionText: '1.0.0-beta.1' }), false);
	assert.equal(shouldCheckLiveBase({ explicitFlag: false, hasKitMjs: false, hasGateAnchors: false, versionText: 'v2.6.0' }), false);
	assert.equal(shouldCheckLiveBase({ explicitFlag: false, hasKitMjs: true, hasGateAnchors: true, versionText: '2.4.1' }), false);
	assert.equal(shouldCheckLiveBase({ explicitFlag: false, hasKitMjs: true, hasGateAnchors: true, versionText: '2.5.0' }), false);
	assert.equal(shouldCheckLiveBase({ explicitFlag: false, hasKitMjs: true, hasGateAnchors: true, versionText: '2.5.1' }), true);
	assert.equal(shouldCheckLiveBase({ explicitFlag: false, hasKitMjs: true, hasGateAnchors: true, versionText: 'corrupt' }), true);
	assert.equal(shouldCheckLiveBase({ explicitFlag: true, hasKitMjs: false, hasGateAnchors: false, versionText: '1.0.0' }), true);

	for (const ver of ['1.0.0', '1.0.0-beta.1', 'v2.6.0']) {
		const adopter = makeRepo({ VERSION: `${ver}\n` });
		const res = checkLiveBase({ root: adopter.dir, baseRef: adopter.sha, explicit: false, env: {} });
		assert.equal(res.ok, true, ver);
		assert.equal(res.skipped, true, ver);
	}
	const oldBedrock = makeRepo({ VERSION: '2.5.0\n', 'scripts/kit.mjs': '// kit\n', [GATE_ANCHORS_REL]: JSON.stringify(validAnchorsDoc()) });
	assert.equal(checkLiveBase({ root: oldBedrock.dir, baseRef: oldBedrock.sha, env: {} }).skipped, true);

	const corruptBedrock = makeRepo({ VERSION: 'corrupt\n', 'scripts/kit.mjs': '// kit\n', [GATE_ANCHORS_REL]: JSON.stringify(validAnchorsDoc()) });
	const bad = checkLiveBase({ root: corruptBedrock.dir, baseRef: corruptBedrock.sha, env: {} });
	assert.equal(bad.ok, false);
	assert.equal(bad.skipped, false);
	assert.match(bad.faults.join('\n'), /not valid semver/);
});

// why: catches drift between live-base-check validation and this repo's real docs/evals/gate-anchors.json
test('checkLiveBase validates the live Bedrock repo HEAD cleanly', () => {
	const res = checkLiveBase({ root: ROOT, baseRef: 'HEAD', env: {} });
	assert.equal(res.ok, true, res.faults.join('\n'));
	assert.equal(res.skipped, false);
	assert.deepEqual(res.floors, { wording: 28, behaviour: 16 });
	assert.match(res.anchorSha256 || '', /^[0-9a-f]{64}$/);
});

// why: catches string-typed numbers, bad seatHash, NG125 parity drop, or lowerTwiceCount !== 0 passing anchor validation
test('validateGateAnchorsDoc enforces strict finite numbers, 64-hex seatHash, and NG125 parity', () => {
	const ok = validateGateAnchorsDoc(validAnchorsDoc());
	assert.equal(ok.ok, true, ok.errors.join('\n'));

	const badCases = [
		['string maxControlRate', validAnchorsDoc({ maxControlRate: '0.25' })],
		['NaN minK', validAnchorsDoc({ minK: NaN })],
		['bad anchor seatHash', validAnchorsDoc({ anchors: [{ ...validAnchorsDoc().anchors[0], seatHash: '0'.repeat(64) }] })],
		['low releaseMedian', validAnchorsDoc({ anchors: [{ ...validAnchorsDoc().anchors[0], releaseMedian: 27 }] })],
		['string releaseMedian', validAnchorsDoc({ anchors: [{ ...validAnchorsDoc().anchors[0], releaseMedian: '29' }] })],
		['low parityWording', validAnchorsDoc({ seatLicences: [{ ...validAnchorsDoc().seatLicences[0], parityWording: 0.9927 }] })],
		['low parityBehave', validAnchorsDoc({ seatLicences: [{ ...validAnchorsDoc().seatLicences[0], parityBehave: 0.9876 }] })],
		['nonzero lowerTwiceCount', validAnchorsDoc({ seatLicences: [{ ...validAnchorsDoc().seatLicences[0], lowerTwiceCount: 1 }] })],
		['missed plantedCatch', validAnchorsDoc({ seatLicences: [{ ...validAnchorsDoc().seatLicences[0], plantedCatch: 0 }] })],
	];
	for (const [label, doc] of badCases) {
		const verdict = validateGateAnchorsDoc(doc);
		assert.equal(verdict.ok, false, `${label} should fail`);
		assert.ok(verdict.errors.length > 0, `${label} should report errors`);
	}
});

// why: catches live-base version mismatch or corrupt rollback latch passing silently without remediation hints
test('checkLiveBase catches liveBaseVersion mismatch and rollback latch faults with hints', () => {
	const repo = makeRepo({ VERSION: '2.5.1\n', 'scripts/kit.mjs': '// kit\n', [GATE_ANCHORS_REL]: JSON.stringify(validAnchorsDoc()) });
	const mismatch = checkLiveBase({ root: repo.dir, baseRef: repo.sha, planText: '**liveBaseVersion:** 2.5.0\n', env: {} });
	assert.equal(mismatch.ok, false);
	assert.match(mismatch.faults.join('\n'), /does not match/);
	assert.ok(mismatch.hints.length > 0);

	const latchDir = kitTemp.makeTemp('live-base-latch-');
	const trippedFile = path.join(latchDir, 'tripped.json');
	fs.writeFileSync(trippedFile, JSON.stringify({ tripped: true }));
	const tripped = inspectRollbackEnv({ env: { [ROLLBACK_ENV]: trippedFile } });
	assert.equal(tripped.ok, true);
	assert.equal(tripped.anthropicOnly, true);

	const corruptFile = path.join(latchDir, 'corrupt.json');
	fs.writeFileSync(corruptFile, '{bad');
	const corrupt = inspectRollbackEnv({ env: { [ROLLBACK_ENV]: corruptFile } });
	assert.equal(corrupt.ok, false);
	assert.equal(corrupt.anthropicOnly, true);

	const usage = spawnSync(process.execPath, [CLI, '--bogus'], { encoding: 'utf8' });
	assert.equal(usage.status, 2);
});
