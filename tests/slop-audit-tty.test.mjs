// Tests for deduplicated hook/skill helpers and pr-body-audit-core twin registration.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as skillCore from '../user/skills/skill-path-core.mjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const ROOT = path.resolve('.');
const HOOK_CORE = path.join(ROOT, 'user/kit-hooks/hook-shadow-core.cjs');
const SKILL_CORE = path.join(ROOT, 'user/skills/skill-path-core.mjs');

// why: guards rule:code-standards catches duplicate helper drift re-entering user/kit-hooks or user/skills
test('slop-audit reports zero duplicate groups in user/kit-hooks and user/skills', () => {
	const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/slop-audit.mjs'), '--json'], { encoding: 'utf8', cwd: ROOT });
	assert.equal(r.status, 0, r.stderr);
	const data = JSON.parse(r.stdout);
	const hookGroups = data.groups.filter((g) => g.layer === 'user/kit-hooks');
	const skillGroups = data.groups.filter((g) => g.layer === 'user/skills');
	assert.deepEqual(hookGroups.map((g) => g.name), [], `unexpected user/kit-hooks slop groups: ${JSON.stringify(hookGroups)}`);
	assert.deepEqual(skillGroups.map((g) => g.name), [], `unexpected user/skills slop groups: ${JSON.stringify(skillGroups)}`);
});

// why: catches broken or missing exports in hook-shadow-core.cjs
test('hook-shadow-core.cjs exports behave consistently for canonical JSON, plain dirs, git common dir, and failedHook', () => {
	assert.equal(fs.existsSync(HOOK_CORE), true, 'user/kit-hooks/hook-shadow-core.cjs is missing');
	const core = require(HOOK_CORE);
	assert.equal(typeof core.shadowCanon, 'function');
	assert.equal(typeof core.ensurePlainShadowDir, 'function');
	assert.equal(typeof core.commonDirFs, 'function');
	assert.equal(typeof core.failedHook, 'function');

	assert.equal(core.shadowCanon({ b: 2, a: 1, c: undefined }), '{"a":1,"b":2}');
	assert.equal(core.shadowCanon([1, Number.NaN, true, 'x']), '[1,null,true,"x"]');

	const tmp = kitTemp.makeTemp('hook-shadow-core-');
	const nested = path.join(tmp, 'a', 'b');
	assert.equal(core.ensurePlainShadowDir(nested), true);
	assert.equal(fs.statSync(nested).isDirectory(), true);

	const plainFile = path.join(tmp, 'file.txt');
	fs.writeFileSync(plainFile, 'ok');
	assert.equal(core.ensurePlainShadowDir(plainFile), false);

	const fakeRepo = path.join(tmp, 'repo');
	fs.mkdirSync(path.join(fakeRepo, '.git', 'sub'), { recursive: true });
	assert.equal(core.commonDirFs(path.join(fakeRepo, '.git', 'sub')), path.join(fakeRepo, '.git'));
	assert.equal(core.commonDirFs(fakeRepo), path.join(fakeRepo, '.git'));

	const fakeWt = path.join(tmp, 'wt');
	const realGitDir = path.join(fakeRepo, '.git', 'worktrees', 'wt1');
	fs.mkdirSync(realGitDir, { recursive: true });
	fs.mkdirSync(fakeWt, { recursive: true });
	fs.writeFileSync(path.join(fakeWt, '.git'), `gitdir: ${realGitDir}\n`);
	fs.writeFileSync(path.join(realGitDir, 'commondir'), '../..\n');
	assert.equal(core.commonDirFs(fakeWt), path.join(fakeRepo, '.git'));
});

// why: catches broken or missing exports in skill-path-core.mjs
test('skill-path-core.mjs exports behave consistently for path and mirror helpers', () => {
	assert.equal(fs.existsSync(SKILL_CORE), true, 'user/skills/skill-path-core.mjs is missing');
	const core = skillCore;
	assert.equal(typeof core.hasLink, 'function');
	assert.equal(typeof core.gitRootOf, 'function');
	assert.equal(typeof core.insideDir, 'function');
	assert.equal(typeof core.kitRootFor, 'function');
	assert.equal(typeof core.kitPathFor, 'function');
	assert.equal(typeof core.detectMirror, 'function');

	const tmp = kitTemp.makeTemp('skill-path-core-');
	const child = path.join(tmp, 'a', 'b');
	fs.mkdirSync(child, { recursive: true });
	assert.equal(core.insideDir(child, tmp), true);
	assert.equal(core.insideDir(tmp, child), false);
	assert.equal(core.hasLink(child), false);

	const repo = path.join(tmp, 'repo');
	fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
	const deep = path.join(repo, 'sub', 'dir');
	fs.mkdirSync(deep, { recursive: true });
	assert.equal(core.gitRootOf(deep), fs.realpathSync.native(repo));
});

// why: guards rule:kit-standards catches drift between round-zero TWINS, why-rule TWINS, and docs/rule-enforcers.json for pr-body-audit-core
test('pr-body-audit-core.mjs twin is registered consistently across round-zero, why-rule, and rule-enforcers.json', () => {
	const pair = ['project/.claude/pr-body-audit-core.mjs', 'user/kit-tools/audits/pr-body-audit-core.mjs'];
	const enforcers = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/rule-enforcers.json'), 'utf8'));
	assert.ok(enforcers.twins.some((p) => p[0] === pair[0] && p[1] === pair[1]), 'docs/rule-enforcers.json missing pr-body-audit-core twin');

	const wr = require(path.join(ROOT, 'user/kit-hooks/why-rule.cjs'));
	assert.ok(wr.TWINS.some((p) => p[0] === pair[0] && p[1] === pair[1]), 'why-rule.cjs missing pr-body-audit-core twin');

	const rz = fs.readFileSync(path.join(ROOT, 'scripts/round-zero.mjs'), 'utf8');
	assert.ok(rz.includes("'pr-body-audit-core'"), 'scripts/round-zero.mjs missing pr-body-audit-core twin group');
});
