// Tests for scripts/ci-static-checks.mjs (V273-CRIT-SLATE U1: ESM/CJS links, *-core leaks, fixture-dep closure, ADV6 workflow manifest parity).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	buildParentToNewDeps,
	checkWorkflowManifestParity,
	detectAddedModules,
	loadRepoJsFileMap,
	main,
	parseExportsOfModule,
	runEsmCjsLinkCheck,
	runFixtureDepCheck,
	runStaticChecks,
} from '../scripts/ci-static-checks.mjs';
import { checkCiTrigger } from '../scripts/order-lint.mjs';
import { verifySecurityContracts } from '../scripts/security-contract-verify.mjs';

const SESSION_ROOT = kitTemp.sessionRoot();
const REPO_ROOT = path.resolve('.');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'ci-static-checks.mjs');
const PATCH_PATH = path.join(REPO_ROOT, '.t3', 'scratch', 'v273-owner-tty', 'U1-ci.yml.patch');

function withTempDir(prefix, fn) {
	const dir = kitTemp.makeTemp(prefix);
	try {
		return fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function writeFiles(root, files) {
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(root, ...rel.split('/'));
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content, 'utf8');
	}
}

// why: catches export parser regressions across ESM named/destructured exports, CJS module.exports objects, and comments/strings
test('U1 parseExportsOfModule extracts ESM and CJS exports while ignoring comments and strings', () => {
	const esmSrc = [
		'// export const FAKE_COMMENT = 1;',
		'const fakeStr = "export function FAKE_STR() {}";',
		'export const ALPHA = 1;',
		'export async function betaFn() { return 2; }',
		'export class GammaClass {}',
		'export const { delta, eps: epsilon } = { delta: 1, eps: 2 };',
		'const internal = 3;',
		'export { internal as zeta, ALPHA };',
	].join('\n');
	const esmExports = parseExportsOfModule(esmSrc);
	for (const sym of ['ALPHA', 'betaFn', 'GammaClass', 'delta', 'epsilon', 'zeta']) {
		assert.equal(esmExports.has(sym), true, `expected ESM export ${sym}`);
	}
	assert.equal(esmExports.has('FAKE_COMMENT'), false, 'commented export must be ignored');
	assert.equal(esmExports.has('FAKE_STR'), false, 'string-embedded export must be ignored');
	assert.equal(esmExports.has('eps'), false, 'renamed source key must not leak as export');

	const cjsObjectSrc = [
		'exports.directProp = 1;',
		'module.exports.nestedProp = 2;',
		'module.exports = Object.freeze({',
		'  helperFn(x) { const inner = { notExported: 1 }; return x + inner.notExported; },',
		'  SECOND_KEY: 42,',
		'  shorthand,',
		'});',
	].join('\n');
	const cjsExports = parseExportsOfModule(cjsObjectSrc);
	for (const sym of ['directProp', 'nestedProp', 'helperFn', 'SECOND_KEY', 'shorthand']) {
		assert.equal(cjsExports.has(sym), true, `expected CJS export ${sym}`);
	}
	assert.equal(cjsExports.has('notExported'), false, 'nested object key inside method must not leak');

	const cjsVarSrc = [
		'const api = { alpha: 1, beta() { return 2; } };',
		'module.exports = api;',
	].join('\n');
	const cjsVarExports = parseExportsOfModule(cjsVarSrc);
	assert.equal(cjsVarExports.has('alpha'), true);
	assert.equal(cjsVarExports.has('beta'), true);
});

