// Tests for scripts/forward-walk.mjs (Intake #196 Inc 0):
// all-size <5s 3-stage walk (PR -> push/main -> tag), live main health + revert/main-fix rules,
// shadow-mode soak (rollbackLatchPath: null, <=400 B rowSha256), and sb.v1 springboard output.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	EXIT_INFRA,
	ROLLBACK_LATCH_PATH,
	SHADOW_ID,
	computeRowSha256,
	runForwardWalk,
} from '../scripts/forward-walk.mjs';

kitTemp.sessionRoot();

function makeMinimalRepo(dir, { cancelBug = false, k128Count = 5 } = {}) {
	fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
	const k128 = Array.from({ length: k128Count }, () => "      - name: The base commit's scripts\n").join('');
	const cancel = cancelBug
		? "  cancel-in-progress: ${{ github.event_name != 'pull_request' || true }}\n"
		: "  cancel-in-progress: ${{ github.event_name == 'pull_request' && !github.event.pull_request.draft }}\n";
	fs.writeFileSync(
		path.join(dir, '.github', 'workflows', 'ci.yml'),
		`name: CI\non:\n  pull_request:\n    branches: [main]\n  push:\n    branches: [main]\nconcurrency:\n  group: ci-x\n${cancel}jobs:\n  map-merge:\n    steps:\n${k128}`,
	);
	fs.writeFileSync(
		path.join(dir, '.github', 'workflows', 'release-tag-install.yml'),
		"name: Release tag install\non:\n  push:\n    tags:\n      - 'v*'\n",
	);
	fs.writeFileSync(path.join(dir, 'scripts', 'ci-map-resolve.mjs'), '// stub\n');
	fs.writeFileSync(path.join(dir, 'scripts', 'release-tag-verify.mjs'), '// stub\n');
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.4.5\n');
}

