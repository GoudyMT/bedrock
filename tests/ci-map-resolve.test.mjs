// Tests for scripts/ci-map-resolve.mjs (Intake #196 Inc 0):
// first-parent sizing lookback, exact-SHA selection pinning, expired/descendant rejection,
// cold/404 MAX_RUNNERS=6 (24 shards) fallback, and 5xx/network retry -> exit 3 (INFRA).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { EXIT_INFRA, parseArgs, resolveMap } from '../scripts/ci-map-resolve.mjs';

kitTemp.sessionRoot();

const SHA_HEAD = 'fe539d4100000000000000000000000000000001';
const SHA_ANC = '0b36e93e00000000000000000000000000000002';
const SHA_OTHER = 'deadbeef00000000000000000000000000000003';

// why: guards rule:ci-gate (sizing walks first-parent ancestors, rejects expired artifacts and sha mismatches, and resolves valid ancestor map)
test('ci-map-resolve sizing walks first-parent ancestors, skips expired and descendant-sha maps, and resolves valid ancestor', () => {
	const dir = kitTemp.makeTemp('ci-map-resolve-sizing-');
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	const outFile = path.join(dir, 'gh-out.txt');
	const calls = [];
	const exec = (cmd, args) => {
		calls.push([cmd, ...args]);
		if (cmd === 'git' && args[0] === 'rev-list') {
			return { status: 0, stdout: `${SHA_HEAD}\n${SHA_ANC}\n`, stderr: '' };
		}
		if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
			assert.ok(args.includes('--status') && args.includes('success'), 'must filter --status success');
			assert.ok(args.includes('--limit') && args.includes('100'), 'must use --limit 100');
			return {
				status: 0,
				stdout: JSON.stringify([
					{ databaseId: 101, headSha: SHA_HEAD, event: 'push', headBranch: 'main' },
					{ databaseId: 102, headSha: SHA_ANC, event: 'push', headBranch: 'main' },
					{ databaseId: 103, headSha: SHA_ANC, event: 'push', headBranch: 'main' },
				]),
				stderr: '',
			};
		}
		if (cmd === 'gh' && args[0] === 'api' && args[1].includes('/runs/101/artifacts')) {
			// Expired artifact on HEAD must be skipped.
			return { status: 0, stdout: JSON.stringify({ artifacts: [{ name: 'test-map', expired: true }] }), stderr: '' };
		}
		if (cmd === 'gh' && args[0] === 'api' && (args[1].includes('/runs/102/artifacts') || args[1].includes('/runs/103/artifacts'))) {
			return { status: 0, stdout: JSON.stringify({ artifacts: [{ name: 'test-map', expired: false }] }), stderr: '' };
		}
		if (cmd === 'gh' && args[0] === 'run' && args[1] === 'download') {
			const runId = args[2];
			const target = path.join(dir, 'tests', '.map.json');
			if (runId === '102') {
				// Descendant race mismatch: map.sha !== ancSha must be rejected.
				fs.writeFileSync(target, JSON.stringify({ sha: SHA_OTHER, tests: { 'tests/a.test.mjs::t': { ms: 100 } } }));
			} else {
				fs.writeFileSync(target, JSON.stringify({ sha: SHA_ANC, tests: { 'tests/a.test.mjs::t': { ms: 100 } } }));
			}
			return { status: 0, stdout: '', stderr: '' };
		}
		return { status: 1, stdout: '', stderr: 'unexpected command' };
	};
	try {
		const opts = parseArgs(['--base', SHA_HEAD, '--mode', 'sizing', '--repo', 'o/r', '--github-output', outFile, '--retry-ms', '0']);
		const r = resolveMap(opts, { exec, cwd: dir, sleep: () => {} });
		assert.equal(r.code, 0, JSON.stringify(r));
		assert.equal(r.found, true);
		assert.equal(r.coldFallback, false);
		assert.equal(r.runId, '103');
		assert.equal(r.sha, SHA_ANC);
		assert.ok(r.warnings.some((w) => w.includes('rejected run 102')), 'must warn on sha mismatch');
		const ghOut = fs.readFileSync(outFile, 'utf8');
		assert.match(ghOut, /map_found=true/);
		assert.match(ghOut, new RegExp(`map_sha=${SHA_ANC}`));
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:ci-gate (selection mode stays strictly pinned to exact BASE_SHA and never uses a stale ancestor map)
test('ci-map-resolve selection pins strictly to exact BASE_SHA and falls back to full suite when absent', () => {
	const dir = kitTemp.makeTemp('ci-map-resolve-selection-');
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	const staleMap = path.join(dir, 'tests', '.map.json');
	fs.writeFileSync(staleMap, JSON.stringify({ sha: SHA_ANC, tests: {} }));
	const exec = (cmd, args) => {
		if (cmd === 'git' && args[0] === 'rev-list') {
			throw new Error('selection mode must not walk first-parent ancestors');
		}
		if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
			return {
				status: 0,
				stdout: JSON.stringify([{ databaseId: 201, headSha: SHA_ANC, event: 'push', headBranch: 'main' }]),
				stderr: '',
			};
		}
		return { status: 1, stdout: '', stderr: 'unexpected' };
	};
	try {
		const opts = parseArgs(['--base', SHA_HEAD, '--mode', 'selection', '--repo', 'o/r', '--retry-ms', '0']);
		const r = resolveMap(opts, { exec, cwd: dir, sleep: () => {} });
		assert.equal(r.code, 0, JSON.stringify(r));
		assert.equal(r.found, false);
		assert.equal(r.coldFallback, false);
		assert.equal(fs.existsSync(staleMap), false, 'stale map must be removed on miss');
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:ci-gate (T4 cold/404 defaults to MAX_RUNNERS=6 24 shards + warning, while 5xx retries 3x then exits 3 INFRA)
test('ci-map-resolve separates cold/404 MAX_RUNNERS=6 fallback from 5xx INFRA exit 3 after 3 retries', () => {
	const dir = kitTemp.makeTemp('ci-map-resolve-t4-');
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	const outFile = path.join(dir, 'gh-out.txt');
	try {
		// Cold / 404: empty run list -> exit 0, coldFallback=true, fallbackRunners=6 (24 shards), warning emitted.
		const coldExec = (cmd, args) => {
			if (cmd === 'git') return { status: 0, stdout: `${SHA_HEAD}\n`, stderr: '' };
			return { status: 0, stdout: '[]', stderr: '' };
		};
		// #219 (v2.5.2): the default is ten runners; --max-runners 6 holds this six-runner case.
		const coldOpts = parseArgs(['--base', SHA_HEAD, '--mode', 'sizing', '--repo', 'o/r', '--github-output', outFile, '--retry-ms', '0', '--max-runners', '6']);
		const cold = resolveMap(coldOpts, { exec: coldExec, cwd: dir, sleep: () => {} });
		assert.equal(cold.code, 0, JSON.stringify(cold));
		assert.equal(cold.found, false);
		assert.equal(cold.coldFallback, true);
		assert.equal(cold.fallbackRunners, 6);
		assert.ok(cold.warnings.some((w) => /MAX_RUNNERS=6 \(24 shards\)/.test(w)), `missing cold-bootstrap warning: ${cold.warnings}`);
		const ghOut = fs.readFileSync(outFile, 'utf8');
		assert.match(ghOut, /cold_fallback=true/);
		assert.match(ghOut, /fallback_runners=6/);

		// 502 / network outage: retries 3 times then exits 3 (INFRA).
		let attempts = 0;
		const infraExec = (cmd) => {
			if (cmd === 'git') return { status: 0, stdout: `${SHA_HEAD}\n`, stderr: '' };
			attempts++;
			return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
		};
		const infraOpts = parseArgs(['--base', SHA_HEAD, '--mode', 'sizing', '--repo', 'o/r', '--retry', '3', '--retry-ms', '0']);
		const infra = resolveMap(infraOpts, { exec: infraExec, cwd: dir, sleep: () => {} });
		assert.equal(attempts, 3, 'must retry 3 times on 502');
		assert.equal(infra.code, EXIT_INFRA);
		assert.equal(infra.code, 3);
		assert.match(infra.message, /INFRA/);

		// CLI bad usage exits 2.
		const bad = spawnSync(process.execPath, [path.resolve('scripts/ci-map-resolve.mjs'), '--mode', 'bogus'], { encoding: 'utf8' });
		assert.equal(bad.status, 2, `${bad.stdout}${bad.stderr}`);
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// v2.6.4: the cold fallback follows ci-size's cap, twenty runners (80 shards), and the lanes job's
// cold plan lists shards 0 to 19. The CLI's run writes the same fallback to GITHUB_OUTPUT.
// renamed from: ci-map-resolve cold/404 sizing defaults to MAX_RUNNERS=10 (40 shards), on the module and the CLI
// why: guards rule:ci-gate (a cold map sizing ten runners after the cap moved to twenty leaves the suite on ten legs)
test('ci-map-resolve cold/404 sizing defaults to MAX_RUNNERS=20 (80 shards), on the module and the CLI', () => {
	const dir = kitTemp.makeTemp('ci-map-resolve-twenty-');
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	const outFile = path.join(dir, 'gh-out.txt');
	try {
		const coldExec = (cmd) => {
			if (cmd === 'git') return { status: 0, stdout: `${SHA_HEAD}\n`, stderr: '' };
			return { status: 0, stdout: '[]', stderr: '' };
		};
		const opts = parseArgs(['--base', SHA_HEAD, '--mode', 'sizing', '--repo', 'o/r', '--github-output', outFile, '--retry-ms', '0']);
		assert.equal(opts.maxRunners, 20, 'the default cap is not 20 runners');
		const cold = resolveMap(opts, { exec: coldExec, cwd: dir, sleep: () => {} });
		assert.equal(cold.code, 0, JSON.stringify(cold));
		assert.equal(cold.coldFallback, true);
		assert.equal(cold.fallbackRunners, 20);
		assert.ok(cold.warnings.some((w) => /MAX_RUNNERS=20 \(80 shards\)/.test(w)), `missing cold-bootstrap warning: ${cold.warnings}`);
		assert.match(fs.readFileSync(outFile, 'utf8'), /^fallback_runners=20$/m);
		// The CLI with no repo is cold too, and says twenty runners.
		const env = { ...process.env, REPO: '', GITHUB_REPOSITORY: '' };
		const cli = spawnSync(process.execPath, [path.resolve('scripts/ci-map-resolve.mjs'), '--base', SHA_HEAD, '--mode', 'sizing', '--out', path.join(dir, 'tests', '.map.json')], { cwd: dir, encoding: 'utf8', env });
		assert.equal(cli.status, 0, `${cli.stdout}${cli.stderr}`);
		assert.match(cli.stdout, /MAX_RUNNERS=20 \(80 shards\)/);
	} finally {
		kitTemp.removeTemp(dir);
	}
});
