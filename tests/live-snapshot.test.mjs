// Consolidation Target 3 (v2.6.6 U1): user/kit-tools/live-snapshot.mjs, the unified single-pass read-only snapshot
// reader over the 7 shared live logs in <commonDir>. Built on safe-read.mjs (512 KiB ceiling, O_NOFOLLOW,
// hasSymlinkAncestor, lstat/fstat dev/ino + nlink===1, scrubText) so Wave 2 stream-readers and gap-telemetry read
// those 7 logs once and emit identical numbers with zero writes, zero network, and zero secret or host-path leaks.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './harness.mjs';
import {
	LIVE_LOG_FILES,
	LIVE_LOG_KEYS,
	LIVE_SNAPSHOT_MAX_BYTES,
	LIVE_SNAPSHOT_ROLLBACK_CONFIG,
	LIVE_SNAPSHOT_SCHEMA_VERSION,
	REDACTED_PATH,
	REDACTED_SECRET,
	TRAVERSAL_PATH_RE,
	isLiveSnapshot,
	readLiveSnapshot,
	readSafeJson,
	readSafeJsonl,
	readSafeTextLog,
	resolveLiveSnapshot,
	scrubLiveText,
	scrubValue,
} from '../user/kit-tools/live-snapshot.mjs';

function mkTempDir(prefix = 'live-snapshot-') {
	return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sha16(text) {
	return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

function linkPath(target, at, kind) {
	try {
		fs.symlinkSync(target, at, kind === 'dir' ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
		return true;
	} catch {
		return false;
	}
}

// why: guards rule:security-standards live-snapshot exports exact 7 live logs, 512 KiB ceiling, and null rollbackLatchPath
test('exports canonical 7 live log definitions, 512 KiB cap, and read-only null rollback config', () => {
	assert.equal(LIVE_SNAPSHOT_SCHEMA_VERSION, 1);
	assert.equal(LIVE_SNAPSHOT_MAX_BYTES, 512 * 1024);
	assert.equal(LIVE_SNAPSHOT_ROLLBACK_CONFIG.rollbackLatchPath, null);
	assert.equal(Object.isFrozen(LIVE_SNAPSHOT_ROLLBACK_CONFIG), true);
	assert.equal(Object.isFrozen(LIVE_LOG_FILES), true);
	assert.equal(Object.isFrozen(LIVE_LOG_KEYS), true);
	assert.deepEqual(LIVE_LOG_KEYS, [
		'events',
		'leases',
		'sweepApprovals',
		'laneState',
		'spendState',
		'mergeGate',
		'fixRounds',
	]);
	const expectedFiles = {
		events: { filename: 'kit-events.jsonl', format: 'jsonl' },
		leases: { filename: 'kit-leases.json', format: 'json' },
		sweepApprovals: { filename: 'kit-sweep-approvals.jsonl', format: 'jsonl' },
		laneState: { filename: 'kit-lane-state.json', format: 'json' },
		spendState: { filename: 'kit-spend-state.json', format: 'json' },
		mergeGate: { filename: 'kit-merge-gate.log', format: 'text' },
		fixRounds: { filename: 'kit-fix-rounds.jsonl', format: 'jsonl' },
	};
	for (const [key, spec] of Object.entries(expectedFiles)) {
		assert.equal(LIVE_LOG_FILES[key].key, key);
		assert.equal(LIVE_LOG_FILES[key].filename, spec.filename);
		assert.equal(LIVE_LOG_FILES[key].format, spec.format);
		assert.equal(Object.isFrozen(LIVE_LOG_FILES[key]), true);
	}
	assert.ok(TRAVERSAL_PATH_RE instanceof RegExp);
	assert.equal(TRAVERSAL_PATH_RE.global, false);
	assert.equal(typeof REDACTED_SECRET, 'string');
	assert.equal(typeof REDACTED_PATH, 'string');
});

// why: catches redundant disk reads or number drift between Wave 2 stream-readers and gap-telemetry across all 7 live logs
test('readLiveSnapshot reads all 7 live logs once with single-pass parity, lineSha16s, and resolveLiveSnapshot reuse', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'git-common');
		fs.mkdirSync(common, { recursive: true });
		const tNow = Date.parse('2026-12-30T10:00:00.000Z');
		const winContract = ['C:', 'Users', 'alice', 'worktrees', 'reports', 'sweeps', '2026-12-30-v2.6.6-contract.json'].join('\\');
		const approvalLine = JSON.stringify({
			time: '2026-12-30T09:50:00.000Z',
			kind: 'owner-yes',
			contract: winContract,
			agents: 3,
			decision: 'approved',
		});

		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [
			JSON.stringify({ kind: 'spawn', at: '2026-12-30T09:40:00.000Z', role: 'builder', unit: 'U1', msg: 'start U1' }),
			JSON.stringify({ kind: 'unit-close', at: '2026-12-30T09:45:00.000Z', unit: 'U1', msg: 'closed U1' }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [{ id: 'checker-1', role: 'checker', unit: 'U1', expiresAtMs: tNow + 600000 }],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), approvalLine + '\n');
		fs.writeFileSync(path.join(common, 'kit-lane-state.json'), JSON.stringify({
			epoch: 4,
			lanes: { L1: { lane: 'L1', role: 'builder', units: 1, files: ['user/kit-tools/live-snapshot.mjs'], status: 'active' } },
			flushHistory: [],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-spend-state.json'), JSON.stringify({
			run: 'run-42',
			runSpawns: 4,
			usdRun: 2.5,
			apiUsdRun: 1.5,
			subEqUsdRun: 1.0,
			heads: { c357e6cb552d: 2 },
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-merge-gate.log'), [
			'2026-12-30T09:51:00Z ARMED https://github.com/owner/repo/pull/124 c357e6cb552d51aff28bad605e64fc34ad0b7f8c required=ci',
			'2026-12-30T09:52:00Z DISARMED 124',
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-fix-rounds.jsonl'), JSON.stringify({
			at: '2026-12-30T09:53:00.000Z',
			runId: 'ci-1',
			logicalId: 'ciFix',
			kind: 'ciFix',
			attempt: 1,
			limit: 2,
			source: 'ci-fix',
		}) + '\n');

		const openedCounts = Object.create(null);
		const spyFs = {
			lstatSync: (...a) => fs.lstatSync(...a),
			readlinkSync: (...a) => fs.readlinkSync(...a),
			realpathSync: fs.realpathSync,
			statSync: (...a) => fs.statSync(...a),
			openSync: (file, ...rest) => {
				const base = path.basename(String(file));
				openedCounts[base] = (openedCounts[base] || 0) + 1;
				return fs.openSync(file, ...rest);
			},
			fstatSync: (...a) => fs.fstatSync(...a),
			readSync: (...a) => fs.readSync(...a),
			closeSync: (...a) => fs.closeSync(...a),
		};

		const snap = readLiveSnapshot({ commonDir: common, repoRoot: dir, nowMs: tNow, fs: spyFs });
		assert.equal(isLiveSnapshot(snap), true);
		assert.equal(snap.schemaVersion, 1);
		assert.equal(snap.readOnly, true);
		assert.equal(snap.rollbackLatchPath, null);
		assert.equal(snap.capturedAtMs, tNow);
		assert.equal(snap.capturedAt, '2026-12-30T10:00:00.000Z');
		assert.equal(snap.maxBytes, LIVE_SNAPSHOT_MAX_BYTES);

		// Every one of the 7 files is opened exactly once in a single pass.
		for (const spec of Object.values(LIVE_LOG_FILES)) {
			assert.equal(openedCounts[spec.filename], 1, `${spec.filename} opened once`);
			const entry = snap.logs[spec.key];
			assert.equal(entry.present, true);
			assert.equal(entry.missing, false);
			assert.equal(entry.symlinkBlocked, false);
			assert.equal(entry.readError, null);
			assert.equal(entry.truncated, false);
			assert.ok(entry.bytes > 0);
		}

		assert.equal(snap.logs.events.rows.length, 2);
		assert.equal(snap.logs.events.rows[0].kind, 'spawn');
		assert.equal(snap.logs.leases.data.leases.length, 1);
		assert.equal(snap.logs.leases.data.leases[0].id, 'checker-1');
		assert.equal(snap.logs.sweepApprovals.rows.length, 1);
		assert.equal(snap.logs.sweepApprovals.rows[0].contract, '2026-12-30-v2.6.6-contract.json');
		assert.deepEqual(snap.logs.sweepApprovals.lineSha16s, [sha16(approvalLine)]);
		assert.equal(snap.logs.laneState.data.epoch, 4);
		assert.equal(snap.logs.spendState.data.usdRun, 2.5);
		assert.equal(snap.logs.mergeGate.lines.length, 2);
		assert.equal(snap.logs.fixRounds.rows.length, 1);
		assert.equal(snap.logs.fixRounds.rows[0].runId, 'ci-1');

		assert.equal(snap.summary.totalFiles, 7);
		assert.equal(snap.summary.presentCount, 7);
		assert.equal(snap.summary.missingCount, 0);
		assert.equal(snap.summary.symlinkBlockedCount, 0);
		assert.equal(snap.summary.readErrorCount, 0);
		assert.equal(snap.summary.truncatedCount, 0);
		assert.equal(snap.summary.skippedLines, 0);
		assert.equal(snap.summary.symlinkBlocked, false);
		assert.equal(snap.summary.truncated, false);
		assert.equal(snap.summary.readError, null);
		assert.deepEqual(snap.summary.readErrors, {});

		// Passing the pre-read snapshot through resolveLiveSnapshot performs zero extra file opens.
		const reusedA = resolveLiveSnapshot({ snapshot: snap, commonDir: common, fs: spyFs });
		const reusedB = resolveLiveSnapshot({ snapshot: snap, common: common, fs: spyFs });
		assert.equal(reusedA, snap);
		assert.equal(reusedB, snap);
		for (const spec of Object.values(LIVE_LOG_FILES)) {
			assert.equal(openedCounts[spec.filename], 1, `${spec.filename} still opened only once`);
		}
		// Serialized snapshot leaks no host paths from commonDir, repoRoot, or winContract.
		const dumped = JSON.stringify(snap);
		assert.equal(dumped.includes('alice'), false);
		assert.equal(dumped.includes('git-common'), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards 512 KiB cap bounds JSONL/text tails and rejects oversized JSON with FILE_OVERSIZE
test('enforces 512 KiB cap: oversized JSON fails closed with FILE_OVERSIZE, oversized JSONL/text truncate cleanly', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'common');
		fs.mkdirSync(common, { recursive: true });

		// Oversized JSON (> 512 KiB) must not be parsed and must report truncated + FILE_OVERSIZE.
		const bigJson = JSON.stringify({ leases: [], pad: 'x'.repeat(LIVE_SNAPSHOT_MAX_BYTES + 1024) });
		fs.writeFileSync(path.join(common, 'kit-leases.json'), bigJson);

		// Oversized lane state against custom smaller cap (16384 B).
		fs.writeFileSync(path.join(common, 'kit-lane-state.json'), JSON.stringify({ epoch: 1, pad: 'y'.repeat(17000) }));

		// Oversized JSONL (> 512 KiB): default tail mode keeps recent valid rows within <= 512 KiB.
		const padRow = JSON.stringify({ time: '2026-12-30T10:00:00Z', kind: 'decision', decision: 'approved', pad: 'z'.repeat(200) }) + '\n';
		const repeatRows = Math.ceil((LIVE_SNAPSHOT_MAX_BYTES + 8192) / padRow.length);
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), padRow.repeat(repeatRows));

		// Oversized plain-text log (> 512 KiB): default tail mode keeps trailing lines within <= 512 KiB.
		const gateLine = '2026-12-30T10:00:00Z ARMED https://github.com/owner/repo/pull/124 c357e6cb552d51aff28bad605e64fc34ad0b7f8c required=ci\n';
		const repeatGate = Math.ceil((LIVE_SNAPSHOT_MAX_BYTES + 8192) / gateLine.length);
		fs.writeFileSync(path.join(common, 'kit-merge-gate.log'), gateLine.repeat(repeatGate));

		// Caller asking for 10 MiB is still clamped to 512 KiB.
		const snap = readLiveSnapshot({
			commonDir: common,
			maxBytes: 10 * 1024 * 1024,
			laneStateMaxBytes: 16384,
		});
		assert.equal(snap.maxBytes, LIVE_SNAPSHOT_MAX_BYTES);

		assert.equal(snap.logs.leases.present, true);
		assert.equal(snap.logs.leases.truncated, true);
		assert.equal(snap.logs.leases.readError, 'FILE_OVERSIZE');
		assert.equal(snap.logs.leases.symlinkBlocked, false);
		assert.equal(snap.logs.leases.data, null);
		assert.equal(snap.logs.leases.bytes, 0);

		assert.equal(snap.logs.laneState.present, true);
		assert.equal(snap.logs.laneState.truncated, true);
		assert.equal(snap.logs.laneState.readError, 'FILE_OVERSIZE');
		assert.equal(snap.logs.laneState.data, null);

		assert.equal(snap.logs.sweepApprovals.present, true);
		assert.equal(snap.logs.sweepApprovals.truncated, true);
		assert.equal(snap.logs.sweepApprovals.readError, null);
		assert.equal(snap.logs.sweepApprovals.symlinkBlocked, false);
		assert.ok(snap.logs.sweepApprovals.bytes <= LIVE_SNAPSHOT_MAX_BYTES);
		assert.ok(snap.logs.sweepApprovals.rows.length > 0);
		assert.equal(snap.logs.sweepApprovals.rows.length, snap.logs.sweepApprovals.lineSha16s.length);

		assert.equal(snap.logs.mergeGate.present, true);
		assert.equal(snap.logs.mergeGate.truncated, true);
		assert.equal(snap.logs.mergeGate.readError, null);
		assert.ok(snap.logs.mergeGate.bytes <= LIVE_SNAPSHOT_MAX_BYTES);
		assert.ok(snap.logs.mergeGate.lines.length > 0);

		assert.equal(snap.summary.truncated, true);
		assert.equal(snap.summary.truncatedCount, 4);
		assert.equal(snap.summary.readError, 'FILE_OVERSIZE');
		assert.equal(snap.summary.symlinkBlocked, false);

		// Strict tailOnOversize: false refuses oversized JSONL with FILE_OVERSIZE and 0 rows.
		const strictJsonl = readSafeJsonl(path.join(common, 'kit-sweep-approvals.jsonl'), {
			stopAt: common,
			tailOnOversize: false,
		});
		assert.equal(strictJsonl.truncated, true);
		assert.equal(strictJsonl.readError, 'FILE_OVERSIZE');
		assert.equal(strictJsonl.symlinkBlocked, false);
		assert.deepEqual(strictJsonl.rows, []);
		assert.equal(strictJsonl.bytes, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards symlinks, junctions, and hardlinks fail closed as symlinkBlocked separate from readError
test('blocks symlinks, junctions, and hardlinks as symlinkBlocked while reporting corrupt JSON and dir faults as readError', { windows: 'also' }, () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'common');
		fs.mkdirSync(common, { recursive: true });

		// Hardlink (nlink === 2) works unprivileged on Windows and POSIX.
		const extTarget = path.join(dir, 'outside-merge.log');
		fs.writeFileSync(extTarget, '2026-12-30T10:00:00Z ARMED https://github.com/o/r/pull/1 c357e6cb552d51aff28bad605e64fc34ad0b7f8c\n');
		fs.linkSync(extTarget, path.join(common, 'kit-merge-gate.log'));

		// Corrupt JSON file -> readError: INVALID_JSON, symlinkBlocked: false.
		fs.writeFileSync(path.join(common, 'kit-spend-state.json'), '{not-valid-json');

		// Directory at a log file path -> readError: NOT_REGULAR_FILE, symlinkBlocked: false.
		fs.mkdirSync(path.join(common, 'kit-leases.json'));

		const snap = readLiveSnapshot({ commonDir: common });
		assert.equal(snap.logs.mergeGate.symlinkBlocked, true);
		assert.equal(snap.logs.mergeGate.readError, null);
		assert.deepEqual(snap.logs.mergeGate.lines, []);

		assert.equal(snap.logs.spendState.symlinkBlocked, false);
		assert.equal(snap.logs.spendState.readError, 'INVALID_JSON');
		assert.equal(snap.logs.spendState.data, null);

		assert.equal(snap.logs.leases.symlinkBlocked, false);
		assert.equal(snap.logs.leases.readError, 'NOT_REGULAR_FILE');
		assert.equal(snap.logs.leases.data, null);

		assert.equal(snap.summary.symlinkBlocked, true);
		assert.equal(snap.summary.symlinkBlockedCount, 1);
		assert.equal(snap.summary.readErrorCount, 2);
		assert.equal(snap.summary.readErrors.leases, 'NOT_REGULAR_FILE');
		assert.equal(snap.summary.readErrors.spendState, 'INVALID_JSON');

		// Directory junction as commonDir blocks all 7 logs as symlinkBlocked without readError.
		const realOutside = path.join(dir, 'real-outside');
		fs.mkdirSync(realOutside, { recursive: true });
		fs.writeFileSync(path.join(realOutside, 'kit-events.jsonl'), JSON.stringify({ kind: 'spawn', at: '2026-12-30T10:00:00Z' }) + '\n');
		const juncCommon = path.join(dir, 'junc-common');
		assert.equal(linkPath(realOutside, juncCommon, 'dir'), true);
		const juncSnap = readLiveSnapshot({ commonDir: juncCommon });
		assert.equal(juncSnap.summary.symlinkBlocked, true);
		assert.equal(juncSnap.summary.symlinkBlockedCount, 7);
		assert.equal(juncSnap.summary.readError, null);
		assert.deepEqual(juncSnap.logs.events.rows, []);

		// Symlinked file when OS allows it (or ELOOP + TOCTOU dev/ino swap via opts.fs seam).
		const symFile = path.join(common, 'sym-events.jsonl');
		const realFile = path.join(dir, 'real-events.jsonl');
		fs.writeFileSync(realFile, JSON.stringify({ kind: 'spawn', at: '2026-12-30T10:00:00Z' }) + '\n');
		if (linkPath(realFile, symFile, 'file')) {
			const symRes = readSafeJsonl(symFile, { stopAt: common });
			assert.equal(symRes.symlinkBlocked, true);
			assert.equal(symRes.readError, null);
			assert.deepEqual(symRes.rows, []);
		}

		// Explicit opts.fs seam proves O_NOFOLLOW ELOOP -> symlinkBlocked and TOCTOU ino swap -> readError: FILE_CHANGED.
		const target = path.join(common, 'kit-fix-rounds.jsonl');
		const plainStat = (over = {}) => ({ isSymbolicLink: () => false, isFile: () => true, nlink: 1, size: 12, dev: 1, ino: 10, ...over });
		const mockBase = (over = {}) => ({
			lstatSync: (p) => (path.resolve(p) === path.resolve(target) ? plainStat() : { isSymbolicLink: () => false, isDirectory: () => true }),
			readlinkSync: () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); },
			openSync: () => 99,
			fstatSync: () => plainStat(),
			readSync: (_fd, buf) => { buf.write('{"kind":"a"}'); return 12; },
			closeSync: () => {},
			...over,
		});
		const eloopRes = readSafeJsonl(target, {
			stopAt: common,
			fs: mockBase({ openSync: () => { throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' }); } }),
		});
		assert.equal(eloopRes.symlinkBlocked, true);
		assert.equal(eloopRes.readError, null);

		const swapRes = readSafeJsonl(target, {
			stopAt: common,
			fs: mockBase({ fstatSync: () => plainStat({ ino: 999 }) }),
		});
		assert.equal(swapRes.symlinkBlocked, false);
		assert.equal(swapRes.readError, 'FILE_CHANGED');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches crashes or wrong skippedLines counts on 30 percent corrupt JSONL logs with torn tails
test('tolerates 30 percent corrupt JSONL lines and torn tails with exact skippedLines and truncated flags', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'common');
		fs.mkdirSync(common, { recursive: true });

		// 7 valid objects + 2 corrupt lines + 1 JSON array (not object) + 1 torn tail without newline.
		const good = Array.from({ length: 7 }, (_, i) => JSON.stringify({
			kind: 'spawn',
			at: `2026-12-30T10:0${i}:00Z`,
			unit: `U${i + 1}`,
			role: 'builder',
		}));
		const bad = ['{corrupt-line-1', 'plain-garbage-2', '["array-not-object"]'];
		const torn = '{"kind":"spawn","at":"2026-12-30T10:09:00Z","unit":"U9"';
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [...good, ...bad].join('\n') + '\n' + torn);

		// 7 valid + 3 corrupt ending cleanly with newline (not a torn tail).
		fs.writeFileSync(path.join(common, 'kit-fix-rounds.jsonl'), [...good, ...bad].join('\n') + '\n');

		// Single valid line with no trailing newline (valid, not torn).
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), JSON.stringify({ kind: 'decision', decision: 'approved' }));

		const snap = readLiveSnapshot({ commonDir: common });

		assert.equal(snap.logs.events.rows.length, 7);
		assert.equal(snap.logs.events.skippedLines, 4);
		assert.equal(snap.logs.events.tornTail, true);
		assert.equal(snap.logs.events.truncated, true);
		assert.equal(snap.logs.events.readError, null);

		assert.equal(snap.logs.fixRounds.rows.length, 7);
		assert.equal(snap.logs.fixRounds.skippedLines, 3);
		assert.equal(snap.logs.fixRounds.tornTail, false);
		assert.equal(snap.logs.fixRounds.truncated, false);
		assert.equal(snap.logs.fixRounds.readError, null);

		assert.equal(snap.logs.sweepApprovals.rows.length, 1);
		assert.equal(snap.logs.sweepApprovals.skippedLines, 0);
		assert.equal(snap.logs.sweepApprovals.tornTail, false);
		assert.equal(snap.logs.sweepApprovals.truncated, false);

		assert.equal(snap.summary.skippedLines, 7);
		assert.equal(snap.summary.truncated, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards secrets, host paths, traversal segments, and non-ASCII are scrubbed with zero leaks
test('scrubs secrets (sk-ant, ghp, glpat), host paths, and traversal paths across JSONL, JSON, and text logs', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'common');
		fs.mkdirSync(common, { recursive: true });

		const fakeAnt = ['sk', 'ant', 'api03', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('-');
		const fakeGh = ['ghp', 'B'.repeat(34)].join('_');
		const fakeGl = ['glpat', 'C'.repeat(24)].join('-');
		const winPath = ['C:', 'Users', 'Alice', 'work', 'secret.txt'].join('\\');
		const unixPath = ['', 'home', 'bob', 'repo', 'key.txt'].join('/');
		const uncPath = ['\\\\', 'fileserver', '\\share\\private\\a.log'].join('');
		const travUnix = ['..', '..', 'etc', 'passwd'].join('/');
		const travWin = ['..', '..', 'Windows', 'System32', 'config'].join('\\');

		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), JSON.stringify({
			kind: 'fence-expand',
			at: '2026-12-30T10:00:00Z',
			file: travUnix,
			msg: `tok ${fakeAnt} ${fakeGh} ${fakeGl} at ${winPath} and ${unixPath} range c357e6cb..HEAD`,
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [{ id: `slot-${fakeGh}`, role: 'builder', note: `${uncPath} ${travWin} \u2603` }],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-merge-gate.log'), [
			`2026-12-30T10:00:00Z ARMED https://github.com/o/r/pull/5 c357e6cb552d51aff28bad605e64fc34ad0b7f8c ${fakeAnt} ${travUnix}`,
		].join('\n') + '\n');

		const snap = readLiveSnapshot({ commonDir: common });
		const serialized = JSON.stringify(snap);

		for (const forbidden of [fakeAnt, fakeGh, fakeGl, 'Alice', 'bob', 'fileserver', 'etc/passwd', '../', '..\\', 'System32']) {
			assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
		}
		assert.equal(/^[\x20-\x7e]*$/.test(serialized), true, 'serialized snapshot is pure printable ASCII');
		assert.ok(serialized.includes(REDACTED_SECRET));
		assert.ok(serialized.includes(REDACTED_PATH));
		// Benign git commit ranges without slash/backslash around .. stay intact.
		assert.ok(snap.logs.events.rows[0].msg.includes('c357e6cb..HEAD'));

		// Direct helper checks: scrubLiveText and scrubValue guard against prototype keys and deep nesting.
		assert.equal(scrubLiveText(`open ${travUnix} then v2.6.5..v2.6.6`), `open ${REDACTED_PATH} then v2.6.5..v2.6.6`);
		const protoObj = JSON.parse('{"__proto__":{"polluted":true},"prototype":{"bad":1},"ok":"' + fakeGl + '"}');
		const cleaned = scrubValue(protoObj);
		assert.equal(Object.hasOwn(cleaned, '__proto__'), false);
		assert.equal(Object.hasOwn(cleaned, 'prototype'), false);
		assert.equal(cleaned.ok, REDACTED_SECRET);
		assert.equal(({}).polluted, undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches errors or false symlink blocks when live log files or commonDir are missing
test('handles missing files, empty commonDir, and null commonDir cleanly with zero errors', () => {
	const dir = mkTempDir();
	try {
		const emptyCommon = path.join(dir, 'empty-common');
		fs.mkdirSync(emptyCommon, { recursive: true });
		const absentCommon = path.join(dir, 'does-not-exist');

		for (const target of [emptyCommon, absentCommon, null, '']) {
			const snap = readLiveSnapshot({ commonDir: target });
			assert.equal(isLiveSnapshot(snap), true);
			assert.equal(snap.summary.totalFiles, 7);
			assert.equal(snap.summary.presentCount, 0);
			assert.equal(snap.summary.missingCount, 7);
			assert.equal(snap.summary.symlinkBlocked, false);
			assert.equal(snap.summary.readError, null);
			assert.equal(snap.summary.truncated, false);
			assert.equal(snap.summary.skippedLines, 0);
			for (const key of LIVE_LOG_KEYS) {
				const e = snap.logs[key];
				assert.equal(e.missing, true);
				assert.equal(e.present, false);
				assert.equal(e.symlinkBlocked, false);
				assert.equal(e.readError, null);
				assert.equal(e.truncated, false);
				assert.equal(e.bytes, 0);
			}
		}

		// Direct helpers also return clean missing entries.
		assert.equal(readSafeJson(path.join(emptyCommon, 'missing.json'), { stopAt: emptyCommon }).missing, true);
		assert.equal(readSafeTextLog(path.join(emptyCommon, 'missing.log'), { stopAt: emptyCommon }).missing, true);
		assert.equal(readSafeJsonl(path.join(emptyCommon, 'missing.jsonl'), { stopAt: emptyCommon }).missing, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards live-snapshot performs zero filesystem writes, zero network calls, and is pure ASCII
test('guarantees read-only operation with zero writes and pure ASCII source', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'ro-common');
		fs.mkdirSync(common, { recursive: true });
		const evFile = path.join(common, 'kit-events.jsonl');
		fs.writeFileSync(evFile, JSON.stringify({ kind: 'spawn', at: '2026-12-30T10:00:00Z', unit: 'U1' }) + '\n');

		const beforeEntries = fs.readdirSync(common).sort();
		const beforeContent = fs.readFileSync(evFile, 'utf8');
		const snap = readLiveSnapshot({ commonDir: common, repoRoot: dir });
		const afterEntries = fs.readdirSync(common).sort();
		const afterContent = fs.readFileSync(evFile, 'utf8');

		assert.deepEqual(afterEntries, beforeEntries);
		assert.equal(afterContent, beforeContent);
		assert.equal(snap.readOnly, true);
		assert.equal(snap.rollbackLatchPath, null);

		const srcPath = path.resolve('user', 'kit-tools', 'live-snapshot.mjs');
		const src = fs.readFileSync(srcPath, 'utf8');
		assert.equal(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(src), true, 'live-snapshot.mjs is 100% pure ASCII');
		for (const forbiddenCall of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'spawnSync', 'fetch(']) {
			assert.equal(src.includes(forbiddenCall), false, `read-only module must not call ${forbiddenCall}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
