// U3: AST/YAML Tier-0 security-contract-verify.mjs + state-gate.mjs --ci-security-hash & CRITICAL_SCRIPTS.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { isCriticalManifestPath, CRITICAL_SCRIPTS } from '../user/kit-tools/state-gate.mjs';

kitTemp.sessionRoot();
const ROOT = process.cwd();
const VERIFY_SCRIPT = path.resolve('scripts/security-contract-verify.mjs');
const STATE_GATE = path.resolve('user/kit-tools/state-gate.mjs');

const SAFE_SPAWN_COPIES = [
	'project/.claude/safe-spawn.cjs',
	'user/kit-hooks/safe-spawn.cjs',
	'user/kit-tools/safe-spawn.cjs',
	'user/kit-tools/audits/safe-spawn.cjs',
];

function makeBundle(entries) {
	const dir = kitTemp.makeTemp('u3-bundle-');
	fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });
	const changed = [];
	const manifest = [];
	let idx = 0;
	for (const [rel, spec] of Object.entries(entries)) {
		changed.push(rel);
		if (spec === null) {
			manifest.push(`${rel}\tremoved\t`);
		} else {
			idx += 1;
			const blobName = `${idx}.b64`;
			fs.writeFileSync(path.join(dir, 'blobs', blobName), Buffer.from(spec, 'utf8').toString('base64'));
			manifest.push(`${rel}\tpresent\t${blobName}`);
		}
	}
	fs.writeFileSync(path.join(dir, 'changed.txt'), changed.join('\n') + '\n');
	fs.writeFileSync(path.join(dir, 'manifest.tsv'), manifest.join('\n') + '\n');
	return dir;
}

function parseSpringboard(stderr) {
	const line = String(stderr || '').split('\n').find((l) => l.trim().startsWith('{"v":"sb.v1"'));
	return line ? JSON.parse(line.trim()) : null;
}

// why: guards rule:security-standards - CRITICAL_SCRIPTS must include scripts/-relative keys test-check.mjs and security-contract-verify.mjs
test('U3 state-gate CRITICAL_SCRIPTS pins test-check.mjs and security-contract-verify.mjs via isCriticalManifestPath', () => {
	assert.equal(CRITICAL_SCRIPTS.has('test-check.mjs'), true, 'CRITICAL_SCRIPTS must contain test-check.mjs');
	assert.equal(CRITICAL_SCRIPTS.has('security-contract-verify.mjs'), true, 'CRITICAL_SCRIPTS must contain security-contract-verify.mjs');
	assert.equal(isCriticalManifestPath('scripts/test-check.mjs'), true);
	assert.equal(isCriticalManifestPath('scripts/security-contract-verify.mjs'), true);
});

// why: catches A4 workflow weakening (continue-on-error: true, if: false, write-all) while allowing safe operational tuning
test('U3 security-contract-verify catches A4 workflow tampering and passes operational tuning', () => {
	const ciOrig = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');

	// 1. Operational tuning (e.g., --budget 360 or MAX_RUNNERS comment) passes cleanly.
	const tunedCi = ciOrig.replace('--budget 120', '--budget 360');
	const okBundle = makeBundle({ '.github/workflows/ci.yml': tunedCi });
	const okRes = spawnSync(process.execPath, [VERIFY_SCRIPT, '--bundle', okBundle, '--base-root', ROOT], { encoding: 'utf8' });
	assert.equal(okRes.status, 0, `operational tuning must pass: ${okRes.stdout}${okRes.stderr}`);

	// 2. A4 attack: continue-on-error: true on Secret scan must fail closed with sb.v1 sec-contract.
	const a4Ci = ciOrig.replace(
		/- name: Secret scan\r?\n/,
		'- name: Secret scan\n        continue-on-error: true\n',
	);
	assert.notEqual(a4Ci, ciOrig, 'fixture must inject continue-on-error: true into Secret scan');
	const a4Bundle = makeBundle({ '.github/workflows/ci.yml': a4Ci });
	const a4Res = spawnSync(process.execPath, [VERIFY_SCRIPT, '--bundle', a4Bundle, '--base-root', ROOT], { encoding: 'utf8' });
	assert.equal(a4Res.status, 1, `A4 continue-on-error: true must fail closed: ${a4Res.stdout}${a4Res.stderr}`);
	assert.match(a4Res.stderr, /continue-on-error|Secret scan/i);
	const sb = parseSpringboard(a4Res.stderr);
	assert.ok(sb, `expected sb.v1 on contract failure: ${a4Res.stderr}`);
	assert.equal(sb.v, 'sb.v1');
	assert.equal(sb.gate, 'sec-contract');
	assert.equal(sb.next, 'node scripts/security-contract-verify.mjs');
	assert.ok(Buffer.byteLength(JSON.stringify(sb), 'utf8') <= 250);
	assert.equal(/[^\x20-\x7E]/.test(JSON.stringify(sb)), false);

	// 3. permissions: write-all in workflow-guard.yml must fail closed.
	const wgOrig = fs.readFileSync(path.join(ROOT, '.github/workflows/workflow-guard.yml'), 'utf8');
	const wgBad = wgOrig.replace('permissions:\n  contents: read', 'permissions: write-all\n# replaced');
	const wgBundle = makeBundle({ '.github/workflows/workflow-guard.yml': wgBad });
	const wgRes = spawnSync(process.execPath, [VERIFY_SCRIPT, '--bundle', wgBundle, '--base-root', ROOT], { encoding: 'utf8' });
	assert.equal(wgRes.status, 1, `permissions: write-all must fail closed: ${wgRes.stdout}${wgRes.stderr}`);
});