// why: catches missing ESM exports, barrel re-export drift, and unexported *-core symbols across user/ and project/.agents/ mirrors
test('U1 runEsmCjsLinkCheck detects missing ESM symbols and *-core unexported leaks across mirrors', () => {
	const cleanMap = {
		'user/skills/skill-path-core.mjs': 'export const SHARED_PATH = "ok";\nexport function resolvePath() { return SHARED_PATH; }\n',
		'user/skills/barrel.mjs': 'export * from "./skill-path-core.mjs";\n',
		'user/skills/approve.mjs': [
			'import { resolvePath } from "./barrel.mjs";',
			'const note = "import { BOGUS } from \'./missing.mjs\'";',
			'export async function loadDyn(p) { return import(p); }',
			'export const out = resolvePath();',
		].join('\n'),
		'project/.agents/skills/skill-path-core.mjs': 'export const SHARED_PATH = "ok";\nexport function resolvePath() { return SHARED_PATH; }\n',
		'project/.agents/skills/approve.mjs': 'import { resolvePath } from "./skill-path-core.mjs";\nexport const out = resolvePath();\n',
	};
	const clean = runEsmCjsLinkCheck(cleanMap);
	assert.equal(clean.ok, true, JSON.stringify(clean.findings));
	assert.equal(clean.dynamicImportSites, 1, 'dynamic import(p) must be counted without failing');

	// Reproduce 64d8f1ec mirror regression: user/ fixed, project/.agents/ still references unexported USER_CLAUDE_REAL.
	const mirrorDriftMap = {
		'user/skills/skill-path-core.mjs': 'export const USER_CLAUDE_REAL = "/real";\nexport function resolvePath() { return USER_CLAUDE_REAL; }\n',
		'user/skills/approve.mjs': 'import { resolvePath, USER_CLAUDE_REAL } from "./skill-path-core.mjs";\nexport const x = resolvePath() + USER_CLAUDE_REAL;\n',
		'project/.agents/skills/skill-path-core.mjs': 'const USER_CLAUDE_REAL = "/real";\nexport function resolvePath() { return USER_CLAUDE_REAL; }\n',
		'project/.agents/skills/approve.mjs': 'import { resolvePath } from "./skill-path-core.mjs";\nexport const x = resolvePath() + USER_CLAUDE_REAL;\n',
	};
	const withMirrors = runEsmCjsLinkCheck(mirrorDriftMap, { scanMirrors: true });
	assert.equal(withMirrors.ok, false, 'mirror drift in project/.agents/ must fail');
	assert.equal(withMirrors.findings.length, 1);
	assert.equal(withMirrors.findings[0].kind, 'UNEXPORTED_EXTRACTED_SYMBOL');
	assert.equal(withMirrors.findings[0].file, 'project/.agents/skills/approve.mjs');
	assert.equal(withMirrors.findings[0].symbol, 'USER_CLAUDE_REAL');

	const withoutMirrors = runEsmCjsLinkCheck(mirrorDriftMap, { scanMirrors: false });
	assert.equal(withoutMirrors.ok, true, 'scanMirrors=false skips project/.agents/');

	// Missing module (named and default) and missing named export.
	const brokenEsm = {
		'scripts/a.mjs': [
			'import { nope } from "./b.mjs";',
			'import ghost from "./ghost.mjs";',
			'export const v = nope || ghost;',
		].join('\n'),
		'scripts/b.mjs': 'export const ok = 1;\n',
	};
	const resBroken = runEsmCjsLinkCheck(brokenEsm);
	assert.equal(resBroken.ok, false);
	assert.ok(resBroken.findings.some((f) => f.kind === 'MISSING_ESM_EXPORT' && f.symbol === 'nope'));
	assert.ok(resBroken.findings.some((f) => f.kind === 'MISSING_MODULE' && f.target === 'scripts/ghost.mjs'));
});

// why: catches broken CJS require() destructuring against sibling modules during mixed ESM/CJS refactors
test('U1 runEsmCjsLinkCheck verifies CJS require() and req() destructuring interop', () => {
	const map = {
		'user/kit-tools/helper.cjs': 'module.exports = { goodOne() {}, goodTwo: 2 };\n',
		'user/kit-tools/good.cjs': 'const { goodOne, goodTwo: alias } = require("./helper.cjs");\nconst { goodTwo } = req("./helper");\nmodule.exports = { goodOne, alias, goodTwo };\n',
		'user/kit-tools/bad.cjs': [
			'const { goodOne, missingSym = 1 } = require("./helper.cjs");',
			'const { any } = require("./absent.cjs");',
			'module.exports = { goodOne, missingSym, any };',
		].join('\n'),
	};
	const res = runEsmCjsLinkCheck(map);
	assert.equal(res.ok, false);
	assert.equal(res.cjsInteropSites, 4);
	assert.ok(res.findings.some((f) => f.kind === 'MISSING_CJS_EXPORT' && f.file === 'user/kit-tools/bad.cjs' && f.symbol === 'missingSym'));
	assert.ok(res.findings.some((f) => f.kind === 'MISSING_CJS_MODULE' && f.target === 'user/kit-tools/absent.cjs'));
});

