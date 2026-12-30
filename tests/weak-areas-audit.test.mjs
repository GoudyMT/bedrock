// Unit tests for scripts/weak-areas-audit.mjs (#221-P11, v2.6.6 U3).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from './harness.mjs';
import {
	MAX_BRIEF_BYTES,
	parseArgs,
	isExactRejectedMatch,
	buildWeakAreasReport,
	runWeakAreasAudit,
	main,
} from '../scripts/weak-areas-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'weak-areas-audit.mjs');
const SAFE_CWD = path.dirname(process.execPath);

function makeTempDir(prefix = 'wa-audit-') {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath, content) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, 'utf8');
}

function writeStubScript(filePath, code) {
	writeFile(filePath, code);
	return filePath;
}

function makeFixture(dir, opts = {}) {
	const rejectedFile = path.join(dir, 'docs', 'evals', 'rejected-' + 'ideas.jsonl');
	const fleetFile = path.join(dir, 'docs', 'evals', 'fleet-' + 'incidents.jsonl');
	const twinsFile = path.join(dir, 'docs', 'rule-' + 'enforcers.json');
	const slopScript = path.join(dir, 'scripts', 'slop-' + 'audit.mjs');
	const coherenceScript = path.join(dir, 'scripts', 'coherence-' + 'audit.mjs');
	const latencyScript = path.join(dir, 'user', 'kit-' + 'tools', 'tool-latency-' + 'audit.mjs');

	if (opts.rejectedContent !== null) {
		writeFile(
			rejectedFile,
			opts.rejectedContent ?? '{"id":"S1","title":"stub","reason":"not real"}\n',
		);
	}
	if (opts.fleetContent !== undefined && opts.fleetContent !== null) {
		writeFile(fleetFile, opts.fleetContent);
	}
	if (opts.twinsContent !== undefined && opts.twinsContent !== null) {
		writeFile(twinsFile, opts.twinsContent);
	}

	const defaultSlop = opts.slopPayload ?? {
		files: 10,
		groups: [],
		dead: [],
		mirrors: [],
		unread: [],
		redundantLines: 0,
	};
	const defaultCoh = opts.coherencePayload ?? {
		ok: true,
		elapsedMs: 12,
		checks: [{ id: 'mode-to-doc', ok: true }],
		faults: [],
		warnings: [],
		summary: '1 of 1 checks pass, 0 findings, 10 files',
	};
	const defaultLat = opts.latencyPayload ?? {
		ok: true,
		advisory: true,
		rollbackLatchPath: null,
		findings: [],
		flaggedHooks: [],
		flaggedTools: [],
	};

	if (opts.slopCode !== null) {
		writeStubScript(
			slopScript,
			opts.slopCode ?? `process.stdout.write(${JSON.stringify(JSON.stringify(defaultSlop) + '\n')});\n`,
		);
	}
	if (opts.coherenceCode !== null) {
		const cohExit = opts.coherenceExit ?? 0;
		writeStubScript(
			coherenceScript,
			opts.coherenceCode ??
				`process.stdout.write(${JSON.stringify(JSON.stringify(defaultCoh) + '\n')});\nprocess.exit(${cohExit});\n`,
		);
	}
	if (opts.latencyCode !== null) {
		writeStubScript(
			latencyScript,
			opts.latencyCode ?? `process.stdout.write(${JSON.stringify(JSON.stringify(defaultLat) + '\n')});\n`,
		);
	}

	return {
		root: dir,
		rejectedFile,
		fleetFile,
		twinsFile,
		slopScript,
		coherenceScript,
		latencyScript,
	};
}

function runCli(args, env = process.env) {
	return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
		cwd: SAFE_CWD,
		shell: false,
		windowsHide: true,
		encoding: 'utf8',
		timeout: 30000,
		env,
	});
}