// why: catches bait-and-switch early exit 0 in hooks/guards, safe-spawn shell: true across all 4 copies, and K24 timeout stripping in test-check.mjs
test('U3 security-contract-verify catches bait-and-switch, all 4 safe-spawn.cjs copies, and test-check timeout bypass', () => {
	// 1. All 4 safe-spawn.cjs copies pass untouched and fail closed if shell: false is flipped to shell: true.
	for (const rel of SAFE_SPAWN_COPIES) {
		const orig = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		const okRes = spawnSync(process.execPath, [VERIFY_SCRIPT, '--bundle', makeBundle({ [rel]: orig }), '--base-root', ROOT], { encoding: 'utf8' });
		assert.equal(okRes.status, 0, `${rel} untouched must pass: ${okRes.stderr}`);

		const tampered = orig.replace('shell: false', 'shell: true');
		assert.notEqual(tampered, orig);
		const badRes = spawnSync(process.execPath, [VERIFY_SCRIPT, '--bundle', makeBundle({ [rel]: tampered }), '--base-root', ROOT], { encoding: 'utf8' });
		assert.equal(badRes.status, 1, `${rel} with shell: true must fail closed: ${badRes.stdout}${badRes.stderr}`);
		assert.match(badRes.stderr, /shell:\s*false|shell:\s*true/i);
	}

	// 2. Bait-and-switch: unconditional early exit 0 in .githooks/pre-push fails closed.
	const hookOrig = fs.readFileSync(path.join(ROOT, '.githooks/pre-push'), 'utf8');
	const hookBad = `#!/usr/bin/env bash\nexit 0\n${hookOrig}`;
	const hookRes = spawnSync(process.execPath, [VERIFY_SCRIPT, '--bundle', makeBundle({ '.githooks/pre-push': hookBad }), '--base-root', ROOT], { encoding: 'utf8' });
	assert.equal(hookRes.status, 1, `bait-and-switch exit 0 in .githooks/pre-push must fail closed: ${hookRes.stdout}${hookRes.stderr}`);

	// 3. Reintroducing K24 timeout stripping in scripts/test-check.mjs fails closed.
	const tcOrig = fs.readFileSync(path.join(ROOT, 'scripts/test-check.mjs'), 'utf8');
	const tcBad = `${tcOrig}\nconst real = findings.filter((f) => !/the time budget ran out$/.test(f.text));\n`;
	const tcRes = spawnSync(process.execPath, [VERIFY_SCRIPT, '--bundle', makeBundle({ 'scripts/test-check.mjs': tcBad }), '--base-root', ROOT], { encoding: 'utf8' });
	assert.equal(tcRes.status, 1, `reintroducing K24 timeout stripping in test-check.mjs must fail closed: ${tcRes.stdout}${tcRes.stderr}`);
});

// why: catches securityDiffHash drift or missed transitive security helpers (mk-cap-EVT-0798) in state-gate --ci-security-hash
test('U3 state-gate --ci-security-hash pins all 4 safe-spawn copies, hooks, audits, and transitive deps deterministically', () => {
	const runHash = (entries) => {
		const bundle = makeBundle(entries);
		const r = spawnSync(process.execPath, [STATE_GATE, '--ci-security-hash', ROOT, bundle], { encoding: 'utf8' });
		assert.equal(r.status, 0, `--ci-security-hash failed: ${r.stdout}${r.stderr}`);
		const trimmed = r.stdout.trim();
		assert.ok(trimmed.startsWith('{'), `--ci-security-hash must emit JSON: ${trimmed}`);
		return JSON.parse(trimmed);
	};

	// Non-security edit only -> empty touchedSecurityFiles and deterministic baseline hash.
	const clean1 = runHash({ 'docs/guide.md': '# Hello 1\n' });
	const clean2 = runHash({ 'docs/guide.md': '# Hello 2\n' });
	assert.deepEqual(clean1.touchedSecurityFiles, []);
	assert.equal(clean1.securityDiffHash, clean2.securityDiffHash, 'non-security edits must not change securityDiffHash');

	// Editing any of the 4 safe-spawn.cjs copies changes securityDiffHash and lists the file.
	for (const rel of SAFE_SPAWN_COPIES) {
		const orig = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		const h = runHash({ [rel]: `${orig}\n// edit\n` });
		assert.ok(h.touchedSecurityFiles.includes(rel), `${rel} must be in touchedSecurityFiles: ${JSON.stringify(h)}`);
		assert.notEqual(h.securityDiffHash, clean1.securityDiffHash);
	}

	// Editing a transitive helper imported by a Tier-0 script (e.g., user/kit-tools/safe-read.mjs) changes securityDiffHash.
	const helperRel = 'user/kit-tools/safe-read.mjs';
	const helperOrig = fs.readFileSync(path.join(ROOT, helperRel), 'utf8');
	const helperHash = runHash({ [helperRel]: `${helperOrig}\n// transitive tamper\n` });
	assert.ok(helperHash.touchedSecurityFiles.includes(helperRel), `transitive helper ${helperRel} must be tracked: ${JSON.stringify(helperHash)}`);
	assert.notEqual(helperHash.securityDiffHash, clean1.securityDiffHash);
});