// why: catches test fixture setup blocks that copy a parent module without newly extracted transitive helpers while respecting allow-markers
test('U1 runFixtureDepCheck enforces name-mention closure and respects stub and existsSync allow-markers', () => {
	const fileMap = {
		'user/kit-tools/parent.mjs': 'import { a } from "./parent-core.mjs";\nexport const p = a;\n',
		'user/kit-tools/parent-core.mjs': 'import { b } from "./leaf-core.mjs";\nexport const a = b;\n',
		'user/kit-tools/leaf-core.mjs': 'export const b = 1;\n',
		// Missing both transitive deps in direct copyFileSync
		'tests/missing-direct.test.mjs': [
			'import fs from "node:fs";',
			'fs.copyFileSync("user/kit-tools/parent.mjs", "tmp/parent.mjs");',
		].join('\n'),
		// Missing dep via named staging array loop
		'tests/missing-array.test.mjs': [
			'const TOOLS = ["parent.mjs"];',
			'for (const f of TOOLS) {',
			'  fs.copyFileSync(src + "/" + f, dst + "/" + f);',
			'}',
		].join('\n'),
		// Complete copy of parent + both transitive helpers -> PASS
		'tests/complete-copy.test.mjs': [
			'for (const f of ["parent.mjs", "parent-core.mjs", "leaf-core.mjs"]) {',
			'  fs.copyFileSync(src + "/" + f, dst + "/" + f);',
			'}',
		].join('\n'),
		// Deliberate inline stub + existsSync assert + explicit fixture-dep-allow -> PASS (0 FP)
		'tests/stub-and-exists.test.mjs': [
			'fs.writeFileSync("tmp/parent.mjs", "export const stub = true;");',
			'assert.equal(fs.existsSync("tmp/parent.mjs"), true);',
			'fs.copyFileSync("user/kit-tools/parent.mjs", "tmp/other.mjs"); // fixture-dep-allow: deliberate partial test',
		].join('\n'),
		// Far-away mention (>25 lines later) must NOT mask missing copy in setup block
		'tests/far-away-mention.test.mjs': [
			'fs.copyFileSync("user/kit-tools/parent.mjs", "tmp/parent.mjs");',
			...Array.from({ length: 32 }, (_, i) => `const pad${i} = ${i};`),
			'// later test mentions parent-core.mjs and leaf-core.mjs',
		].join('\n'),
		// readdirSync filtering only .cjs|.sh without .mjs in kit-tools
		'tests/readdir-stale.test.mjs': 'const list = fs.readdirSync("user/kit-tools").filter((f) => /\\.(cjs|sh)$/.test(f));\n', // fixture-dep-allow: synthetic test input
	};
	const added = ['user/kit-tools/parent-core.mjs', 'user/kit-tools/leaf-core.mjs'];

	const depMap = buildParentToNewDeps(fileMap, added);
	assert.deepEqual(depMap.get('user/kit-tools/parent.mjs'), ['user/kit-tools/leaf-core.mjs', 'user/kit-tools/parent-core.mjs']);

	const res = runFixtureDepCheck(fileMap, added);
	assert.equal(res.ok, false);
	const flagged = new Map(res.flaggedFiles.map((f) => [f.file, f.hits]));

	assert.ok(flagged.has('tests/missing-direct.test.mjs'), 'direct copyFileSync missing deps must be flagged');
	assert.ok(flagged.get('tests/missing-direct.test.mjs').includes('parent.mjs->parent-core.mjs'));
	assert.ok(flagged.get('tests/missing-direct.test.mjs').includes('parent.mjs->leaf-core.mjs'));

	assert.ok(flagged.has('tests/missing-array.test.mjs'), 'named array copy loop missing deps must be flagged');
	assert.ok(flagged.has('tests/far-away-mention.test.mjs'), 'mention outside +-25 line window must not mask missing dep');
	assert.ok(flagged.has('tests/readdir-stale.test.mjs'), 'readdirSync missing .mjs filter must be flagged');

	assert.equal(flagged.has('tests/complete-copy.test.mjs'), false, 'complete fixture staging must pass');
	assert.equal(flagged.has('tests/stub-and-exists.test.mjs'), false, 'stub, existsSync, and fixture-dep-allow must not false-positive');
	assert.ok(res.stubAllowMarkersHit >= 2, 'stub allow-markers must be counted');
	assert.ok(res.existsSyncAllowHit >= 1, 'existsSync allow-markers must be counted');
});

