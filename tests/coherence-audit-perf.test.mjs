import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import { CHECK_IDS, getLexCacheCapacity, runAudit } from '../scripts/coherence-audit.mjs';

const ROOT = process.cwd();
const SKIP_TOP = new Set(['.git', 'node_modules', '.kit', 'reports', 'results', 'vendor']);

function countScannedFiles(root) {
	const skipDirs = new Set([
		'.git',
		'node_modules',
		'.kit',
		'reports',
		['.', 'claude'].join(''),
		'results',
		'docs/builds',
		'docs/plans',
		'docs/sweeps',
		'docs/migrations',
		'docs/visuals',
		['project/', '.', 'agents'].join(''),
		'vendor',
	]);
	const skipFiles = new Set(['CHANGELOG.md', '.git', 'tests/.map.json']);
	const skipMapPart = /^tests\/\.map-part-\d+\.json$/;
	let count = 0;
	const walk = (rel) => {
		let entries;
		try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			const at = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) {
				if (!skipDirs.has(at) && e.name !== 'node_modules') walk(at);
			} else if (e.isFile() && !skipFiles.has(at) && !skipMapPart.test(at)) {
				count++;
			}
		}
	};
	walk('');
	return count;
}

function copyTree(src, dst, rel = '') {
	fs.mkdirSync(path.join(dst, rel), { recursive: true });
	for (const e of fs.readdirSync(path.join(src, rel), { withFileTypes: true })) {
		const at = rel ? `${rel}/${e.name}` : e.name;
		if (rel === '' && SKIP_TOP.has(e.name)) continue;
		if (e.name === 'node_modules') continue;
		if (e.isDirectory()) copyTree(src, dst, at);
		else if (e.isFile()) fs.copyFileSync(path.join(src, at), path.join(dst, at));
	}
}

function withOverlay(baseDir, overlays, fn) {
	const undo = [];
	try {
		for (const [rel, nextText] of Object.entries(overlays)) {
			const full = path.join(baseDir, ...rel.split('/'));
			const prev = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, nextText(prev === null ? '' : prev.replace(/\r\n/g, '\n')));
			undo.push([full, prev]);
		}
		return fn(baseDir);
	} finally {
		for (const [full, prev] of undo.reverse()) {
			if (prev === null) fs.rmSync(full, { force: true });
			else fs.writeFileSync(full, prev);
		}
	}
}

// why: catches LEX_CACHE auto-scaling regressions or warm/cold latency budget overruns as repo grows past 800+ files
test('U3 coherence-audit auto-scales LEX_CACHE capacity and stays under cold <2000ms and warm <500ms', async () => {
	assert.equal(typeof getLexCacheCapacity, 'function');
	assert.equal(CHECK_IDS.length, 15);

	const cold = await runAudit(ROOT);

	const fileCount = countScannedFiles(ROOT);
	const minExpectedCap = Math.max(500, Math.ceil(fileCount * 2));
	const cap = getLexCacheCapacity();
	assert.ok(cap >= minExpectedCap, `LEX_CACHE capacity ${cap} < expected minimum ${minExpectedCap} (${fileCount} files)`);

	const mapScale = process.env.KIT_MAP_DIR ? 4 : 1;
	const coldLimit = 2000 * mapScale;
	const warmLimit = 500 * mapScale;
	assert.ok(cold.elapsedMs < coldLimit, `cold elapsedMs ${cold.elapsedMs}ms >= ${coldLimit}ms`);

	const warm = await runAudit(ROOT);

	assert.ok(warm.elapsedMs < warmLimit, `warm elapsedMs ${warm.elapsedMs}ms >= ${warmLimit}ms`);
	assert.deepEqual(warm.checks.map((c) => c.id), CHECK_IDS);
});