// why: guards rule:ci-gate (forward-walk verifies PR -> push/main -> tag stages in <5s and writes signed <=400B shadow row with rollbackLatchPath null)
test('forward-walk passes clean repo in <5s, records signed shadow row with rollbackLatchPath null, and catches stage breaks', () => {
	const dir = kitTemp.makeTemp('forward-walk-stages-');
	const shadowLog = path.join(dir, 'shadow.jsonl');
	try {
		makeMinimalRepo(dir);
		const ok = runForwardWalk({ root: dir, mode: 'shadow', surface: 'cli', head: 'HEAD', base: '', shadowLog }, { exec: () => ({ status: 1, stdout: '', stderr: '' }) });
		assert.equal(ok.code, 0, JSON.stringify(ok));
		assert.equal(ok.ok, true);
		assert.equal(ok.rollbackLatchPath, null);
		assert.equal(ROLLBACK_LATCH_PATH, null);
		assert.ok(ok.durationMs < 5000, `walk exceeded 5s: ${ok.durationMs}ms`);

		const rows = fs.readFileSync(shadowLog, 'utf8').trim().split('\n');
		assert.equal(rows.length, 1);
		assert.ok(Buffer.byteLength(rows[0], 'utf8') <= 400);
		const row = JSON.parse(rows[0]);
		assert.equal(row.shadowId, SHADOW_ID);
		assert.equal(row.rollbackLatchPath, null);
		assert.equal(row.rowSha256, computeRowSha256(row));

		// Broken PR cancel or missing K128 fails in enforce mode with <=128 B hook springboard and warns in shadow mode.
		makeMinimalRepo(dir, { cancelBug: true, k128Count: 3 });
		const shadowFail = runForwardWalk({ root: dir, mode: 'shadow', surface: 'hook', head: 'HEAD', base: '', shadowLog }, { exec: () => ({ status: 1, stdout: '', stderr: '' }) });
		assert.equal(shadowFail.ok, false);
		assert.equal(shadowFail.code, 0, 'shadow mode warns without blocking');
		assert.ok(Buffer.byteLength(shadowFail.springboard, 'utf8') <= 128);

		const enforceFail = runForwardWalk({ root: dir, mode: 'enforce', surface: 'hook', head: 'HEAD', base: '', shadowLog }, { exec: () => ({ status: 1, stdout: '', stderr: '' }) });
		assert.equal(enforceFail.ok, false);
		assert.equal(enforceFail.code, 1, 'enforce mode blocks on fault');
		assert.ok(Buffer.byteLength(enforceFail.springboard, 'utf8') <= 128);
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:ci-gate (live red main blocks unless pure revert or head-pinned owner main-fix label; 5xx returns INFRA exit 3)
test('forward-walk live main health blocks red main except pure revert or head-pinned main-fix and exits 3 on 5xx INFRA', () => {
	const dir = kitTemp.makeTemp('forward-walk-health-');
	const headSha = 'fe539d4100000000000000000000000000000009';
	try {
		makeMinimalRepo(dir);
		const redRun = JSON.stringify({ workflow_runs: [{ id: 999, conclusion: 'failure' }] });

		// Ordinary PR on red main -> blocked in enforce mode.
		const blocked = runForwardWalk(
			{ root: dir, mode: 'enforce', surface: 'cli', head: 'HEAD', base: '', repo: 'o/r', checkMainHealth: true, shadowLog: '' },
			{
				exec: (cmd, args) => {
					if (cmd === 'gh' && args[1].includes('/runs?')) return { status: 0, stdout: redRun, stderr: '' };
					if (cmd === 'git' && args[0] === 'log') return { status: 0, stdout: 'feat: ordinary change\n', stderr: '' };
					return { status: 1, stdout: '', stderr: '' };
				},
			},
		);
		assert.equal(blocked.code, 1);
		assert.match(blocked.faults.join('\n'), /live main CI is red/);

		// Pure revert on red main -> allowed.
		const revert = runForwardWalk(
			{ root: dir, mode: 'enforce', surface: 'cli', head: 'HEAD', base: '', repo: 'o/r', checkMainHealth: true, shadowLog: '' },
			{
				exec: (cmd, args) => {
					if (cmd === 'gh' && args[1].includes('/runs?')) return { status: 0, stdout: redRun, stderr: '' };
					if (cmd === 'git' && args[0] === 'log') return { status: 0, stdout: 'Revert "bad change"\n', stderr: '' };
					return { status: 1, stdout: '', stderr: '' };
				},
			},
		);
		assert.equal(revert.code, 0, JSON.stringify(revert));

		// Head-pinned main-fix label on red main -> allowed.
		const mainFix = runForwardWalk(
			{ root: dir, mode: 'enforce', surface: 'cli', head: 'HEAD', base: '', repo: 'o/r', pr: '109', checkMainHealth: true, shadowLog: '' },
			{
				exec: (cmd, args) => {
					if (cmd === 'gh' && args[1].includes('/runs?')) return { status: 0, stdout: redRun, stderr: '' };
					if (cmd === 'gh' && args[1].includes('/pulls/109')) return { status: 0, stdout: JSON.stringify({ head: { sha: headSha }, labels: [{ name: 'main-fix' }] }), stderr: '' };
					if (cmd === 'git' && args[0] === 'rev-parse') return { status: 0, stdout: `${headSha}\n`, stderr: '' };
					return { status: 0, stdout: 'fix: recover main\n', stderr: '' };
				},
			},
		);
		assert.equal(mainFix.code, 0, JSON.stringify(mainFix));

		// 502 API outage -> exit 3 INFRA with SAFE_NEXT.
		const infra = runForwardWalk(
			{ root: dir, mode: 'shadow', surface: 'cli', head: 'HEAD', base: '', repo: 'o/r', checkMainHealth: true, shadowLog: '' },
			{ exec: () => ({ status: 1, stdout: '', stderr: 'HTTP 502 Bad Gateway' }) },
		);
		assert.equal(infra.code, EXIT_INFRA);
		assert.match(infra.springboard, /wait for the owner/);
	} finally {
		kitTemp.removeTemp(dir);
	}
});