// why: guards rule:outward-acts by catching PR-copy workflow manifest tampering (ADV6) and validating U1-ci.yml.patch invariants
test('U1 checkWorkflowManifestParity catches ADV6 manifest tampering and validates U1-ci.yml.patch', () => {
	const baseCi = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
	const same = checkWorkflowManifestParity(baseCi, baseCi);
	assert.equal(same.ok, true, JSON.stringify(same.findings));
	assert.ok(same.baseScriptsChecked >= 15, `expected >= 15 base workflow scripts, got ${same.baseScriptsChecked}`);

	// ADV6 tamper 1: strip ui-craft-check.mjs from PR ci.yml
	const stripped = baseCi.split('\n').filter((l) => !l.includes('ui-craft-check.mjs')).join('\n');
	const resStripped = checkWorkflowManifestParity(baseCi, stripped);
	assert.equal(resStripped.ok, false, 'stripped ui-craft-check.mjs must fail manifest parity');
	assert.ok(resStripped.findings.some((f) => f.kind === 'MANIFEST_CHECK_REMOVED' && f.script === 'scripts/ui-craft-check.mjs'));

	// ADV6 tamper 2: keep ui-craft-check.mjs but drop $RUNNER_TEMP/base loading
	const droppedBase = baseCi.replace(/\$RUNNER_TEMP\/base\/scripts\/ui-craft-check\.mjs/g, 'scripts/ui-craft-check.mjs');
	const resDropped = checkWorkflowManifestParity(baseCi, droppedBase);
	assert.equal(resDropped.ok, false, 'dropping $RUNNER_TEMP/base on a base-copy check must fail');
	assert.ok(resDropped.findings.some((f) => f.kind === 'MANIFEST_BASE_COPY_DROPPED' && f.script === 'scripts/ui-craft-check.mjs'));

	// Verify Owner-TTY patch either is already applied to live ci.yml or applies cleanly in an isolated temp repo,
	// and preserves all CI security & order invariants.
	const assertPatchedCiInvariants = (targetCi, targetRoot, label) => {
		assert.match(targetCi, /git show "\$BASE_SHA:\.github\/workflows\/ci\.yml" > "\$B\/\.github\/workflows\/ci\.yml"/); // pin: 1
		assert.match(targetCi, /git show "\$BASE_SHA:scripts\/ci-static-checks\.mjs" > "\$B\/scripts\/ci-static-checks\.mjs"/); // pin: 1
		assert.match(targetCi, /\$RUNNER_TEMP\/base\/scripts\/ci-static-checks\.mjs/);
		assert.match(targetCi, /--base-manifest "\$RUNNER_TEMP\/base\/\.github\/workflows\/ci\.yml"/); // pin: 1

		const par = checkWorkflowManifestParity(baseCi, targetCi);
		assert.equal(par.ok, true, `${label} ci.yml must preserve all base checks: ${JSON.stringify(par.findings)}`);
		const sec = verifySecurityContracts({ files: ['.github/workflows/ci.yml'], baseRoot: targetRoot });
		assert.equal(sec.ok, true, `${label} ci.yml must pass security-contract-verify: ${sec.violations.join('; ')}`);
		const ord = checkCiTrigger(targetRoot);
		assert.equal(ord.ok, true, `${label} ci.yml must pass order-lint checkCiTrigger: ${ord.faults.join('; ')}`);
	};

	if (baseCi.includes('ci-static-checks.mjs')) {
		assertPatchedCiInvariants(baseCi, REPO_ROOT, 'live');
	} else if (fs.existsSync(PATCH_PATH)) {
		withTempDir('ci-static-patch-', (tmp) => {
			writeFiles(tmp, { '.github/workflows/ci.yml': baseCi });
			cp.execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tmp, windowsHide: true });
			const applyRes = cp.spawnSync('git', ['apply', PATCH_PATH], { cwd: tmp, encoding: 'utf8', windowsHide: true });
			assert.equal(applyRes.status, 0, `U1-ci.yml.patch must apply cleanly: ${applyRes.stderr}`);
			const patchedCi = fs.readFileSync(path.join(tmp, '.github', 'workflows', 'ci.yml'), 'utf8');
			assertPatchedCiInvariants(patchedCi, tmp, 'patched');
		});
	}
});

