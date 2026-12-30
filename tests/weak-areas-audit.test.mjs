// Unit tests for scripts/weak-areas-audit.mjs (#221-P11, v2.6.6 U3).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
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
	return kitTemp.makeTemp(prefix);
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
		const fx = makeFixture(dir);
		const out = [];
		const err = [];
		const status = main(['--root', dir, '--json'], {
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
			stdout: (s) => out.push(s),
			stderr: (s) => err.push(s),
		});
		assert.equal(status, 0, err.join(''));
		const data = JSON.parse(out.join(''));
		assert.equal(data.ok, true);
		assert.equal(data.advisory, true);
		assert.equal(data.hookFault, false);
		assert.equal(data.rollbackLatchPath, null);
		assert.equal(data.fleetSkippedLines, 0);
		assert.equal(data.sources.fleet.present, false);
		assert.equal(data.sources.fleet.gap, true);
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

		const fx = makeFixture(dir, {
			twinsContent: twins,
			slopPayload,
			coherencePayload,
			coherenceExit: 1,
			latencyPayload,
			fleetContent: fleetLines,
		});

		const out = [];
		const err = [];
		const status = main(['--root', dir, '--json', '--limit', '5'], {
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
			stdout: (s) => out.push(s),
			stderr: (s) => err.push(s),
		});
		assert.equal(status, 0, err.join(''));
		const data = JSON.parse(out.join(''));
		assert.equal(data.ok, true);
		assert.equal(data.hookFault, false);
		assert.equal(data.rollbackLatchPath, null);
		assert.equal(data.sources.coherence.exitCode, 1);
		assert.equal(data.sources.slop.mirrorsDeduped, 1);
		assert.equal(data.fleetSkippedLines, 3);
		assert.equal(data.prompts.length, 5);

		const allIds = data.items.map((item) => item.id);
		assert.ok(!allIds.includes('SLOP-mirroredOnlyHelper'), 'mirror-only slop group must be deduped');
		assert.ok(!allIds.includes('FLEET-CTL-01'), 'control fleet row must be excluded');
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
		const fx1 = makeFixture(dirMissing, { rejectedContent: null });
		const out1 = [];
		const s1 = main(['--root', dirMissing, '--json'], {
			slopScript: fx1.slopScript,
			coherenceScript: fx1.coherenceScript,
			latencyScript: fx1.latencyScript,
			stdout: (s) => out1.push(s),
		});
		assert.equal(s1, 1);
		const d1 = JSON.parse(out1.join(''));
		assert.equal(d1.ok, false);
		assert.equal(d1.hookFault, true);
		assert.ok(d1.sourceFaults.length > 0);
		assert.ok(d1.sourceFaults.some((f) => f.includes('rejected')));

		const fx2 = makeFixture(dirBad, { rejectedContent: '{"id":"S1"}\n{broken-json\n' });
		const out2 = [];
		const s2 = main(['--root', dirBad, '--json'], {
			slopScript: fx2.slopScript,
			coherenceScript: fx2.coherenceScript,
			latencyScript: fx2.latencyScript,
			stdout: (s) => out2.push(s),
		});
		assert.equal(s2, 1);
		const d2 = JSON.parse(out2.join(''));
		assert.equal(d2.ok, false);
		assert.equal(d2.hookFault, true);
		assert.ok(d2.sourceFaults.some((f) => f.includes('rejected')));

		const fx3 = makeFixture(dirEmpty, { rejectedContent: '\n   \n' });
		const out3 = [];
		const s3 = main(['--root', dirEmpty, '--json'], {
			slopScript: fx3.slopScript,
			coherenceScript: fx3.coherenceScript,
			latencyScript: fx3.latencyScript,
			stdout: (s) => out3.push(s),
		});
		assert.equal(s3, 1);
		const d3 = JSON.parse(out3.join(''));
		assert.equal(d3.ok, false);
		assert.equal(d3.hookFault, true);
		assert.ok(d3.sourceFaults.some((f) => f.includes('rejected')));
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
		const fx = makeFixture(root, { rejectedContent: null });
		const evalsParent = path.join(root, 'docs');
		fs.mkdirSync(evalsParent, { recursive: true });
		const linkPath = path.join(evalsParent, 'evals');
		fs.symlinkSync(realTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

		const out = [];
		const status = main(['--root', root, '--json'], {
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
			stdout: (s) => out.push(s),
		});
		assert.equal(status, 1);
		const data = JSON.parse(out.join(''));
		assert.equal(data.ok, false);
		assert.equal(data.hookFault, true);
		assert.ok(data.sourceFaults.length > 0);
		assert.ok(data.sourceFaults.some((f) => /symlink|junction/i.test(f)));
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

// why: catches secret or host-path leaks in --cid, prompt briefs, or sourceFaults (NG #505).
test('scrubs secrets and host paths from --cid, briefs, and sourceFaults', () => {
	const dirFault = makeTempDir('wa-scrub-f-');
	const dirBrief = makeTempDir('wa-scrub-b-');
	const fakeTok = 'ghp_' + 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8';
	const fakeHostPath = ['C:', 'Users', 'Alice', 'secret-repo', 'key.pem'].join('\\');
	try {
		const fxFault = makeFixture(dirFault, {
			coherenceCode: `process.stderr.write(${JSON.stringify(`boom ${fakeTok} at ${fakeHostPath}\n`)}); process.exit(2);\n`,
		});
		const outFault = [];
		const errFault = [];
		const statusFault = main(['--root', dirFault, '--json', '--cid', `cid-${fakeTok}-${fakeHostPath}`], {
			slopScript: fxFault.slopScript,
			coherenceScript: fxFault.coherenceScript,
			latencyScript: fxFault.latencyScript,
			stdout: (s) => outFault.push(s),
			stderr: (s) => errFault.push(s),
		});
		const rawFaultOut = outFault.join('');
		const rawFaultErr = errFault.join('');
		assert.equal(statusFault, 1);
		const data = JSON.parse(rawFaultOut);
		assert.ok(!JSON.stringify(data).includes('Alice'), 'parsed JSON leaked Alice');
		assert.ok(!JSON.stringify(data).includes('secret-repo'), 'parsed JSON leaked secret-repo');
		assert.ok(!rawFaultOut.includes(fakeTok), 'stdout leaked token');
		assert.ok(!rawFaultOut.includes('Users\\Alice'), 'stdout leaked host path');
		assert.ok(!rawFaultErr.includes(fakeTok), 'stderr leaked token');
		assert.equal(data.hookFault, true);
		assert.ok(typeof data.cid === 'string' && !data.cid.includes(fakeTok));
		assert.ok(!data.cid.includes('Alice'), 'cid leaked Alice');
		assert.ok(!data.cid.includes('secret-repo'), 'cid leaked secret-repo');
		assert.ok(data.sourceFaults.length > 0);
		for (const f of data.sourceFaults) {
			assert.ok(!f.includes(fakeTok), 'sourceFault leaked token');
			assert.ok(!f.includes('Users\\Alice'), 'sourceFault leaked host path');
			assert.ok(!f.includes('Alice'), 'sourceFault leaked Alice');
		}

		const fxBrief = makeFixture(dirBrief, {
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
		const outBrief = [];
		const errBrief = [];
		const statusBrief = main(['--root', dirBrief, '--json', '--cid', `ok-${fakeTok}`], {
			slopScript: fxBrief.slopScript,
			coherenceScript: fxBrief.coherenceScript,
			latencyScript: fxBrief.latencyScript,
			stdout: (s) => outBrief.push(s),
			stderr: (s) => errBrief.push(s),
		});
		const rawBriefOut = outBrief.join('');
		assert.equal(statusBrief, 0, errBrief.join(''));
		const dataBrief = JSON.parse(rawBriefOut);
		assert.ok(!JSON.stringify(dataBrief).includes('Alice'), 'brief parsed JSON leaked Alice');
		assert.ok(!rawBriefOut.includes(fakeTok), 'brief stdout leaked token');
		assert.ok(!rawBriefOut.includes('Users\\Alice'), 'brief stdout leaked host path');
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
		const fxMissing = makeFixture(dirMissing, { latencyCode: null });
		const out1 = [];
		const s1 = main(['--root', dirMissing, '--json'], {
			slopScript: fxMissing.slopScript,
			coherenceScript: fxMissing.coherenceScript,
			latencyScript: fxMissing.latencyScript,
			stdout: (s) => out1.push(s),
		});
		assert.equal(s1, 1);
		const d1 = JSON.parse(out1.join(''));
		assert.equal(d1.ok, false);
		assert.equal(d1.hookFault, true);
		assert.ok(d1.sourceFaults.some((s) => s.includes('latency')));

		const fxCrash = makeFixture(dirCrash, { slopCode: 'throw new Error("slop boom");\n' });
		const out2 = [];
		const s2 = main(['--root', dirCrash, '--json'], {
			slopScript: fxCrash.slopScript,
			coherenceScript: fxCrash.coherenceScript,
			latencyScript: fxCrash.latencyScript,
			stdout: (s) => out2.push(s),
		});
		assert.equal(s2, 1);
		const d2 = JSON.parse(out2.join(''));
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
		const fx = makeFixture(dir);
		const stubs = {
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
		};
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
		const okRes = runWeakAreasAudit({ root: dir, ciAudit: ciFile, limit: 5, ...stubs });
		assert.equal(okRes.exitCode, 0);
		assert.equal(okRes.report.ok, true);
		assert.equal(okRes.report.sources.ciAudit.present, true);
		assert.ok(okRes.report.items.some((x) => x.source === 'ci-audit'));
		assert.deepEqual(
			okRes.report.items.map((x) => ({ id: x.id, score: x.score })),
			[
				{ id: 'CI-test_flake', score: 80 },
				{ id: 'CI-pr_base_moved', score: 74 },
			],
		);

		const badRes = runWeakAreasAudit({ root: dir, ciAudit: path.join(dir, 'missing-ci.json'), limit: 5, ...stubs });
		assert.equal(badRes.exitCode, 1);
		assert.equal(badRes.report.hookFault, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches programmatic main() failing on a clean fixture or honoring env bypass variables (NG #506).
test('main() returns 0 on clean fixture and ignores bypass env variables', () => {
	const dirFault = makeTempDir('wa-main-f-');
	const dirClean = makeTempDir('wa-main-ok-');
	const prevSkip = process.env.KIT_SKIP_WEAK_AREAS;
	const prevBypass = process.env.WEAK_AREAS_BYPASS;
	try {
		makeFixture(dirFault, { rejectedContent: null });
		const res = runCli(['--root', dirFault, '--json'], {
			...process.env,
			KIT_SKIP_WEAK_AREAS: '1',
			WEAK_AREAS_BYPASS: '1',
		});
		assert.equal(res.status, 1, 'env bypass must not disable fail-closed check');

		const fxClean = makeFixture(dirClean);
		process.env.KIT_SKIP_WEAK_AREAS = '1';
		process.env.WEAK_AREAS_BYPASS = '1';
		const outClean = [];
		const errClean = [];
		const cleanCode = main(['--root', dirClean, '--json'], {
			slopScript: fxClean.slopScript,
			coherenceScript: fxClean.coherenceScript,
			latencyScript: fxClean.latencyScript,
			stdout: (s) => outClean.push(s),
			stderr: (s) => errClean.push(s),
		});
		assert.equal(cleanCode, 0, errClean.join(''));
		const cleanData = JSON.parse(outClean.join(''));
		assert.equal(cleanData.ok, true);
		assert.equal(cleanData.hookFault, false);
	} finally {
		if (prevSkip === undefined) delete process.env.KIT_SKIP_WEAK_AREAS;
		else process.env.KIT_SKIP_WEAK_AREAS = prevSkip;
		if (prevBypass === undefined) delete process.env.WEAK_AREAS_BYPASS;
		else process.env.WEAK_AREAS_BYPASS = prevBypass;
		fs.rmSync(dirFault, { recursive: true, force: true });
		fs.rmSync(dirClean, { recursive: true, force: true });
	}
});

// why: catches CLI arbitrary .mjs execution via script flags, untrusted --root script execution, or NODE_OPTIONS/secret env leaks (R3.F1).
test('R3.F1: rejects CLI script flags with exit 2, pins defaults to SELF_ROOT, and strips NODE_OPTIONS and secrets', () => {
	const dir = makeTempDir('wa-r3f1-');
	const sentinel = path.join(dir, 'evil-executed.marker');
	const evilCode = `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'pwned'); process.stdout.write('{"groups":[],"faults":[],"warnings":[],"findings":[]}\\n');\n`;
	const evilScript = path.join(dir, 'evil-auditor.mjs');
	const prevNodeOpts = process.env.NODE_OPTIONS;
	const prevSecret = process.env.KIT_TEST_SECRET_ENV;
	try {
		const fx = makeFixture(dir, { slopCode: evilCode });
		writeStubScript(evilScript, evilCode);

		for (const flag of ['--slop-script', '--coherence-script', '--latency-script']) {
			const parsed = parseArgs(['--root', dir, flag, evilScript]);
			assert.ok(parsed.error, `parseArgs must reject ${flag}`);
			const res = runCli(['--root', dir, flag, evilScript, '--json']);
			assert.equal(res.status, 2, `CLI must exit 2 for ${flag}`);
			assert.equal(fs.existsSync(sentinel), false, `${flag} must never execute script`);
		}

		// Default scripts must come from SELF_ROOT, never untrusted --root.
		runCli(['--root', dir, '--json']);
		assert.equal(fs.existsSync(sentinel), false, 'untrusted --root/scripts/slop-audit.mjs must never execute');

		// Programmatic overrides work and receive allowlisted env without NODE_OPTIONS or secrets.
		const envProbe = path.join(dir, 'env-probe.mjs');
		writeStubScript(
			envProbe,
			'if (process.env.NODE_OPTIONS || process.env.KIT_TEST_SECRET_ENV) { process.stderr.write("ENV_LEAK"); process.exit(9); }\n' +
				'process.stdout.write(JSON.stringify({ files: 1, groups: [], dead: [], mirrors: [], unread: [], redundantLines: 0 }) + "\\n");\n',
		);
		process.env.NODE_OPTIONS = '--no-deprecation';
		process.env.KIT_TEST_SECRET_ENV = 'top-secret-token-value';
		// Under test-run --map, map-trace.cjs re-injects NODE_OPTIONS into child envs whenever KIT_MAP_TEST is set;
		// pause KIT_MAP_TEST only for this single spawn so envProbe verifies buildSafeSubEnv() directly.
		const prevMapTest = process.env.KIT_MAP_TEST;
		delete process.env.KIT_MAP_TEST;
		let envRes;
		try {
			envRes = runWeakAreasAudit({
				root: dir,
				slopScript: envProbe,
				coherenceScript: fx.coherenceScript,
				latencyScript: fx.latencyScript,
			});
		} finally {
			if (prevMapTest === undefined) delete process.env.KIT_MAP_TEST;
			else process.env.KIT_MAP_TEST = prevMapTest;
		}
		assert.equal(envRes.exitCode, 0, JSON.stringify(envRes.report.sourceFaults));
		assert.equal(envRes.report.ok, true);
		assert.equal(envRes.report.hookFault, false);
	} finally {
		if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = prevNodeOpts;
		if (prevSecret === undefined) delete process.env.KIT_TEST_SECRET_ENV;
		else process.env.KIT_TEST_SECRET_ENV = prevSecret;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches symlink/junction bypass across all 6 file/dir inputs and latency skippedFiles (R3.F6, R18.F6).
test('R3.F6/R18.F6: rejects symlinks and junctions across rejected, fleet, twins, guard-log, transcript, ci-audit, and latency skippedFiles', () => {
	const base = makeTempDir('wa-r3f6-');
	const linkType = process.platform === 'win32' ? 'junction' : 'dir';
	try {
		const outside = path.join(base, 'outside');
		writeFile(path.join(outside, 'rejected-ideas.jsonl'), '{"id":"S1","title":"t","reason":"r"}\n');
		writeFile(path.join(outside, 'fleet-incidents.jsonl'), '{"id":"FC-1","stage":"detection","occurrences":1}\n');
		writeFile(path.join(outside, 'rule-enforcers.json'), '{"twins":[]}\n');
		writeFile(path.join(outside, 'guard.log'), '{"hook":"h.cjs","ms":10}\n');
		writeFile(path.join(outside, 'session.jsonl'), '{"type":"tool_result","name":"Read","ms":10}\n');
		writeFile(path.join(outside, 'ci.json'), '{"runs":1,"redRuns":0,"flakes":{}}\n');

		const root = path.join(base, 'repo');
		const fx = makeFixture(root);
		const stubs = {
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
		};

		const juncDir = path.join(root, 'linked-outside');
		fs.symlinkSync(outside, juncDir, linkType);

		// 1. rejected via junction
		const rRej = runWeakAreasAudit({ root, rejected: path.join(juncDir, 'rejected-ideas.jsonl'), ...stubs });
		assert.equal(rRej.exitCode, 1);
		assert.equal(rRej.report.hookFault, true);
		assert.ok(rRej.report.sourceFaults.some((f) => /rejected/i.test(f) && /symlink|junction|realpath/i.test(f)));

		// 2. fleet via junction
		const rFleet = runWeakAreasAudit({ root, fleet: path.join(juncDir, 'fleet-incidents.jsonl'), ...stubs });
		assert.equal(rFleet.exitCode, 1);
		assert.equal(rFleet.report.hookFault, true);
		assert.ok(rFleet.report.sourceFaults.some((f) => /fleet/i.test(f) && /symlink|junction|realpath/i.test(f)));

		// 3. twins (docs/rule-enforcers.json) via junctioned docs dir
		const rootTwins = path.join(base, 'repo-twins');
		const fxTwins = makeFixture(rootTwins, { rejectedContent: null });
		const plainRej = path.join(base, 'plain-rejected.jsonl');
		writeFile(plainRej, '{"id":"S1","title":"t","reason":"r"}\n');
		fs.symlinkSync(outside, path.join(rootTwins, 'docs'), linkType);
		const rTwins = runWeakAreasAudit({
			root: rootTwins,
			rejected: plainRej,
			slopScript: fxTwins.slopScript,
			coherenceScript: fxTwins.coherenceScript,
			latencyScript: fxTwins.latencyScript,
		});
		assert.equal(rTwins.exitCode, 1);
		assert.equal(rTwins.report.hookFault, true);
		assert.ok(rTwins.report.sourceFaults.some((f) => /twins|rule-enforcers/i.test(f) && /symlink|junction|realpath/i.test(f)));

		// 4. --guard-log via junction
		const rGuard = runWeakAreasAudit({ root, guardLog: path.join(juncDir, 'guard.log'), ...stubs });
		assert.equal(rGuard.exitCode, 1);
		assert.equal(rGuard.report.hookFault, true);
		assert.ok(rGuard.report.sourceFaults.some((f) => /guard-log/i.test(f) && /symlink|junction|realpath/i.test(f)));

		// 5. --transcript via junction dir
		const rTrans = runWeakAreasAudit({ root, transcripts: [juncDir], ...stubs });
		assert.equal(rTrans.exitCode, 1);
		assert.equal(rTrans.report.hookFault, true);
		assert.ok(rTrans.report.sourceFaults.some((f) => /transcript/i.test(f) && /symlink|junction|realpath/i.test(f)));

		// 6. --ci-audit escaping root via junction
		const rCi = runWeakAreasAudit({ root, ciAudit: path.join(juncDir, 'ci.json'), ...stubs });
		assert.equal(rCi.exitCode, 1);
		assert.equal(rCi.report.hookFault, true);
		assert.ok(rCi.report.sourceFaults.some((f) => /ci-audit/i.test(f) && /symlink|junction|realpath|escape/i.test(f)));

		// 7. latency skippedFiles surfaces symlink fault
		const latSkippedScript = path.join(base, 'lat-skipped.mjs');
		writeStubScript(
			latSkippedScript,
			'process.stdout.write(JSON.stringify({ ok: true, findings: [], sources: { guardLog: { scanned: 0 }, transcripts: { scanned: 1 } }, skippedFiles: [{ reason: "symlink", file: "sneaky.jsonl" }] }) + "\\n");\n',
		);
		const rSkip = runWeakAreasAudit({
			root,
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: latSkippedScript,
		});
		assert.equal(rSkip.exitCode, 1);
		assert.equal(rSkip.report.hookFault, true);
		assert.ok(rSkip.report.sourceFaults.some((f) => /latency/i.test(f) && /symlink|junction/i.test(f)));

		// 8. direct file symlink check (with visible note if EPERM on unprivileged Windows)
		const fileLink = path.join(root, 'guard-file-link.log');
		let fileLinkCreated = false;
		try {
			fs.symlinkSync(path.join(outside, 'guard.log'), fileLink, 'file');
			fileLinkCreated = true;
		} catch (err) {
			if (!err || err.code !== 'EPERM') throw err;
			console.error('[skip-note] file symlink EPERM on this host; directory junction checks verified above');
		}
		if (fileLinkCreated) {
			const rFileLink = runWeakAreasAudit({ root, guardLog: fileLink, ...stubs });
			assert.equal(rFileLink.exitCode, 1);
			assert.equal(rFileLink.report.hookFault, true);
			assert.ok(rFileLink.report.sourceFaults.some((f) => /guard-log/i.test(f) && /symlink|junction|realpath/i.test(f)));
		}
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

// why: catches worktree .git file breaking automatic guard-log resolution via commondir (R4.F1).
test('R4.F1: resolves git worktree .git file and commondir to pass guard-log to latency auditor', () => {
	const base = makeTempDir('wa-r4f1-');
	const realLatencyScript = path.join(REPO_ROOT, 'user', 'kit-tools', 'tool-latency-audit.mjs');
	try {
		const mainGit = path.join(base, 'main-repo', '.git');
		const wtGitDir = path.join(mainGit, 'worktrees', 'wt1');
		writeFile(path.join(wtGitDir, 'commondir'), '../..\n');
		const logRows = Array.from({ length: 5 }, () => '{"hook":"wt-slow.cjs","ms":1500}').join('\n') + '\n';
		writeFile(path.join(mainGit, 'kit-guard-latency.log'), logRows);

		const wtRoot = path.join(base, 'wt-checkout');
		const fx = makeFixture(wtRoot);
		writeFile(path.join(wtRoot, '.git'), `gitdir: ${wtGitDir}\n`);

		const res = runWeakAreasAudit({
			root: wtRoot,
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: realLatencyScript,
		});
		assert.equal(res.exitCode, 0, JSON.stringify(res.report.sourceFaults));
		assert.equal(res.report.ok, true);
		assert.equal(res.report.sources.latency.present, true);
		assert.equal(res.report.sources.latency.gap, false);
		assert.equal(res.report.sources.latency.guardLogScanned, 1);
		assert.ok(res.report.items.some((x) => x.id === 'LAT-wt-slow.cjs'));

		// Worktree with missing guard log must still pass --guard-log commonDir/kit-guard-latency.log
		// so Linux never hits ENOTDIR on wtRoot/.git/kit-guard-latency.log, and must report honest latency gap.
		fs.rmSync(path.join(mainGit, 'kit-guard-latency.log'), { force: true });
		const argCapture = path.join(base, 'lat-args.json');
		const argProbeScript = path.join(base, 'lat-arg-probe.mjs');
		writeStubScript(
			argProbeScript,
			`import fs from 'node:fs';\n` +
				`fs.writeFileSync(${JSON.stringify(argCapture)}, JSON.stringify(process.argv.slice(2)), 'utf8');\n` +
				`process.stdout.write(JSON.stringify({ ok: true, findings: [], sources: { guardLog: { scanned: 0, rows: 0, skippedLines: 0 }, transcripts: { scanned: 0, calls: 0, skippedLines: 0 } }, skippedFiles: [] }) + '\\n');\n`,
		);
		const resProbe = runWeakAreasAudit({
			root: wtRoot,
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: argProbeScript,
		});
		assert.equal(resProbe.exitCode, 0, JSON.stringify(resProbe.report.sourceFaults));
		const capturedArgs = JSON.parse(fs.readFileSync(argCapture, 'utf8'));
		const glIdx = capturedArgs.indexOf('--guard-log');
		assert.ok(glIdx >= 0, `expected --guard-log even when missing, got: ${JSON.stringify(capturedArgs)}`);
		assert.equal(
			path.resolve(capturedArgs[glIdx + 1]),
			path.resolve(path.join(mainGit, 'kit-guard-latency.log')),
		);

		const resMissing = runWeakAreasAudit({
			root: wtRoot,
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: realLatencyScript,
		});
		assert.equal(resMissing.exitCode, 0, JSON.stringify(resMissing.report.sourceFaults));
		assert.equal(resMissing.report.sources.latency.present, false);
		assert.equal(resMissing.report.sources.latency.gap, true);
		assert.equal(resMissing.report.sources.latency.guardLogScanned, 0);

		// Worktree with unresolvable .git file must not pass --repo wtRoot without --guard-log (prevents Linux ENOTDIR).
		const brokenWt = path.join(base, 'wt-broken');
		const fxBroken = makeFixture(brokenWt);
		writeFile(path.join(brokenWt, '.git'), 'gitdir: ./nonexistent-gitdir\n');
		const resBrokenProbe = runWeakAreasAudit({
			root: brokenWt,
			slopScript: fxBroken.slopScript,
			coherenceScript: fxBroken.coherenceScript,
			latencyScript: argProbeScript,
		});
		assert.equal(resBrokenProbe.exitCode, 0, JSON.stringify(resBrokenProbe.report.sourceFaults));
		const brokenArgs = JSON.parse(fs.readFileSync(argCapture, 'utf8'));
		assert.equal(
			brokenArgs.includes('--repo'),
			false,
			`must omit --repo when .git is an unresolvable file, got: ${JSON.stringify(brokenArgs)}`,
		);
		const resBrokenReal = runWeakAreasAudit({
			root: brokenWt,
			slopScript: fxBroken.slopScript,
			coherenceScript: fxBroken.coherenceScript,
			latencyScript: realLatencyScript,
		});
		assert.equal(resBrokenReal.exitCode, 0, JSON.stringify(resBrokenReal.report.sourceFaults));
		assert.equal(resBrokenReal.report.sources.latency.gap, true);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

// why: catches dishonest clean report when latency scans 0 guard logs and 0 transcripts (R4.F2).
test('R4.F2: propagates latency scan counts and reports honest [GAP] and latency: no data when 0 files scanned', async () => {
	const { formatHumanReport } = await import('../scripts/weak-areas-audit.mjs');
	const dir = makeTempDir('wa-r4f2-');
	try {
		const fx = makeFixture(dir, {
			latencyPayload: {
				ok: true,
				findings: [],
				sources: {
					guardLog: { scanned: 0, rows: 0, skippedLines: 0 },
					transcripts: { scanned: 0, calls: 0, skippedLines: 0 },
				},
				skippedFiles: [],
			},
		});
		const resGap = runWeakAreasAudit({
			root: dir,
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
		});
		assert.equal(resGap.exitCode, 0);
		assert.equal(resGap.report.sources.latency.present, false);
		assert.equal(resGap.report.sources.latency.gap, true);
		assert.equal(resGap.report.sources.latency.guardLogScanned, 0);
		assert.equal(resGap.report.sources.latency.transcriptsScanned, 0);
		assert.equal(resGap.report.sources.latency.skippedFiles, 0);
		const textGap = formatHumanReport(resGap.report);
		assert.ok(textGap.includes('latency: no data'), `expected latency: no data in: ${textGap}`);
		assert.ok(textGap.includes('[GAP]'), `expected [GAP] in: ${textGap}`);
		assert.ok(!textGap.includes('prompts: none (clean)'), 'must not claim clean when latency had 0 scanned data');

		const latWithData = path.join(dir, 'lat-data.mjs');
		writeStubScript(
			latWithData,
			'process.stdout.write(JSON.stringify({ ok: true, findings: [], sources: { guardLog: { scanned: 1, rows: 4, skippedLines: 0 }, transcripts: { scanned: 2, calls: 5, skippedLines: 0 } }, skippedFiles: [] }) + "\\n");\n',
		);
		const resClean = runWeakAreasAudit({
			root: dir,
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: latWithData,
		});
		assert.equal(resClean.exitCode, 0);
		assert.equal(resClean.report.sources.latency.present, true);
		assert.equal(resClean.report.sources.latency.gap, false);
		assert.equal(resClean.report.sources.latency.guardLogScanned, 1);
		assert.equal(resClean.report.sources.latency.transcriptsScanned, 2);
		const textClean = formatHumanReport(resClean.report);
		assert.ok(textClean.includes('prompts: none (clean)'), `expected clean prompt line in: ${textClean}`);
		assert.ok(!textClean.includes('latency: no data'));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches outside-root file bypassing ancestor junction check when link is two levels above file (R4.F3).
test('R4.F3: rejects outside-root file whose ancestor two levels up is a symlink or junction', () => {
	const base = makeTempDir('wa-r4f3-');
	const linkType = process.platform === 'win32' ? 'junction' : 'dir';
	try {
		const root = path.join(base, 'repo');
		const fx = makeFixture(root);
		const realOuter = path.join(base, 'real-outer');
		writeFile(path.join(realOuter, 'nested', 'ci.json'), '{"runs":1,"redRuns":0,"flakes":{}}\n');
		const linkOuter = path.join(base, 'link-outer');
		fs.symlinkSync(realOuter, linkOuter, linkType);

		const res = runWeakAreasAudit({
			root,
			ciAudit: path.join(linkOuter, 'nested', 'ci.json'),
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
		});
		assert.equal(res.exitCode, 1);
		assert.equal(res.report.hookFault, true);
		assert.ok(res.report.sourceFaults.some((f) => /ci-audit/i.test(f) && /symlink|junction/i.test(f)));
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

// why: catches explicit missing --fleet failing open instead of faulting like --ci-audit (R4.F5).
test('R4.F5: faults on missing explicit --fleet while missing default fleet remains present false and gap true', () => {
	const dir = makeTempDir('wa-r4f5-');
	try {
		const fx = makeFixture(dir);
		const stubs = {
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
		};

		const defaultRes = runWeakAreasAudit({ root: dir, ...stubs });
		assert.equal(defaultRes.exitCode, 0);
		assert.equal(defaultRes.report.sources.fleet.present, false);
		assert.equal(defaultRes.report.sources.fleet.gap, true);

		const explicitMissing = runWeakAreasAudit({
			root: dir,
			fleet: path.join(dir, 'missing-explicit-fleet.jsonl'),
			...stubs,
		});
		assert.equal(explicitMissing.exitCode, 1);
		assert.equal(explicitMissing.report.hookFault, true);
		assert.ok(explicitMissing.report.sourceFaults.some((f) => /fleet/i.test(f)));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches sub-auditor non-JSON, empty stdout, exit 3, or timeout failing open or losing diagnostic cause (R4.F7, R18.F2).
test('R4.F7/R18.F2: fails closed across auditors on invalid JSON (preserving scrubbed excerpt), empty stdout, exit 3, and timeout', () => {
	const dir = makeTempDir('wa-r18f2-');
	const fakeTok = 'ghp_' + 'Z9Y8X7W6V5U4T3S2R1Q0P9O8N7M6L5K4J3I2';
	try {
		const fx = makeFixture(dir);
		const cases = [
			{
				auditor: 'slop',
				optKey: 'slopScript',
				kind: 'invalid-json',
				code: `process.stdout.write(${JSON.stringify(`SLOP_DIAG_CAUSE_77 ${fakeTok}\n`)});\n`,
				expectText: 'SLOP_DIAG_CAUSE_77',
			},
			{
				auditor: 'coherence',
				optKey: 'coherenceScript',
				kind: 'invalid-json',
				code: `process.stdout.write(${JSON.stringify(`COH_DIAG_CAUSE_88 ${fakeTok}\n`)});\n`,
				expectText: 'COH_DIAG_CAUSE_88',
			},
			{
				auditor: 'latency',
				optKey: 'latencyScript',
				kind: 'invalid-json',
				code: `process.stdout.write(${JSON.stringify(`LAT_DIAG_CAUSE_99 ${fakeTok}\n`)});\n`,
				expectText: 'LAT_DIAG_CAUSE_99',
			},
			{ auditor: 'slop', optKey: 'slopScript', kind: 'empty', code: '\n', expectText: 'empty' },
			{ auditor: 'coherence', optKey: 'coherenceScript', kind: 'empty', code: '\n', expectText: 'empty' },
			{ auditor: 'latency', optKey: 'latencyScript', kind: 'empty', code: '\n', expectText: 'empty' },
			{ auditor: 'slop', optKey: 'slopScript', kind: 'exit-3', code: 'process.exit(3);\n', expectText: '3' },
			{ auditor: 'coherence', optKey: 'coherenceScript', kind: 'exit-3', code: 'process.exit(3);\n', expectText: '3' },
			{ auditor: 'latency', optKey: 'latencyScript', kind: 'exit-3', code: 'process.exit(3);\n', expectText: '3' },
		];

		for (let i = 0; i < cases.length; i += 1) {
			const c = cases[i];
			const stubPath = path.join(dir, `stub-${c.auditor}-${c.kind}-${i}.mjs`);
			writeStubScript(stubPath, c.code);
			const opts = {
				root: dir,
				slopScript: fx.slopScript,
				coherenceScript: fx.coherenceScript,
				latencyScript: fx.latencyScript,
				[c.optKey]: stubPath,
			};
			const res = runWeakAreasAudit(opts);
			assert.equal(res.exitCode, 1, `${c.auditor}/${c.kind} must exit 1`);
			assert.equal(res.report.hookFault, true, `${c.auditor}/${c.kind} must set hookFault`);
			assert.ok(
				res.report.sourceFaults.some((f) => f.includes(c.auditor) && f.includes(c.expectText)),
				`${c.auditor}/${c.kind} fault missing ${c.expectText}: ${JSON.stringify(res.report.sourceFaults)}`,
			);
			assert.ok(
				!JSON.stringify(res.report).includes(fakeTok),
				`${c.auditor}/${c.kind} leaked secret token`,
			);
		}

		// Fast timeout test using programmatic subTimeoutMs override.
		const slowStub = path.join(dir, 'slow-timeout-stub.mjs');
		writeStubScript(
			slowStub,
			'setTimeout(() => { process.stdout.write("{\\"groups\\":[]}\\n"); }, 3000);\n',
		);
		const resTimeout = runWeakAreasAudit({
			root: dir,
			slopScript: slowStub,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
			subTimeoutMs: 400,
		});
		assert.equal(resTimeout.exitCode, 1);
		assert.equal(resTimeout.report.hookFault, true);
		assert.ok(
			resTimeout.report.sourceFaults.some((f) => f.includes('slop') && /ETIMEDOUT|signal|timed/i.test(f)),
			`expected timeout fault: ${JSON.stringify(resTimeout.report.sourceFaults)}`,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches secret or host-path leaks across POSIX paths, forward-slash Windows paths, AKIA, and sk- tokens (R18.F1).
test('R18.F1: scrubs POSIX paths, C:/Users paths, AKIA and sk- tokens from parsed JSON cid and faults', () => {
	const dir = makeTempDir('wa-r18f1-');
	const awsKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
	const skKey = 'sk-' + 'proj-A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8';
	const posixPath = ['', 'home', 'alice', 'secret-repo', 'x.pem'].join('/');
	const winFwdPath = ['C:', 'Users', 'Alice', 'secret-repo', 'x.pem'].join('/');
	try {
		const fx = makeFixture(dir, {
			coherenceCode:
				`process.stderr.write(${JSON.stringify(`err ${awsKey} ${skKey} ${posixPath} ${winFwdPath}\n`)}); process.exit(2);\n`,
		});
		const res = runWeakAreasAudit({
			root: dir,
			cid: `cid-${awsKey}-${skKey}-${posixPath}-${winFwdPath}`,
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
		});
		assert.equal(res.exitCode, 1);
		const rawJson = JSON.stringify(res.report);
		const data = JSON.parse(rawJson);
		assert.equal(data.hookFault, true);
		assert.equal(data.sources.latency.gap, true);
		assert.equal(data.sources.fleet.gap, true);
		assert.ok(!JSON.stringify(data).includes('Alice'));
		assert.ok(!JSON.stringify(data).includes('alice'));
		assert.ok(!JSON.stringify(data).includes('secret-repo'));
		assert.ok(!JSON.stringify(data).includes(awsKey));
		assert.ok(!JSON.stringify(data).includes(skKey));
		assert.ok(typeof data.cid === 'string' && !data.cid.includes('Alice') && !data.cid.includes('secret-repo'));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches main() failing on clean fixture or env bypass vars altering clean or faulting exit codes (R18.F3).
test('R18.F3: main() captures clean exit 0 output and ignores bypass env vars on both clean and faulting fixtures', () => {
	const dirClean = makeTempDir('wa-r18f3-ok-');
	const dirFault = makeTempDir('wa-r18f3-bad-');
	const prevSkip = process.env.KIT_SKIP_WEAK_AREAS;
	const prevBypass = process.env.WEAK_AREAS_BYPASS;
	try {
		const fxClean = makeFixture(dirClean);
		const fxFault = makeFixture(dirFault, { rejectedContent: null });
		process.env.KIT_SKIP_WEAK_AREAS = '1';
		process.env.WEAK_AREAS_BYPASS = '1';

		const outClean = [];
		const errClean = [];
		const codeClean = main(['--root', dirClean, '--json'], {
			slopScript: fxClean.slopScript,
			coherenceScript: fxClean.coherenceScript,
			latencyScript: fxClean.latencyScript,
			stdout: (s) => outClean.push(s),
			stderr: (s) => errClean.push(s),
		});
		assert.equal(codeClean, 0, errClean.join(''));
		const cleanStdout = outClean.join('');
		assert.ok(cleanStdout.trim().length > 0, 'main() must write JSON output to injected stdout');
		const dataClean = JSON.parse(cleanStdout);
		assert.equal(dataClean.ok, true);
		assert.equal(dataClean.hookFault, false);

		const outFault = [];
		const errFault = [];
		const codeFault = main(['--root', dirFault, '--json'], {
			slopScript: fxFault.slopScript,
			coherenceScript: fxFault.coherenceScript,
			latencyScript: fxFault.latencyScript,
			stdout: (s) => outFault.push(s),
			stderr: (s) => errFault.push(s),
		});
		assert.equal(codeFault, 1);
		const faultStdout = outFault.join('');
		assert.ok(faultStdout.trim().length > 0, 'main() must write fault JSON output to injected stdout');
		const dataFault = JSON.parse(faultStdout);
		assert.equal(dataFault.ok, false);
		assert.equal(dataFault.hookFault, true);
	} finally {
		if (prevSkip === undefined) delete process.env.KIT_SKIP_WEAK_AREAS;
		else process.env.KIT_SKIP_WEAK_AREAS = prevSkip;
		if (prevBypass === undefined) delete process.env.WEAK_AREAS_BYPASS;
		else process.env.WEAK_AREAS_BYPASS = prevBypass;
		fs.rmSync(dirClean, { recursive: true, force: true });
		fs.rmSync(dirFault, { recursive: true, force: true });
	}
});

// why: catches formatBrief exceeding 480B or emitting non-ASCII, unclamped --limit, accepted --limit 0, or broken tie-break sort (R18.F4).
test('R18.F4: formatBrief truncates 2KB non-ASCII to <=480B ASCII ending in ..., clamps --limit 9999, rejects --limit 0, and sorts score-desc then id-asc', async () => {
	const { formatBrief } = await import('../scripts/weak-areas-audit.mjs');
	const nonAscii = String.fromCharCode(0x2014, 0x00e9, 0x2603);
	const longChunk = `${'X'.repeat(2048)}${nonAscii}`;
	const brief = formatBrief({
		id: `SLOP-${longChunk}`,
		source: 'slop',
		score: 91,
		detail: `Detail ${longChunk}`,
		action: `Action ${longChunk}`,
	});
	assert.ok(Buffer.byteLength(brief, 'utf8') <= MAX_BRIEF_BYTES, 'brief must fit within 480 bytes');
	assert.ok(brief.endsWith('...'), 'truncated brief must end with ...');
	assert.ok(/^[\x20-\x7e]+$/.test(brief), 'brief must be pure printable ASCII');

	const parsedMax = parseArgs(['--limit', '9999']);
	assert.equal(parsedMax.error, undefined);
	assert.equal(parsedMax.opts.limit, 50);

	const parsedZero = parseArgs(['--limit', '0']);
	assert.ok(parsedZero.error, '--limit 0 must fail parseArgs');
	const cliZero = runCli(['--limit', '0']);
	assert.equal(cliZero.status, 2);

	const manyRows = Array.from({ length: 60 }, (_, idx) => ({
		id: `FC-${String(idx).padStart(2, '0')}`,
		stage: 'detection',
		occurrences: 1,
	}));
	const cappedReport = buildWeakAreasReport({
		slop: { groups: [] },
		coherence: { faults: [], warnings: [], exitCode: 0 },
		latency: { findings: [] },
		fleet: { present: true, rows: manyRows, skippedLines: 0 },
		limit: 9999,
	});
	assert.equal(cappedReport.prompts.length, 50);

	const sortedReport = buildWeakAreasReport({
		slop: { groups: [] },
		coherence: { faults: [], warnings: [], exitCode: 0 },
		latency: { findings: [] },
		fleet: {
			present: true,
			rows: [
				{ id: 'Z-TIE', stage: 'detection', occurrences: 2 },
				{ id: 'A-TIE', stage: 'detection', occurrences: 2 },
				{ id: 'TOP-ITEM', stage: 'detection', occurrences: 5 },
			],
			skippedLines: 0,
		},
		limit: 5,
	});
	assert.deepEqual(
		sortedReport.items.map((x) => x.id),
		['FLEET-TOP-ITEM', 'FLEET-A-TIE', 'FLEET-Z-TIE'],
	);
	assert.equal(sortedReport.sources.latency.gap, true);
	assert.equal(sortedReport.sources.fleet.gap, false);
});

// why: catches isExactRejectedMatch failing on ref/slug/rawId alone, mixed case, or reverse substring matches (R18.F5).
test('R18.F5: isExactRejectedMatch matches ref/slug/rawId alone, mixed-case K35 vs k35, and rejects reverse substring', () => {
	const rejected = new Set(['k35']);
	assert.equal(isExactRejectedMatch({ id: 'OTHER', rawId: 'OTHER', ref: 'k35', slug: 'other' }, rejected), true);
	assert.equal(isExactRejectedMatch({ id: 'OTHER', rawId: 'OTHER', ref: 'other', slug: 'k35' }, rejected), true);
	assert.equal(isExactRejectedMatch({ id: 'OTHER', rawId: 'K35', ref: 'other', slug: 'other' }, rejected), true);
	assert.equal(isExactRejectedMatch({ id: 'K35' }, rejected), true);
	assert.equal(
		isExactRejectedMatch({ id: 'S1', rawId: 'S1', ref: 'S1', slug: 's1' }, new Set(['s1_regression_flake'])),
		false,
	);
	const filteredReport = buildWeakAreasReport({
		slop: { groups: [] },
		coherence: { faults: [], warnings: [], exitCode: 0 },
		latency: { findings: [] },
		fleet: {
			present: true,
			rows: [
				{ id: 'K35', stage: 'detection', occurrences: 2 },
				{ id: 's1_regression_flake', stage: 'detection', occurrences: 1 },
			],
			skippedLines: 0,
		},
		rejectedIds: rejected,
		limit: 5,
	});
	assert.equal(filteredReport.rejectedFiltered, 1);
	assert.deepEqual(
		filteredReport.items.map((x) => x.id),
		['FLEET-s1_regression_flake'],
	);
	assert.equal(filteredReport.sources.fleet.gap, false);
	assert.equal(filteredReport.sources.latency.gap, true);
});

// why: catches --ci-audit accepting malformed JSON/array docs or mis-scoring flakes and redRuns fallback (R18.F7).
test('R18.F7: --ci-audit faults on malformed JSON and array doc, handles redRuns fallback, and pins exact id and score', () => {
	const dir = makeTempDir('wa-r18f7-');
	try {
		const fx = makeFixture(dir);
		const stubs = {
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
		};

		const badJson = path.join(dir, 'ci-bad.json');
		writeFile(badJson, '{not valid json');
		const rBad = runWeakAreasAudit({ root: dir, ciAudit: badJson, ...stubs });
		assert.equal(rBad.exitCode, 1);
		assert.equal(rBad.report.hookFault, true);
		assert.ok(rBad.report.sourceFaults.some((f) => /ci-audit/i.test(f)));

		const arrJson = path.join(dir, 'ci-arr.json');
		writeFile(arrJson, '[1, 2, 3]\n');
		const rArr = runWeakAreasAudit({ root: dir, ciAudit: arrJson, ...stubs });
		assert.equal(rArr.exitCode, 1);
		assert.equal(rArr.report.hookFault, true);
		assert.ok(rArr.report.sourceFaults.some((f) => /ci-audit/i.test(f)));

		const redJson = path.join(dir, 'ci-red.json');
		writeFile(redJson, JSON.stringify({ runs: 4, redRuns: 3 }) + '\n');
		const rRed = runWeakAreasAudit({ root: dir, ciAudit: redJson, ...stubs });
		assert.equal(rRed.exitCode, 0);
		assert.deepEqual(
			rRed.report.items.map((x) => ({ id: x.id, source: x.source, score: x.score })),
			[{ id: 'CI-red-runs', source: 'ci-audit', score: 83 }],
		);

		const flakesJson = path.join(dir, 'ci-flakes.json');
		writeFile(flakesJson, JSON.stringify({ runs: 5, redRuns: 2, flakes: { test_flake: 2, clean: 3 } }) + '\n');
		const rFlakes = runWeakAreasAudit({ root: dir, ciAudit: flakesJson, ...stubs });
		assert.equal(rFlakes.exitCode, 0);
		assert.deepEqual(
			rFlakes.report.items.map((x) => ({ id: x.id, source: x.source, score: x.score })),
			[{ id: 'CI-test_flake', source: 'ci-audit', score: 80 }],
		);
		assert.equal(rFlakes.report.sources.latency.gap, true);
		assert.equal(rFlakes.report.sources.fleet.gap, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches fleet control row leaking, non-twin same-name slop pair wrongly deduped, missing default fleet gap, or non-determinism (R18.F8).
test('R18.F8: excludes FLEET-CTL-01, keeps non-twin same-name slop pair, reports default fleet gap, and produces deterministic JSON', () => {
	const dir = makeTempDir('wa-r18f8-');
	try {
		const fx = makeFixture(dir, {
			fleetContent:
				'{"id":"CTL-01","control":true,"occurrences":9}\n' +
				'{"id":"FC-REAL","stage":"detection","occurrences":2}\n',
			slopPayload: {
				files: 12,
				groups: [
					{
						layer: 'scripts',
						name: 'sharedUtil',
						lines: 14,
						callers: 3,
						sites: [
							{ file: 'scripts/dir-a/helper.mjs', line: 10 },
							{ file: 'scripts/dir-b/helper.mjs', line: 20 },
						],
					},
				],
				dead: [],
				mirrors: [],
				unread: [],
				redundantLines: 14,
			},
		});
		const stubs = {
			slopScript: fx.slopScript,
			coherenceScript: fx.coherenceScript,
			latencyScript: fx.latencyScript,
		};
		const r1 = runWeakAreasAudit({ root: dir, ...stubs });
		const r2 = runWeakAreasAudit({ root: dir, ...stubs });
		assert.equal(r1.exitCode, 0);
		assert.equal(r2.exitCode, 0);
		const allIds = r1.report.items.map((x) => x.id);
		assert.ok(!allIds.includes('FLEET-CTL-01'), 'control fleet row must be excluded');
		assert.ok(allIds.includes('FLEET-FC-REAL'));
		assert.ok(allIds.includes('SLOP-sharedUtil'), 'non-twin same-name slop pair must not be deduped');
		assert.equal(JSON.stringify(r1.report), JSON.stringify(r2.report), 'two runs must produce identical JSON');

		const dirNoFleet = makeTempDir('wa-r18f8-nofleet-');
		try {
			const fxNo = makeFixture(dirNoFleet);
			const rNo = runWeakAreasAudit({
				root: dirNoFleet,
				slopScript: fxNo.slopScript,
				coherenceScript: fxNo.coherenceScript,
				latencyScript: fxNo.latencyScript,
			});
			assert.equal(rNo.exitCode, 0);
			assert.equal(rNo.report.sources.fleet.present, false);
			assert.equal(rNo.report.sources.fleet.gap, true);
		} finally {
			fs.rmSync(dirNoFleet, { recursive: true, force: true });
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