// why: catches broken substring mentioned() semantics or missed overlay faults in ci-and-orphans, dead-surface-audit, and doc-code-drift
test('U3 coherence-audit preserves exact substring mention semantics and overlay fault detection', async () => {
	const tmp = kitTemp.makeTemp('u3-audit-perf-');
	try {
		copyTree(ROOT, tmp);

		// Dynamic tokens prevent this test file from acting as a false caller in the copied tree.
		const orphanEval = `docs/evals/${['zz', 'u3', 'orphan'].join('-')}.json`;
		const subBase = `${['zz', 'u3', 'sub'].join('-')}.mjs`;
		const subFile = `user/kit-tools/${subBase}`;
		const refFile = `docs/${['zz', 'u3', 'ref'].join('-')}.md`;
		const subJson = `${['zz', 'u3', 'ov'].join('-')}.json`;
		const subJsonl = `${['zz', 'u3', 'ov'].join('-')}.jsonl`;
		const deadExportName = ['zz', 'U3', 'Dead', 'Fn'].join('');

		// 1. Orphan eval file is caught under ci-and-orphans.
		await withOverlay(tmp, {
			[orphanEval]: () => '{}\n',
		}, async (dir) => {
			const res = await runAudit(dir);
			assert.ok(res.faults.some((f) => f.check === 'ci-and-orphans' && f.file === orphanEval), JSON.stringify(res.faults));
		});

		// 2. Substring match embedded inside a larger identifier (foo_<name>.bak) satisfies mentioned().
		await withOverlay(tmp, {
			[subFile]: () => 'export const zzU3Val = 1;\n',
			[refFile]: () => `Embedded ref: prefix_${subBase}.bak and suffix\n`,
		}, async (dir) => {
			const res = await runAudit(dir);
			assert.equal(
				res.faults.some((f) => f.check === 'ci-and-orphans' && f.file === subFile),
				false,
				`substring mention in ${refFile} must satisfy ci-and-orphans for ${subFile}`,
			);
			assert.equal(
				res.faults.some((f) => f.check === 'dead-surface-audit' && f.file === subFile && f.detail.includes('nothing names')),
				false,
				`substring mention in ${refFile} must satisfy dead-surface-audit for ${subFile}`,
			);
		});

		// 3. Overlapping extensions: foo.json mentioned only as part of foo.jsonl still counts as substring match.
		await withOverlay(tmp, {
			[`docs/evals/${subJson}`]: () => '{}\n',
			[refFile]: () => `Only mentions ${subJsonl}\n`,
		}, async (dir) => {
			const res = await runAudit(dir);
			assert.equal(
				res.faults.some((f) => f.check === 'ci-and-orphans' && f.file === `docs/evals/${subJson}`),
				false,
				`overlapping extension substring ${subJson} inside ${subJsonl} must match`,
			);
		});

		// 4. Dead export overlay is caught under dead-surface-audit.
		await withOverlay(tmp, {
			'user/kit-tools/hub-bus.mjs': (t) => `${t}\nexport function ${deadExportName}() { return 1; }\n`,
		}, async (dir) => {
			const res = await runAudit(dir);
			assert.ok(
				res.faults.some((f) => f.check === 'dead-surface-audit' && f.file === 'user/kit-tools/hub-bus.mjs' && f.detail.includes(deadExportName)),
				JSON.stringify(res.faults),
			);
		});

		// 5. Doc-code drift overlay is caught under doc-code-drift.
		await withOverlay(tmp, {
			'README.md': (t) => `${t}\nRun \`node scripts/${['zz', 'u3', 'missing'].join('-')}.mjs\` once.\n`,
		}, async (dir) => {
			const res = await runAudit(dir);
			assert.ok(
				res.faults.some((f) => f.check === 'doc-code-drift' && f.file === 'README.md'),
				JSON.stringify(res.faults),
			);
		});
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

// why: guards rule:ci-gate (coherence-audit skips >=1 MB tests/.map-part-0.json artifacts and stays within latency budget, #249 T5-Bedrock)
// planted: {"file":"scripts/coherence-audit.mjs","was":"const SKIP_MAP_PART = /^tests\\/\\.map-part-\\d+\\.json$/;","to":"const SKIP_MAP_PART = /^$/;"}
test('coherence-audit skips >=1 MB tests/.map-part-0.json and stays within latency budget', async () => {
	const tmp = kitTemp.makeTemp('u5-map-part-perf-');
	try {
		copyTree(ROOT, tmp);
		const baseCount = countScannedFiles(tmp);
		// Prime OS/AV file cache on the freshly copied temp tree before adding the >=1 MB map part.
		await runAudit(tmp);

		const mapPartPath = path.join(tmp, 'tests', '.map-part-0.json');
		const payload = `${JSON.stringify({ sha: '0'.repeat(40), tests: { 'tests/x.test.mjs::t': { ms: 1, pad: 'x'.repeat(1024 * 1024) } } })}\n`;
		assert.ok(Buffer.byteLength(payload, 'utf8') >= 1024 * 1024, 'fixture must be >= 1 MB');
		fs.writeFileSync(mapPartPath, payload, 'utf8');
		assert.equal(countScannedFiles(tmp), baseCount, 'countScannedFiles must skip tests/.map-part-0.json');

		const mapScale = process.env.KIT_MAP_DIR ? 4 : 1;
		const coldLimit = 2000 * mapScale;
		const warmLimit = 500 * mapScale;

		const cold = await runAudit(tmp);
		assert.equal(cold.summary.includes(`${baseCount} files`), true, `runAudit must skip tests/.map-part-0.json and report ${baseCount} files, got: ${cold.summary}`);
		assert.ok(cold.elapsedMs < coldLimit, `cold elapsedMs with >=1MB .map-part-0.json ${cold.elapsedMs}ms >= ${coldLimit}ms`);
		assert.equal(
			cold.faults.some((f) => String(f.file || '').includes('.map-part-0.json')),
			false,
			`must skip tests/.map-part-0.json: ${JSON.stringify(cold.faults)}`,
		);

		const warm = await runAudit(tmp);
		assert.ok(warm.elapsedMs < warmLimit, `warm elapsedMs with >=1MB .map-part-0.json ${warm.elapsedMs}ms >= ${warmLimit}ms`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