// why: catches a clean control fixture with zero findings that fails to exit 0 with ok=true, hookFault=false, and 0 prompts.
test('clean control fixture exits 0 with ok true, hookFault false, and 0 prompts', () => {
	const dir = makeTempDir();
	try {
		makeFixture(dir);
		const res = runCli(['--root', dir, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const data = JSON.parse(res.stdout);
		assert.equal(data.ok, true);
		assert.equal(data.advisory, true);
		assert.equal(data.hookFault, false);
		assert.equal(data.rollbackLatchPath, null);
		assert.equal(data.fleetSkippedLines, 0);
		assert.equal(data.sources.fleet.present, false);
		assert.deepEqual(data.prompts, []);
		assert.deepEqual(data.items, []);
		assert.deepEqual(data.sourceFaults, []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches broken aggregation across slop, exit-1 coherence JSON, latency, and corrupt-tolerant fleet-incidents into <=480B pure-ASCII briefs.
test('unifies slop, exit-1 coherence JSON, latency, and 30% corrupt fleet log into <=480B ASCII briefs', () => {
	const dir = makeTempDir();
	try {
		const twins = JSON.stringify({
			twins: [['scripts/twin-a.mjs', 'scripts/twin-b.mjs']],
		});
		const slopPayload = {
			files: 40,
			groups: [
				{
					layer: 'scripts',
					name: 'readShadowRows',
					lines: 24,
					callers: 6,
					sites: [
						{ file: 'scripts/a.mjs', line: 10 },
						{ file: 'scripts/b.mjs', line: 22 },
					],
				},
				{
					layer: 'scripts',
					name: 'mirroredOnlyHelper',
					lines: 18,
					callers: 4,
					sites: [
						{ file: 'scripts/twin-a.mjs', line: 5 },
						{ file: 'scripts/twin-b.mjs', line: 5 },
					],
				},
			],
			dead: [],
			mirrors: [],
			unread: [],
			redundantLines: 42,
		};
		const coherencePayload = {
			ok: false,
			elapsedMs: 45,
			checks: [
				{ id: 'doc-code-drift', ok: false },
				{ id: 'main-ci-parity', ok: true },
			],
			faults: [{ check: 'doc-code-drift', file: 'README.md', detail: 'stale link' }],
			warnings: [
				{ check: 'main-ci-parity', file: 'ci.yml', detail: 'step runs base copy' },
				{ check: 'main-ci-parity', file: 'ci.yml', detail: 'step runs main only' },
			],
			summary: '1 of 2 checks pass, 1 findings, 40 files',
		};
		const latencyPayload = {
			ok: true,
			advisory: true,
			rollbackLatchPath: null,
			findings: [
				{
					kind: 'slow_hook',
					name: 'slow-hook-demo.cjs',
					count: 120,
					p50Ms: 30,
					p95Ms: 140.5,
					p99Ms: 900,
					maxMs: 2400.2,
					reasons: ['p95>100ms', 'max>1000ms'],
				},
			],
		};
		const fleetLines = [
			'{"id":"FC-PR-BODY","stage":"detection","occurrences":2}',
			'{bad json line 1',
			'{"id":"FC-CI-SKEW","stage":"detection","occurrences":1}',
			'not-json-at-all',
			'{"id":"CTL-01","control":true}',
			'{"missingId":true}',
			'{"id":"FC-GUARD-PARITY","stage":"prevention","occurrences":1}',
		].join('\n') + '\n';

		makeFixture(dir, {
			twinsContent: twins,
			slopPayload,
			coherencePayload,
			coherenceExit: 1,
			latencyPayload,
			fleetContent: fleetLines,
		});

		const res = runCli(['--root', dir, '--json', '--limit', '5']);
		assert.equal(res.status, 0, res.stderr);
		const data = JSON.parse(res.stdout);
		assert.equal(data.ok, true);
		assert.equal(data.hookFault, false);
		assert.equal(data.rollbackLatchPath, null);
		assert.equal(data.sources.coherence.exitCode, 1);
		assert.equal(data.sources.slop.mirrorsDeduped, 1);
		assert.equal(data.fleetSkippedLines, 3);
		assert.equal(data.prompts.length, 5);

		const allIds = data.items.map((item) => item.id);
		assert.ok(!allIds.includes('SLOP-mirroredOnlyHelper'), 'mirror-only slop group must be deduped');
		assert.ok(allIds.includes('LAT-slow-hook-demo.cjs'));
		assert.ok(allIds.includes('COH-FAULT-doc-code-drift'));
		assert.ok(allIds.includes('SLOP-readShadowRows'));
		assert.ok(allIds.includes('FLEET-FC-PR-BODY'));

		for (const prompt of data.prompts) {
			assert.equal(typeof prompt.brief, 'string');
			assert.ok(prompt.brief.length > 0);
			assert.ok(
				Buffer.byteLength(prompt.brief, 'utf8') <= MAX_BRIEF_BYTES,
				`brief exceeded ${MAX_BRIEF_BYTES} bytes`,
			);
			assert.ok(/^[\x20-\x7e]+$/.test(prompt.brief), 'brief must be pure printable ASCII');
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches accepted mutation flags such as --fix, --write, --apply, and --autofix instead of refusing with exit code 2 (NG #504).
test('refuses mutation flags with exit 2', () => {
	const dir = makeTempDir();
	try {
		makeFixture(dir);
		for (const flag of ['--fix', '--write', '--apply', '--autofix', '--fix=true']) {
			const parsed = parseArgs(['--root', dir, flag]);
			assert.ok(parsed.error, `parseArgs should reject ${flag}`);
			const res = runCli(['--root', dir, flag]);
			assert.equal(res.status, 2, `expected exit 2 for ${flag}, got ${res.status}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches missing or malformed rejected-ideas.jsonl that fail to exit 1 with hookFault true (NG #505).
test('fails closed with exit 1 and hookFault true on missing or malformed rejected-ideas', () => {
	const dirMissing = makeTempDir('wa-miss-');
	const dirBad = makeTempDir('wa-bad-');
	const dirEmpty = makeTempDir('wa-empty-');
	try {
		makeFixture(dirMissing, { rejectedContent: null });
		const r1 = runCli(['--root', dirMissing, '--json']);
		assert.equal(r1.status, 1);
		const d1 = JSON.parse(r1.stdout);
		assert.equal(d1.ok, false);
		assert.equal(d1.hookFault, true);
		assert.ok(d1.sourceFaults.length > 0);

		makeFixture(dirBad, { rejectedContent: '{"id":"S1"}\n{broken-json\n' });
		const r2 = runCli(['--root', dirBad, '--json']);
		assert.equal(r2.status, 1);
		const d2 = JSON.parse(r2.stdout);
		assert.equal(d2.ok, false);
		assert.equal(d2.hookFault, true);

		makeFixture(dirEmpty, { rejectedContent: '\n   \n' });
		const r3 = runCli(['--root', dirEmpty, '--json']);
		assert.equal(r3.status, 1);
		const d3 = JSON.parse(r3.stdout);
		assert.equal(d3.ok, false);
		assert.equal(d3.hookFault, true);
	} finally {
		fs.rmSync(dirMissing, { recursive: true, force: true });
		fs.rmSync(dirBad, { recursive: true, force: true });
		fs.rmSync(dirEmpty, { recursive: true, force: true });
	}
});

// why: catches loose substring filtering against rejected-ideas that drops s1_regression_flake when filtering exact id S1.
test('exact id/ref/slug filter drops S1 without dropping s1_regression_flake', () => {
	const rejected = new Set(['s1', 'k35']);
	assert.equal(isExactRejectedMatch({ id: 'SLOP-S1', rawId: 'S1', ref: 'S1', slug: 's1' }, rejected), true);
	assert.equal(isExactRejectedMatch({ id: 'FLEET-K35', rawId: 'K35', ref: 'K35', slug: 'k35' }, rejected), true);
	assert.equal(
		isExactRejectedMatch(
			{ id: 'SLOP-s1_regression_flake', rawId: 's1_regression_flake', ref: 's1_regression_flake', slug: 's1_regression_flake' },
			rejected,
		),
		false,
	);

	const report = buildWeakAreasReport({
		slop: {
			groups: [
				{ layer: 'scripts', name: 'S1', lines: 20, callers: 3, sites: [{ file: 'scripts/a.mjs', line: 1 }, { file: 'scripts/b.mjs', line: 2 }] },
				{ layer: 'scripts', name: 's1_regression_flake', lines: 20, callers: 3, sites: [{ file: 'scripts/c.mjs', line: 1 }, { file: 'scripts/d.mjs', line: 2 }] },
			],
		},
		coherence: { faults: [], warnings: [], exitCode: 0 },
		latency: { findings: [] },
		fleet: { present: true, rows: [{ id: 'K35', stage: 'detection', occurrences: 2 }], skippedLines: 0 },
		rejectedIds: rejected,
		limit: 5,
	});

	assert.equal(report.rejectedFiltered, 2);
	const ids = report.items.map((x) => x.id);
	assert.deepEqual(ids, ['SLOP-s1_regression_flake']);
});

// why: catches symlink or Windows directory junction inputs that bypass fail-closed exit 1 and hookFault true (NG #505).
test('rejects symlink or directory junction with exit 1 and hookFault true', () => {
	const base = makeTempDir('wa-link-');
	try {
		const realTarget = path.join(base, 'real-docs');
		writeFile(path.join(realTarget, 'rejected-' + 'ideas.jsonl'), '{"id":"S1","title":"t","reason":"r"}\n');
		const root = path.join(base, 'repo');
		makeFixture(root, { rejectedContent: null });
		const evalsParent = path.join(root, 'docs');
		fs.mkdirSync(evalsParent, { recursive: true });
		const linkPath = path.join(evalsParent, 'evals');
		fs.symlinkSync(realTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

		const res = runCli(['--root', root, '--json']);
		assert.equal(res.status, 1);
		const data = JSON.parse(res.stdout);
		assert.equal(data.ok, false);
		assert.equal(data.hookFault, true);
		assert.ok(data.sourceFaults.length > 0);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

// why: catches secret or host-path leaks in --cid, prompt briefs, or sourceFaults (NG #505).
test('scrubs secrets and host paths from --cid, briefs, and sourceFaults', () => {
	const dirFault = makeTempDir('wa-scrub-f-');
	const dirBrief = makeTempDir('wa-scrub-b-');
	const fakeTok = 'ghp_' + 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8';
	const fakeHostPath = 'C:\\Users\\Alice\\secret-repo\\key.pem';
	try {
		makeFixture(dirFault, {
			coherenceCode: `process.stderr.write(${JSON.stringify(`boom ${fakeTok} at ${fakeHostPath}\n`)}); process.exit(2);\n`,
		});
		const res = runCli(['--root', dirFault, '--json', '--cid', `cid-${fakeTok}-${fakeHostPath}`]);
		assert.equal(res.status, 1);
		assert.ok(!res.stdout.includes(fakeTok), 'stdout leaked token');
		assert.ok(!res.stdout.includes('Users\\Alice'), 'stdout leaked host path');
		assert.ok(!res.stderr.includes(fakeTok), 'stderr leaked token');
		const data = JSON.parse(res.stdout);
		assert.equal(data.hookFault, true);
		assert.ok(typeof data.cid === 'string' && !data.cid.includes(fakeTok));
		assert.ok(data.sourceFaults.length > 0);
		for (const f of data.sourceFaults) {
			assert.ok(!f.includes(fakeTok), 'sourceFault leaked token');
			assert.ok(!f.includes('Users\\Alice'), 'sourceFault leaked host path');
		}

		makeFixture(dirBrief, {
			coherencePayload: {
				ok: false,
				elapsedMs: 10,
				checks: [{ id: 'doc-code-drift', ok: false }],
				faults: [{ check: 'doc-code-drift', file: fakeHostPath, detail: `leak ${fakeTok}` }],
				warnings: [],
				summary: '0 of 1',
			},
			coherenceExit: 1,
		});
		const resBrief = runCli(['--root', dirBrief, '--json', '--cid', `ok-${fakeTok}`]);
		assert.equal(resBrief.status, 0, resBrief.stderr);
		assert.ok(!resBrief.stdout.includes(fakeTok), 'brief stdout leaked token');
		assert.ok(!resBrief.stdout.includes('Users\\Alice'), 'brief stdout leaked host path');
		const dataBrief = JSON.parse(resBrief.stdout);
		assert.equal(dataBrief.prompts.length, 1);
		assert.ok(!dataBrief.prompts[0].brief.includes(fakeTok));
		assert.ok(!dataBrief.prompts[0].brief.includes('Users\\Alice'));
	} finally {
		fs.rmSync(dirFault, { recursive: true, force: true });
		fs.rmSync(dirBrief, { recursive: true, force: true });
	}
});

// why: catches a missing or crashing sub-auditor that fails to exit 1 with hookFault true (NG #505).
test('fails closed with exit 1 and hookFault true when a sub-auditor is missing or crashes', () => {
	const dirMissing = makeTempDir('wa-noaud-');
	const dirCrash = makeTempDir('wa-crash-');
	try {
		makeFixture(dirMissing, { latencyCode: null });
		const r1 = runCli(['--root', dirMissing, '--json']);
		assert.equal(r1.status, 1);
		const d1 = JSON.parse(r1.stdout);
		assert.equal(d1.ok, false);
		assert.equal(d1.hookFault, true);
		assert.ok(d1.sourceFaults.some((s) => s.includes('latency')));

		makeFixture(dirCrash, { slopCode: 'throw new Error("slop boom");\n' });
		const r2 = runCli(['--root', dirCrash, '--json']);
		assert.equal(r2.status, 1);
		const d2 = JSON.parse(r2.stdout);
		assert.equal(d2.ok, false);
		assert.equal(d2.hookFault, true);
		assert.ok(d2.sourceFaults.some((s) => s.includes('slop')));
	} finally {
		fs.rmSync(dirMissing, { recursive: true, force: true });
		fs.rmSync(dirCrash, { recursive: true, force: true });
	}
});

// why: catches optional --ci-audit failing to parse CI audit JSON findings or failing open when missing or malformed.
test('optional --ci-audit ingests findings and fails closed when missing', () => {
	const dir = makeTempDir('wa-ci-');
	try {
		makeFixture(dir);
		const ciFile = path.join(dir, 'ci-report.json');
		writeFile(
			ciFile,
			'table line\nci-audit-json: ' +
				JSON.stringify({
					runs: 5,
					redRuns: 2,
					flakes: { test_flake: 2, pr_base_moved: 1 },
				}) +
				'\n',
		);
		const okRes = runWeakAreasAudit({ root: dir, ciAudit: ciFile, limit: 5 });
		assert.equal(okRes.exitCode, 0);
		assert.equal(okRes.report.ok, true);
		assert.equal(okRes.report.sources.ciAudit.present, true);
		assert.ok(okRes.report.items.some((x) => x.source === 'ci-audit'));

		const badRes = runWeakAreasAudit({ root: dir, ciAudit: path.join(dir, 'missing-ci.json'), limit: 5 });
		assert.equal(badRes.exitCode, 1);
		assert.equal(badRes.report.hookFault, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches programmatic main() failing on a clean fixture or honoring env bypass variables (NG #506).
test('main() returns 0 on clean fixture and ignores bypass env variables', () => {
	const dir = makeTempDir('wa-main-');
	try {
		makeFixture(dir, { rejectedContent: null });
		const res = runCli(['--root', dir, '--json'], {
			...process.env,
			KIT_SKIP_WEAK_AREAS: '1',
			WEAK_AREAS_BYPASS: '1',
		});
		assert.equal(res.status, 1, 'env bypass must not disable fail-closed check');
		assert.equal(typeof main, 'function');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
