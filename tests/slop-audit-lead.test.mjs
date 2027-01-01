import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUserTool } from '../scripts/kit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runSlopAudit() {
	const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'slop-audit.mjs'), '--json'], {
		cwd: ROOT,
		encoding: 'utf8',
	});
	return JSON.parse(out);
}

// why: guards rule:code-standards catches reintroduced duplicate helper groups or dead fileKey exports in scripts and kit-tools
test('slop-audit reports zero scripts groups, zero non-audit kit-tools groups, and zero dead fileKey warnings', () => {
	const audit = runSlopAudit();

	const scriptGroups = audit.groups.filter((g) => g.layer === 'scripts');
	assert.deepEqual(scriptGroups, [], `expected 0 duplicate groups in scripts/, got: ${JSON.stringify(scriptGroups)}`);

	const nonAuditKitToolsGroups = audit.groups.filter((g) => {
		if (g.layer !== 'user/kit-tools') return false;
		const sites = Array.isArray(g.sites) ? g.sites : [];
		return sites.some((s) => !/^user\/kit-tools\/audits\/pr-body-audit/.test(s.file));
	});
	assert.deepEqual(
		nonAuditKitToolsGroups,
		[],
		`expected 0 non-audit duplicate groups in user/kit-tools/, got: ${JSON.stringify(nonAuditKitToolsGroups)}`,
	);

	const deadFileKey = audit.dead.filter((d) => d.name === 'fileKey');
	assert.deepEqual(deadFileKey, [], `expected 0 dead fileKey warnings, got: ${JSON.stringify(deadFileKey)}`);
});

// why: catches isUserTool missing depth-1 or depth-2 skill scripts from the guard check
test('isUserTool guards depth-1 and depth-2 skill scripts as well as kit-tools and kit-hooks', () => {
	assert.equal(isUserTool('skills/skill-path-core.mjs'), true);
	assert.equal(isUserTool('skills/pre-pr-sweep/approve.mjs'), true);
	assert.equal(isUserTool('kit-tools/board.mjs'), true);
	assert.equal(isUserTool('kit-hooks/why-rule.cjs'), true);
	assert.equal(isUserTool('skills/readme.md'), false);
	assert.equal(isUserTool('other/foo.mjs'), false);
});
