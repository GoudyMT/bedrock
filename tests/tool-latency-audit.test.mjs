// U4 (#221-P3): Read-only slow tool call latency auditor tests (12-fixture matrix:
// 3 clean controls incl. >600s idle gap and clock skew + 9 defect/adversarial cases).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const TOOL_PATH = path.resolve('user/kit-tools/tool-latency-audit.mjs');

function runAudit(args) {
	return spawnSync(process.execPath, [TOOL_PATH, ...args], {
		encoding: 'utf8',
		timeout: 15000,
	});
}

function writeJsonl(filePath, rows) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const body = rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
	fs.writeFileSync(filePath, body, 'utf8');
}

function makeTranscriptPair(id, name, input, startIso, endIso) {
	return [
		{
			type: 'assistant',
			timestamp: startIso,
			message: {
				content: [{ type: 'tool_use', id, name, input }],
			},
		},
		{
			type: 'user',
			timestamp: endIso,
			message: {
				content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
			},
		},
	];
}

// Fixture 1 (Clean Control 1): fast hooks and fast tool calls produce zero flags.
// why: catches false positives when all guard hooks and transcript tool calls stay below latency thresholds
test('clean control 1: fast hooks and fast tool calls yield zero flags and exit 0', () => {
	const root = kitTemp.makeTemp('u4-clean1-');
	try {
		const guardLog = path.join(root, '.git', 'kit-guard-latency.log');
		const tx = path.join(root, 'transcript.jsonl');
		writeJsonl(guardLog, [
			{ hook: 'guard-delete.cjs', tool: 'Bash', ms: 6.2 },
			{ hook: 'guard-outward.cjs', tool: 'Bash', ms: 11.4 },
			{ hook: 'owner-proof.cjs', tool: 'Edit', ms: 28.1 },
			{ hook: 'task-gate.cjs', tool: 'Bash', ms: 8.5 },
		]);
		writeJsonl(tx, [
			...makeTranscriptPair('t1', 'Bash', { command: 'git status' }, '2026-12-24T10:00:00.000Z', '2026-12-24T10:00:00.120Z'),
			...makeTranscriptPair('t2', 'Read', { file_path: '/repo/README.md' }, '2026-12-24T10:00:01.000Z', '2026-12-24T10:00:01.040Z'),
		]);

		const res = runAudit(['--guard-log', guardLog, '--transcript', tx, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.ok, true);
		assert.equal(out.advisory, true);
		assert.equal(out.rollbackLatchPath, null);
		assert.equal(out.flaggedHooks.length, 0);
		assert.equal(out.flaggedTools.length, 0);
		assert.equal(out.hooks['owner-proof.cjs'].count, 1);
		assert.equal(out.hooks['owner-proof.cjs'].p50Ms, 28.1);
		assert.equal(out.toolClasses['Bash:git:status'].count, 1);
		assert.equal(out.toolClasses['Bash:git:status'].p50Ms, 120);
		assert.equal(out.toolClasses.Read.count, 1);
		assert.equal(out.toolClasses.Read.p50Ms, 40);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 2 (Clean Control 2): human-wait idle gaps (>600s) are excluded and never trigger false positives.
// why: catches false latency flags caused by human wait idle gaps exceeding 600 seconds in transcripts
test('clean control 2: excludes human-wait idle gaps over 600s without flagging', () => {
	const root = kitTemp.makeTemp('u4-clean2-');
	try {
		const tx = path.join(root, 'transcript.jsonl');
		writeJsonl(tx, [
			// 650s gap (>600s) should be excluded as human-wait idle gap.
			...makeTranscriptPair('t-idle', 'Bash', { command: 'git status' }, '2026-12-24T10:00:00.000Z', '2026-12-24T10:10:50.000Z'),
			// Normal fast call (150ms) should be kept.
			...makeTranscriptPair('t-fast', 'Bash', { command: 'git status' }, '2026-12-24T10:11:00.000Z', '2026-12-24T10:11:00.150Z'),
		]);

		const res = runAudit(['--transcript', tx, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.excluded.idleGap, 1);
		assert.equal(out.flaggedTools.length, 0);
		assert.equal(out.toolClasses['Bash:git:status'].count, 1);
		assert.equal(out.toolClasses['Bash:git:status'].maxMs, 150);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 3 (Clean Control 3): negative clock skew in transcripts and guard logs is excluded cleanly.
// why: catches crashes or corrupted percentiles when clock skew produces negative durations in logs
test('clean control 3: excludes negative clock skew in guard log and transcript', () => {
	const root = kitTemp.makeTemp('u4-clean3-');
	try {
		const guardLog = path.join(root, '.git', 'kit-guard-latency.log');
		const tx = path.join(root, 'transcript.jsonl');
		writeJsonl(guardLog, [
			{ hook: 'owner-proof.cjs', tool: 'Bash', ms: -42.5 },
			{ hook: 'owner-proof.cjs', tool: 'Bash', ms: 15.0 },
		]);
		writeJsonl(tx, [
			// Result timestamp earlier than call timestamp (-5s clock skew).
			...makeTranscriptPair('t-skew', 'Edit', { file_path: '/repo/a.js' }, '2026-12-24T10:05:00.000Z', '2026-12-24T10:04:55.000Z'),
			...makeTranscriptPair('t-ok', 'Edit', { file_path: '/repo/a.js' }, '2026-12-24T10:06:00.000Z', '2026-12-24T10:06:00.080Z'),
		]);

		const res = runAudit(['--guard-log', guardLog, '--transcript', tx, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.excluded.clockSkew, 2);
		assert.equal(out.flaggedHooks.length, 0);
		assert.equal(out.flaggedTools.length, 0);
		assert.equal(out.hooks['owner-proof.cjs'].count, 1);
		assert.equal(out.hooks['owner-proof.cjs'].maxMs, 15);
		assert.equal(out.toolClasses.Edit.count, 1);
		assert.equal(out.toolClasses.Edit.maxMs, 80);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 4 (Defect 1): hook with p95 > 100ms is flagged even when max <= 1000ms.
// why: catches missed slow hook detection when p95 exceeds 100ms without exceeding 1000ms max
test('defect 1: flags hook with p95 > 100ms while exiting 0 advisory-only', () => {
	const root = kitTemp.makeTemp('u4-def1-');
	try {
		const guardLog = path.join(root, '.git', 'kit-guard-latency.log');
		const rows = [];
		for (let i = 0; i < 18; i++) rows.push({ hook: 'owner-proof.cjs', tool: 'Bash', ms: 40 });
		rows.push({ hook: 'owner-proof.cjs', tool: 'Bash', ms: 145.5 });
		rows.push({ hook: 'owner-proof.cjs', tool: 'Bash', ms: 180.0 });
		writeJsonl(guardLog, rows);

		const res = runAudit(['--guard-log', guardLog, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.flaggedHooks.length, 1);
		assert.equal(out.flaggedHooks[0].name, 'owner-proof.cjs');
		assert.ok(out.flaggedHooks[0].p95Ms > 100);
		assert.ok(out.flaggedHooks[0].maxMs <= 1000);
		assert.ok(out.flaggedHooks[0].reasons.includes('p95>100ms'));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 5 (Defect 2): hook with low p95 but tail spike max > 1000ms is flagged.
// why: catches missed tail latency spikes when hook max exceeds 1000ms despite low p95
test('defect 2: flags hook with max > 1000ms tail spike even when p95 <= 100ms', () => {
	const root = kitTemp.makeTemp('u4-def2-');
	try {
		const guardLog = path.join(root, '.git', 'kit-guard-latency.log');
		const rows = [];
		for (let i = 0; i < 25; i++) rows.push({ hook: 'owner-proof.cjs', tool: 'Edit', ms: 28.4 });
		rows.push({ hook: 'owner-proof.cjs', tool: 'Edit', ms: 3409.6 });
		writeJsonl(guardLog, rows);

		const res = runAudit(['--guard-log', guardLog, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.flaggedHooks.length, 1);
		assert.equal(out.flaggedHooks[0].name, 'owner-proof.cjs');
		assert.ok(out.flaggedHooks[0].p95Ms <= 100);
		assert.equal(out.flaggedHooks[0].maxMs, 3409.6);
		assert.ok(out.flaggedHooks[0].reasons.includes('max>1000ms'));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 6 (Defect 3): slow transcript tool classes compute p50/p95/p99/max and flag slow classes.
// why: catches missing percentile calculation and slow tool class flagging across transcript calls
test('defect 3: computes p50/p95/p99/max per tool class and flags slow transcript tools', () => {
	const root = kitTemp.makeTemp('u4-def3-');
	try {
		const tx = path.join(root, 'transcript.jsonl');
		const rows = [];
		const durations = [200, 300, 400, 500, 600, 700, 800, 900, 2500, 6200];
		durations.forEach((ms, idx) => {
			const start = new Date(Date.UTC(2026, 11, 24, 11, idx, 0, 0));
			const end = new Date(start.getTime() + ms);
			rows.push(...makeTranscriptPair(`c${idx}`, 'Bash', { command: 'node scripts/test-run.mjs tests/foo.test.mjs' }, start.toISOString(), end.toISOString()));
		});
		writeJsonl(tx, rows);

		const res = runAudit(['--transcript', tx, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		const stat = out.toolClasses['Bash:node:test-run.mjs'];
		assert.ok(stat, 'expected Bash:node:test-run.mjs class');
		assert.equal(stat.count, 10);
		assert.equal(stat.p50Ms, 600);
		assert.equal(stat.p95Ms, 6200);
		assert.equal(stat.p99Ms, 6200);
		assert.equal(stat.maxMs, 6200);
		assert.ok(out.flaggedTools.some((f) => f.name === 'Bash:node:test-run.mjs'));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 7 (Defect 4): malformed JSONL rows and missing log file do not crash the auditor.
// why: catches crashes on truncated JSONL lines or absent guard logs in fresh repositories
test('defect 4: skips malformed JSONL rows and missing guard log cleanly', () => {
	const root = kitTemp.makeTemp('u4-def4-');
	try {
		const missingLog = path.join(root, '.git', 'kit-guard-latency.log');
		const tx = path.join(root, 'transcript.jsonl');
		writeJsonl(tx, [
			'{not valid json',
			'{"type":"assistant","timestamp":"bad-date"}',
			...makeTranscriptPair('t1', 'Grep', { pattern: 'secret_regex' }, '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:00.090Z'),
		]);

		const res = runAudit(['--guard-log', missingLog, '--transcript', tx, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.sources.guardLog.scanned, 0);
		assert.equal(out.sources.transcripts.scanned, 1);
		assert.ok(out.sources.transcripts.skippedLines >= 1);
		assert.equal(out.toolClasses.Grep.count, 1);
		assert.equal(out.toolClasses.Grep.p50Ms, 90);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 8 (Adversarial 1): symlinks and directory junctions are refused via lstatSync (NG #476).
// why: catches symlink or junction traversal that could read files outside intended audit targets
test('adversarial 1: refuses symlinked or junctioned transcript directories and files via lstatSync', () => {
	const root = kitTemp.makeTemp('u4-adv1-');
	try {
		const outsideDir = path.join(root, 'outside');
		const txDir = path.join(root, 'transcripts');
		fs.mkdirSync(outsideDir, { recursive: true });
		fs.mkdirSync(txDir, { recursive: true });

		const secretFile = path.join(outsideDir, 'leak.jsonl');
		writeJsonl(secretFile, [
			...makeTranscriptPair('t-leak', 'Bash', { command: 'git status' }, '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:08.000Z'),
		]);

		// Directory junction works on Windows without admin; symlink works on POSIX.
		const linkedDir = path.join(txDir, 'linked-sub');
		fs.symlinkSync(outsideDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');

		// Also test direct symlinked file when OS permits creating file symlinks.
		const linkedFile = path.join(root, 'linked-guard.log');
		let fileLinkCreated = false;
		try {
			fs.symlinkSync(secretFile, linkedFile, 'file');
			fileLinkCreated = true;
		} catch {
			fileLinkCreated = false;
		}

		const args = ['--transcript', txDir, '--json'];
		if (fileLinkCreated) args.push('--guard-log', linkedFile);
		const res = runAudit(args);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.sources.transcripts.calls, 0, 'linked directory transcripts must not be read');
		assert.ok(out.skippedFiles.some((s) => s.reason === 'symlink'), 'expected symlink skip entry');
		if (fileLinkCreated) {
			assert.equal(out.sources.guardLog.scanned, 0, 'symlinked guard log must not be read');
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 9 (Adversarial 2): files exceeding the 16 MB cap are skipped without reading (NG #476).
// why: catches unbounded memory reads when an oversized guard log or transcript exceeds 16 MB
test('adversarial 2: skips files exceeding the 16 MB cap without reading them', () => {
	const root = kitTemp.makeTemp('u4-adv2-');
	try {
		const bigLog = path.join(root, 'huge-guard.log');
		const fd = fs.openSync(bigLog, 'w');
		try {
			// Sparse file of 16 MiB + 1024 bytes.
			fs.ftruncateSync(fd, 16 * 1024 * 1024 + 1024);
		} finally {
			fs.closeSync(fd);
		}

		const res = runAudit(['--guard-log', bigLog, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.sources.guardLog.scanned, 0);
		assert.ok(out.skippedFiles.some((s) => s.reason === 'oversize'));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 10 (Adversarial 3): secret and raw Bash/PowerShell arg redaction (NG #475).
// why: catches leakage of raw shell arguments or secret tokens in JSON or text audit output
test('adversarial 3: outputs command-class tokens only and never echoes raw args or secrets', () => {
	const root = kitTemp.makeTemp('u4-adv3-');
	try {
		const tx = path.join(root, 'transcript.jsonl');
		const secrets = [
			['sk-', 'live-SUPERSECRET999'].join(''),
			['ghp', '_SecretToken1234567890abcdef'].join(''),
			['github_', 'pat_TopSecretValue999'].join(''),
			['AKIA', 'IOSFODNN7TESTKEY'].join(''),
			'TOP_SECRET_ARG_VALUE',
			'C:\\Private\\Vault\\creds.txt',
		];
		writeJsonl(tx, [
			...makeTranscriptPair(
				's1',
				'Bash',
				{ command: `API_KEY=${secrets[0]} curl -H "Authorization: Bearer ${secrets[1]}" https://api.example.com/${secrets[4]}` },
				'2026-12-24T13:00:00.000Z',
				'2026-12-24T13:00:00.400Z',
			),
			...makeTranscriptPair(
				's2',
				'PowerShell',
				{ command: `$env:GH_TOKEN="${secrets[2]}"; Get-ChildItem "${secrets[5]}"` },
				'2026-12-24T13:00:01.000Z',
				'2026-12-24T13:00:01.500Z',
			),
			...makeTranscriptPair(
				's3',
				'Bash',
				{ command: `node -e "console.log('${secrets[3]}')"` },
				'2026-12-24T13:00:02.000Z',
				'2026-12-24T13:00:02.250Z',
			),
		]);

		const jsonRes = runAudit(['--transcript', tx, '--json']);
		assert.equal(jsonRes.status, 0, jsonRes.stderr);
		const textRes = runAudit(['--transcript', tx]);
		assert.equal(textRes.status, 0, textRes.stderr);

		const combined = `${jsonRes.stdout}\n${jsonRes.stderr}\n${textRes.stdout}\n${textRes.stderr}`;
		for (const secret of secrets) {
			assert.equal(combined.includes(secret), false, `output must never contain secret: ${secret}`);
		}
		// Pure ASCII output check.
		assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(combined), false, 'output must be pure ASCII');

		const out = JSON.parse(jsonRes.stdout);
		assert.ok(out.toolClasses['Bash:curl'], 'expected Bash:curl class token');
		assert.ok(out.toolClasses['PowerShell:Get-ChildItem'], 'expected PowerShell:Get-ChildItem class token');
		assert.ok(out.toolClasses['Bash:node:eval'], 'expected Bash:node:eval class token');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 11 (Adversarial 4): strictly read-only with zero file edits and no rollback latch (NG #474, #477).
// why: guards rule:outward-acts by verifying the latency auditor performs zero file writes or repo mutations
test('adversarial 4: read-only execution leaves repo and logs untouched with rollbackLatchPath null', () => {
	const root = kitTemp.makeTemp('u4-adv4-');
	try {
		const gitDir = path.join(root, '.git');
		const guardLog = path.join(gitDir, 'kit-guard-latency.log');
		const tx = path.join(root, 'transcript.jsonl');
		writeJsonl(guardLog, [{ hook: 'owner-proof.cjs', tool: 'Bash', ms: 1500 }]);
		writeJsonl(tx, [
			...makeTranscriptPair('t1', 'Bash', { command: 'git diff' }, '2026-12-24T14:00:00.000Z', '2026-12-24T14:00:03.000Z'),
		]);

		const beforeGuard = fs.readFileSync(guardLog, 'utf8');
		const beforeTx = fs.readFileSync(tx, 'utf8');
		const beforeEntries = fs.readdirSync(root).sort();
		const beforeGitEntries = fs.readdirSync(gitDir).sort();

		const res = runAudit(['--repo', root, '--transcript', tx, '--json']);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.advisory, true);
		assert.equal(out.rollbackLatchPath, null);
		assert.equal(out.flaggedHooks.length, 1);

		assert.equal(fs.readFileSync(guardLog, 'utf8'), beforeGuard);
		assert.equal(fs.readFileSync(tx, 'utf8'), beforeTx);
		assert.deepEqual(fs.readdirSync(root).sort(), beforeEntries);
		assert.deepEqual(fs.readdirSync(gitDir).sort(), beforeGitEntries);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// Fixture 12 (Adversarial 5): banned mutation flags are refused with zero side effects (NG #474).
// why: guards rule:outward-acts by ensuring banned auto-PR or edit flags are rejected without side effects
test('adversarial 5: refuses banned mutation flags with non-zero exit and zero side effects', () => {
	const root = kitTemp.makeTemp('u4-adv5-');
	try {
		const guardLog = path.join(root, 'kit-guard-latency.log');
		writeJsonl(guardLog, [{ hook: 'owner-proof.cjs', tool: 'Bash', ms: 1500 }]);
		const before = fs.readFileSync(guardLog, 'utf8');

		for (const badFlag of ['--auto-pr', '--auto-merge', '--fix', '--write']) {
			const res = runAudit(['--guard-log', guardLog, badFlag]);
			assert.equal(res.status, 2, `expected exit 2 for banned flag ${badFlag}`);
			assert.match(res.stderr, /read-only|unknown|banned/i);
		}
		assert.equal(fs.readFileSync(guardLog, 'utf8'), before);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