// why: catches end-to-end git diff detection and base-manifest parity failures when extracting a module in a real git repo
test('U1 runStaticChecks and detectAddedModules catch uncopied extracted helpers and manifest drift in a temp git repo', () => {
	withTempDir('ci-static-git-', (tmp) => {
		const git = (...args) => cp.execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@local', '-c', 'core.hooksPath=.none', ...args], {
			cwd: tmp,
			encoding: 'utf8',
			windowsHide: true,
		});
		const baseCi = 'jobs:\n  static:\n    steps:\n      - run: |\n          C="$RUNNER_TEMP/base/scripts/ui-craft-check.mjs"\n          node "$C" --cwd .\n';
		writeFiles(tmp, {
			'.github/workflows/ci.yml': baseCi,
			'user/kit-tools/tool.mjs': 'export function run() { return 1; }\n',
			'tests/tool.test.mjs': 'fs.copyFileSync("user/kit-tools/tool.mjs", "tmp/tool.mjs");\n',
		});
		git('init', '-q', '-b', 'main');
		git('add', '.');
		git('commit', '-q', '-m', 'chore: base');
		const baseSha = git('rev-parse', 'HEAD').trim();

		// Extract helper module on PR branch without updating test fixture copy.
		writeFiles(tmp, {
			'user/kit-tools/tool-core.mjs': 'export const FACTOR = 2;\n',
			'user/kit-tools/tool.mjs': 'import { FACTOR } from "./tool-core.mjs";\nexport function run() { return FACTOR; }\n',
		});
		git('add', '.');
		git('commit', '-q', '-m', 'feat: extract tool-core');

		const loaded = loadRepoJsFileMap(tmp);
		assert.equal(Object.hasOwn(loaded, 'user/kit-tools/tool-core.mjs'), true);
		const added = detectAddedModules(tmp, baseSha);
		assert.deepEqual(added, ['user/kit-tools/tool-core.mjs']);

		const baseManifestPath = path.join(tmp, 'base-ci.yml');
		fs.writeFileSync(baseManifestPath, baseCi, 'utf8');

		const failRes = runStaticChecks({ root: tmp, baseRef: baseSha, baseManifestPath });
		assert.equal(failRes.ok, false);
		assert.ok(failRes.findings.some((f) => f.includes('FIXTURE_DEP:tests/tool.test.mjs:tool.mjs->tool-core.mjs'))); // pin: 1

		// Update test fixture to copy tool-core.mjs -> passes cleanly.
		writeFiles(tmp, {
			'tests/tool.test.mjs': 'fs.copyFileSync("user/kit-tools/tool.mjs", "tmp/tool.mjs");\nfs.copyFileSync("user/kit-tools/tool-core.mjs", "tmp/tool-core.mjs");\n',
		});
		const passRes = runStaticChecks({ root: tmp, baseRef: baseSha, baseManifestPath });
		assert.equal(passRes.ok, true, JSON.stringify(passRes.findings));

		// Missing base manifest fails closed.
		const missingManifest = runStaticChecks({ root: tmp, baseRef: baseSha, baseManifestPath: path.join(tmp, 'nope.yml') });
		assert.equal(missingManifest.ok, false);
		assert.ok(missingManifest.findings.some((f) => f.includes('MANIFEST_PARITY:MISSING_BASE_MANIFEST')));
	});
});

// why: catches CLI argument parsing regressions, JSON schema drift, and non-zero exit code handling for verify.mjs and CI
test('U1 CLI supports --json, clean exit 0 on pass, exit 1 on findings, and exit 2 on invalid args', () => {
	// Live repo passes cleanly via CLI subprocess.
	const live = cp.spawnSync(process.execPath, [SCRIPT, '--root', REPO_ROOT, '--json'], { encoding: 'utf8', windowsHide: true });
	assert.equal(live.status, 0, `live repo CLI failed: ${live.stdout}${live.stderr}`);
	const liveDoc = JSON.parse(live.stdout);
	assert.equal(liveDoc.ok, true);
	assert.ok(liveDoc.filesScanned > 100);

	// Failing temp tree exits 1 and emits JSON findings.
	withTempDir('ci-static-cli-', (tmp) => {
		writeFiles(tmp, {
			'user/kit-tools/lib.mjs': 'export const ok = 1;\n',
			'user/kit-tools/app.mjs': 'import { missing } from "./lib.mjs";\nexport const x = missing;\n',
		});
		const bad = cp.spawnSync(process.execPath, [SCRIPT, '--root', tmp, '--json'], { encoding: 'utf8', windowsHide: true });
		assert.equal(bad.status, 1, `expected exit 1 on broken ESM link, got ${bad.status}: ${bad.stdout}${bad.stderr}`);
		const badDoc = JSON.parse(bad.stdout);
		assert.equal(badDoc.ok, false);
		assert.ok(badDoc.findings.some((f) => f.includes('MISSING_ESM_EXPORT:user/kit-tools/app.mjs:user/kit-tools/lib.mjs:missing'))); // pin: 1

		// Direct main() call on bad option returns exit 2.
		assert.equal(main(['--unknown-flag']), 2);
		assert.equal(main(['--root', path.join(tmp, 'does-not-exist')]), 2);
	});
});
