// Consolidation Target 3 (v2.6.6 U1): user/kit-tools/live-snapshot.mjs, the unified single-pass read-only snapshot
// reader over the 7 shared live logs in <commonDir>. Built on safe-read.mjs (512 KiB ceiling, O_NOFOLLOW,
// hasSymlinkAncestor, lstat/fstat dev/ino + nlink===1, scrubText) so Wave 2 stream-readers and gap-telemetry read
// those 7 logs once and emit identical numbers with zero writes, zero network, and zero secret or host-path leaks.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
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
	return fs.realpathSync.native(kitTemp.makeTemp(prefix));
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

		// Single line with no trailing newline is ignored as an in-progress torn tail (R2.F5).
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), JSON.stringify({ kind: 'decision', decision: 'approved' }));

		const snap = readLiveSnapshot({ commonDir: common });

		assert.equal(snap.logs.events.rows.length, 7);
		assert.equal(snap.logs.events.skippedLines, 3);
		assert.equal(snap.logs.events.tornTail, true);
		assert.equal(snap.logs.events.truncated, true);
		assert.equal(snap.logs.events.readError, null);

		assert.equal(snap.logs.fixRounds.rows.length, 7);
		assert.equal(snap.logs.fixRounds.skippedLines, 3);
		assert.equal(snap.logs.fixRounds.tornTail, false);
		assert.equal(snap.logs.fixRounds.truncated, false);
		assert.equal(snap.logs.fixRounds.readError, null);

		assert.equal(snap.logs.sweepApprovals.rows.length, 0);
		assert.deepEqual(snap.logs.sweepApprovals.lineSha16s, []);
		assert.equal(snap.logs.sweepApprovals.skippedLines, 0);
		assert.equal(snap.logs.sweepApprovals.tornTail, true);
		assert.equal(snap.logs.sweepApprovals.truncated, true);

		assert.equal(snap.summary.skippedLines, 6);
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

// why: catches R2.F5 unterminated JSONL tail leaks, R9.F2 contractId collisions, R9.F3 CRLF sha16 drift, and R9.F6 raw error leaks
test('ignores unterminated JSONL tails, emits contractId across worktrees, hashes CRLF raw bytes, and maps non-SafeReadError to READ_FAULT', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'common');
		fs.mkdirSync(common, { recursive: true });

		// R2.F5: unterminated trailing valid JSON line and unterminated partial line are both ignored as torn tails.
		const validLine = JSON.stringify({ kind: 'spawn', seq: 1 });
		const unterminatedValid = JSON.stringify({ kind: 'spawn', seq: 2 });
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), `${validLine}\n${unterminatedValid}`);
		fs.writeFileSync(path.join(common, 'kit-fix-rounds.jsonl'), `${validLine}\n{corrupt-terminated\n{"partial":true`);

		// R9.F2: same-basename contracts in two different worktrees keep basename contract + distinct non-reversible contractId.
		const contractA = ['C:', 'Users', 'alice', 'wt-alpha', 'reports', '2026-12-30-v2.6.6-contract.json'].join('\\');
		const contractB = ['C:', 'Users', 'bob', 'wt-beta', 'reports', '2026-12-30-v2.6.6-contract.json'].join('\\');
		const rowA = JSON.stringify({ kind: 'owner-yes', contract: contractA, decision: 'approved' });
		const rowB = JSON.stringify({ kind: 'owner-yes', contract: contractB, decision: 'approved' });
		// R9.F3: CRLF-delimited JSONL must hash raw split('\n') line including trailing \r.
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), `${rowA}\r\n${rowB}\r\n`);

		const snap = readLiveSnapshot({ commonDir: common });

		// R2.F5 assertions
		assert.equal(snap.logs.events.rows.length, 1);
		assert.equal(snap.logs.events.rows[0].seq, 1);
		assert.deepEqual(snap.logs.events.lineSha16s, [sha16(validLine)]);
		assert.equal(snap.logs.events.tornTail, true);
		assert.equal(snap.logs.events.truncated, true);
		assert.equal(snap.logs.events.skippedLines, 0);

		assert.equal(snap.logs.fixRounds.rows.length, 1);
		assert.equal(snap.logs.fixRounds.tornTail, true);
		assert.equal(snap.logs.fixRounds.truncated, true);
		assert.equal(snap.logs.fixRounds.skippedLines, 1);

		// R9.F2 assertions
		assert.equal(snap.logs.sweepApprovals.rows.length, 2);
		assert.equal(snap.logs.sweepApprovals.rows[0].contract, '2026-12-30-v2.6.6-contract.json');
		assert.equal(snap.logs.sweepApprovals.rows[1].contract, '2026-12-30-v2.6.6-contract.json');
		assert.equal(snap.logs.sweepApprovals.rows[0].contractId, sha16(contractA));
		assert.equal(snap.logs.sweepApprovals.rows[1].contractId, sha16(contractB));
		assert.notEqual(snap.logs.sweepApprovals.rows[0].contractId, snap.logs.sweepApprovals.rows[1].contractId);
		const dumped = JSON.stringify(snap.logs.sweepApprovals);
		assert.equal(dumped.includes('alice'), false);
		assert.equal(dumped.includes('bob'), false);
		assert.equal(dumped.includes('wt-alpha'), false);
		assert.equal(dumped.includes('wt-beta'), false);

		// R9.F3 assertions: CRLF lineSha16s hashes raw line including trailing \r
		assert.deepEqual(snap.logs.sweepApprovals.lineSha16s, [sha16(`${rowA}\r`), sha16(`${rowB}\r`)]);

		// R9.F6 assertions: non-SafeReadError maps to opaque static 'READ_FAULT'
		const faultTarget = path.join(common, 'kit-leases.json');
		const faultFs = {
			lstatSync: () => {
				const err = new Error('unexpected host fault');
				err.code = 'E_CUSTOM_LEAK_TOKEN_999';
				throw err;
			},
			readlinkSync: () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); },
			realpathSync: () => {
				const err = new Error('unexpected realpath fault');
				err.code = 'E_CUSTOM_LEAK_TOKEN_999';
				throw err;
			},
		};
		const faultRes = readSafeJson(faultTarget, {
			stopAt: common,
			fs: {
				...faultFs,
				lstatSync: (p) => {
					if (path.resolve(p) === path.resolve(faultTarget)) {
						return { isSymbolicLink: () => false, isFile: () => true, nlink: 1, size: 10, dev: 1, ino: 2 };
					}
					return { isSymbolicLink: () => false, isDirectory: () => true };
				},
				openSync: () => {
					const err = new Error('custom non-safe error');
					err.code = 'E_CUSTOM_LEAK_TOKEN_999';
					throw err;
				},
			},
		});
		assert.equal(faultRes.readError, 'READ_FAULT');
		assert.equal(faultRes.symlinkBlocked, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R9.F4 dropped newline-boundary tail rows and R16.F3 non-monotonic tail ordering
test('tail mode keeps newest monotonic seq rows and preserves first complete row on exact newline boundary', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'common');
		fs.mkdirSync(common, { recursive: true });

		// Seed 80 fixed-width JSONL rows and text lines with monotonic seq 0..79.
		const jsonlLines = Array.from({ length: 80 }, (_, i) => JSON.stringify({
			seq: i,
			kind: 'spawn',
			pad: String(i).padStart(4, '0') + 'a'.repeat(40),
		}));
		const jsonlContent = jsonlLines.join('\n') + '\n';
		const jsonlPath = path.join(common, 'kit-events.jsonl');
		fs.writeFileSync(jsonlPath, jsonlContent);

		const textLines = Array.from({ length: 80 }, (_, i) => `2026-12-30T10:00:00Z ARMED seq=${String(i).padStart(3, '0')} pad=${'b'.repeat(30)}`);
		const textContent = textLines.join('\n') + '\n';
		const textPath = path.join(common, 'kit-merge-gate.log');
		fs.writeFileSync(textPath, textContent);

		// Case 1: Mid-line tail offset (not on \n boundary) keeps newest contiguous seqs and drops seq 0.
		const last10Bytes = Buffer.byteLength(jsonlLines.slice(70).join('\n') + '\n', 'utf8');
		const rowBytes = Buffer.byteLength(jsonlLines[79] + '\n', 'utf8');
		const midCap = last10Bytes + Math.floor(rowBytes / 2);
		const midSnap = readLiveSnapshot({ commonDir: common, maxBytes: midCap });

		const midRows = midSnap.logs.events.rows;
		assert.equal(midSnap.logs.events.truncated, true);
		assert.equal(midSnap.logs.events.readError, null);
		assert.equal(midRows.length, 10);
		assert.equal(midRows[midRows.length - 1].seq, 79);
		assert.equal(midRows[0].seq, 70);
		assert.equal(midRows.some((r) => r.seq === 0), false);
		for (let i = 1; i < midRows.length; i += 1) {
			assert.equal(midRows[i].seq, midRows[i - 1].seq + 1);
		}
		assert.deepEqual(
			midSnap.logs.events.lineSha16s,
			jsonlLines.slice(70).map((line) => sha16(line)),
		);

		const midGate = midSnap.logs.mergeGate.lines;
		assert.equal(midSnap.logs.mergeGate.truncated, true);
		assert.equal(midGate[midGate.length - 1].includes('seq=079'), true);
		assert.equal(midGate.some((l) => l.includes('seq=000')), false);

		// Case 2 (R9.F4): Exact \n-boundary tail offset preserves the first complete row in the window.
		const exactJsonlCap = last10Bytes;
		const exactJsonl = readSafeJsonl(jsonlPath, { stopAt: common, maxBytes: exactJsonlCap });
		assert.equal(exactJsonl.truncated, true);
		assert.equal(exactJsonl.rows.length, 10);
		assert.equal(exactJsonl.rows[0].seq, 70);
		assert.equal(exactJsonl.rows[9].seq, 79);
		assert.deepEqual(
			exactJsonl.lineSha16s,
			jsonlLines.slice(70).map((line) => sha16(line)),
		);

		const textRowBytes = Buffer.byteLength(textLines[0] + '\n', 'utf8');
		const exactTextCap = textRowBytes * 10;
		const exactText = readSafeTextLog(textPath, { stopAt: common, maxBytes: exactTextCap });
		assert.equal(exactText.truncated, true);
		assert.equal(exactText.lines.length, 10);
		assert.equal(exactText.lines[0].includes('seq=070'), true);
		assert.equal(exactText.lines[9].includes('seq=079'), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R9.F5 missing commonSha16 provenance and R16.F2 forged or non-idempotent resolveLiveSnapshot results
test('resolveLiveSnapshot enforces commonSha16 provenance, rejects forged snapshots, and is idempotent across fresh reads', () => {
	const dir = mkTempDir();
	try {
		const commonA = path.join(dir, 'common-a');
		const commonB = path.join(dir, 'common-b');
		fs.mkdirSync(commonA, { recursive: true });
		fs.mkdirSync(commonB, { recursive: true });

		fs.writeFileSync(path.join(commonA, 'kit-events.jsonl'), JSON.stringify({ kind: 'spawn', unit: 'UA' }) + '\n');
		fs.writeFileSync(path.join(commonB, 'kit-events.jsonl'), JSON.stringify({ kind: 'spawn', unit: 'UB' }) + '\n');

		const snapA = readLiveSnapshot({ commonDir: commonA, nowMs: 1700000000000 });
		assert.equal(snapA.commonSha16, sha16(path.resolve(commonA)));
		assert.equal(isLiveSnapshot(snapA), true);

		// Matching commonDir reuses snapA by reference.
		assert.equal(resolveLiveSnapshot({ snapshot: snapA, commonDir: commonA }), snapA);

		// Mismatched commonDir (commonSha16 mismatch) forces a fresh read from commonB.
		const resolvedB = resolveLiveSnapshot({ snapshot: snapA, commonDir: commonB, nowMs: 1700000001000 });
		assert.notEqual(resolvedB, snapA);
		assert.equal(resolvedB.commonSha16, sha16(path.resolve(commonB)));
		assert.equal(resolvedB.logs.events.rows[0].unit, 'UB');

		// Fallback paths: omitted snapshot, null snapshot, and forged/invalid snapshots all re-read fresh.
		const freshNoSnap = resolveLiveSnapshot({ commonDir: commonA, nowMs: 1700000002000 });
		assert.equal(freshNoSnap.logs.events.rows[0].unit, 'UA');
		const freshNullSnap = resolveLiveSnapshot({ snapshot: null, commonDir: commonA, nowMs: 1700000002000 });
		assert.equal(freshNullSnap.logs.events.rows[0].unit, 'UA');

		const forgedCases = [
			{ ...snapA, schemaVersion: 999 },
			{ ...snapA, readOnly: false },
			{ ...snapA, commonSha16: 'not-a-hex-token!' },
			{ ...snapA, logs: { events: snapA.logs.events } },
			{ schemaVersion: 1, readOnly: true, logs: null },
		];
		for (const forged of forgedCases) {
			assert.equal(isLiveSnapshot(forged), false);
			const res = resolveLiveSnapshot({ snapshot: forged, commonDir: commonA, nowMs: 1700000002000 });
			assert.notEqual(res, forged);
			assert.equal(res.logs.events.rows[0].unit, 'UA');
		}

		// Idempotence: two fresh reads produce deepEqual snapshots (ignoring capturedAt / capturedAtMs).
		const read1 = readLiveSnapshot({ commonDir: commonA, nowMs: 1700000003000 });
		const read2 = readLiveSnapshot({ commonDir: commonA, nowMs: 1700000009000 });
		const { capturedAt: _c1, capturedAtMs: _m1, ...rest1 } = read1;
		const { capturedAt: _c2, capturedAtMs: _m2, ...rest2 } = read2;
		assert.deepEqual(rest1, rest2);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R16.F1 unexpected writes, mutated file hashes/mtimes, disallowed imports, and R16.F5 fd leaks
test('strict read-only spyFs blocks write flags, verifies zero fd leaks, hashes all 7 logs, and allowlists imports', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'ro-all-7');
		fs.mkdirSync(common, { recursive: true });

		const payloads = {
			'kit-events.jsonl': JSON.stringify({ kind: 'spawn', unit: 'U1' }) + '\n',
			'kit-leases.json': JSON.stringify({ leases: [{ id: 'L1' }] }) + '\n',
			'kit-sweep-approvals.jsonl': JSON.stringify({ kind: 'decision', decision: 'approved' }) + '\n',
			'kit-lane-state.json': JSON.stringify({ epoch: 1, lanes: {} }) + '\n',
			'kit-spend-state.json': JSON.stringify({ run: 'r1', usdRun: 0.5 }) + '\n',
			'kit-merge-gate.log': '2026-12-30T10:00:00Z ARMED https://github.com/o/r/pull/1 c357e6cb\n',
			'kit-fix-rounds.jsonl': JSON.stringify({ runId: 'ci-1', attempt: 1 }) + '\n',
		};
		const beforeMeta = {};
		for (const [name, content] of Object.entries(payloads)) {
			const fp = path.join(common, name);
			fs.writeFileSync(fp, content);
			const st = fs.statSync(fp);
			beforeMeta[name] = {
				sha256: crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex'),
				mtimeMs: st.mtimeMs,
			};
		}

		const openFds = new Set();
		const writeMask = (fs.constants.O_WRONLY || 0)
			| (fs.constants.O_RDWR || 0)
			| (fs.constants.O_CREAT || 0)
			| (fs.constants.O_TRUNC || 0)
			| (fs.constants.O_APPEND || 0);
		// Strict RO spyFs: zero write methods exposed, write flags rejected, every fd tracked.
		const spyFs = {
			lstatSync: (...a) => fs.lstatSync(...a),
			readlinkSync: (...a) => fs.readlinkSync(...a),
			realpathSync: fs.realpathSync,
			statSync: (...a) => fs.statSync(...a),
			openSync: (file, flags, ...rest) => {
				if (typeof flags === 'string') {
					assert.equal(flags, 'r', `openSync string flag must be read-only, got ${flags}`);
				} else {
					assert.equal(flags & writeMask, 0, `openSync numeric flags must be read-only, got ${flags}`);
				}
				const fd = fs.openSync(file, flags, ...rest);
				openFds.add(fd);
				return fd;
			},
			fstatSync: (...a) => fs.fstatSync(...a),
			readSync: (...a) => fs.readSync(...a),
			closeSync: (fd) => {
				openFds.delete(fd);
				fs.closeSync(fd);
			},
		};

		const snap = readLiveSnapshot({ commonDir: common, fs: spyFs });
		assert.equal(snap.summary.presentCount, 7);
		assert.equal(snap.commonSha16, sha16(path.resolve(common)), 'snapshot carries commonSha16 provenance');
		assert.equal(openFds.size, 0, 'all opened fds must be closed');

		for (const name of Object.keys(payloads)) {
			const fp = path.join(common, name);
			const st = fs.statSync(fp);
			const afterHash = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
			assert.equal(afterHash, beforeMeta[name].sha256, `${name} hash unchanged`);
			assert.equal(st.mtimeMs, beforeMeta[name].mtimeMs, `${name} mtime unchanged`);
		}

		// Verify module imports belong strictly to the RO allowlist using import.meta.url resolution.
		const srcUrl = new URL('../user/kit-tools/live-snapshot.mjs', import.meta.url);
		const src = fs.readFileSync(srcUrl, 'utf8');
		const imports = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm)].map((m) => m[1]);
		const allowed = new Set(['node:crypto', 'node:fs', 'node:path', './safe-read.mjs']);
		assert.ok(imports.length > 0);
		for (const spec of imports) {
			assert.equal(allowed.has(spec), true, `unexpected import ${spec}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R16.F4 bypassed symlink/ancestor/TOCTOU dev+nlink+size swaps and R16.F5 fd leaks on error paths
test('rejects mocked file symlink, mid-path symlink ancestor, and TOCTOU dev/nlink/size swaps without fd leaks', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'common');
		fs.mkdirSync(common, { recursive: true });
		const evPath = path.join(common, 'kit-events.jsonl');

		const plainStat = (over = {}) => ({
			isSymbolicLink: () => false,
			isFile: () => true,
			isDirectory: () => false,
			nlink: 1,
			size: 16,
			dev: 7,
			ino: 42,
			...over,
		});
		const dirStat = (over = {}) => ({
			isSymbolicLink: () => false,
			isFile: () => false,
			isDirectory: () => true,
			nlink: 1,
			size: 0,
			dev: 7,
			ino: 1,
			...over,
		});

		const makeTrackedFs = (overrides = {}) => {
			const openFds = new Set();
			let nextFd = 100;
			const mockFs = {
				lstatSync: (p) => {
					const rp = path.resolve(p);
					if (rp === path.resolve(evPath)) return plainStat();
					if (rp === path.resolve(common)) return dirStat();
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				},
				readlinkSync: () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); },
				openSync: () => {
					const fd = nextFd++;
					openFds.add(fd);
					return fd;
				},
				fstatSync: () => plainStat(),
				readSync: (_fd, buf) => {
					const txt = '{"kind":"a"}\n';
					buf.write(txt);
					return txt.length;
				},
				closeSync: (fd) => { openFds.delete(fd); },
				...overrides,
			};
			return { mockFs, openFds };
		};

		// 1. Mocked lstatSync file symlink on kit-events.jsonl through readLiveSnapshot (never skipped on Windows).
		const symCase = makeTrackedFs({
			lstatSync: (p) => {
				const rp = path.resolve(p);
				if (rp === path.resolve(evPath)) return plainStat({ isSymbolicLink: () => true });
				if (rp === path.resolve(common)) return dirStat();
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			},
		});
		const symSnap = readLiveSnapshot({ commonDir: common, fs: symCase.mockFs });
		assert.equal(symSnap.commonSha16, sha16(path.resolve(common)));
		assert.equal(symSnap.logs.events.symlinkBlocked, true);
		assert.equal(symSnap.logs.events.readError, null);
		assert.equal(symCase.openFds.size, 0);

		// 2. TOCTOU dev swap after open.
		const devCase = makeTrackedFs({ fstatSync: () => plainStat({ dev: 999 }) });
		const devRes = readSafeJsonl(evPath, { stopAt: common, fs: devCase.mockFs });
		assert.equal(devRes.readError, 'FILE_CHANGED');
		assert.equal(devRes.symlinkBlocked, false);
		assert.equal(devCase.openFds.size, 0);

		// 3. TOCTOU nlink === 2 hardlink swap after open.
		const nlinkCase = makeTrackedFs({ fstatSync: () => plainStat({ nlink: 2 }) });
		const nlinkRes = readSafeJsonl(evPath, { stopAt: common, fs: nlinkCase.mockFs });
		assert.equal(nlinkRes.symlinkBlocked, true);
		assert.equal(nlinkRes.readError, null);
		assert.equal(nlinkCase.openFds.size, 0);

		// 4. TOCTOU size growth above maxBytes after open (strict tailOnOversize: false).
		const sizeCase = makeTrackedFs({
			lstatSync: (p) => (path.resolve(p) === path.resolve(evPath) ? plainStat({ size: 16 }) : dirStat()),
			fstatSync: () => plainStat({ size: 1024 }),
		});
		const sizeRes = readSafeJsonl(evPath, { stopAt: common, maxBytes: 64, tailOnOversize: false, fs: sizeCase.mockFs });
		assert.equal(sizeRes.readError, 'FILE_OVERSIZE');
		assert.equal(sizeRes.truncated, true);
		assert.equal(sizeCase.openFds.size, 0);

		// 5. Symlinked mid-path ancestor directory.
		const nestedDir = path.join(common, 'mid-link');
		const nestedFile = path.join(nestedDir, 'kit-events.jsonl');
		const ancCase = makeTrackedFs({
			lstatSync: (p) => {
				const rp = path.resolve(p);
				if (rp === path.resolve(nestedDir)) return dirStat({ isSymbolicLink: () => true });
				if (rp === path.resolve(nestedFile)) return plainStat();
				return dirStat();
			},
		});
		const ancRes = readSafeJsonl(nestedFile, { stopAt: common, fs: ancCase.mockFs });
		assert.equal(ancRes.symlinkBlocked, true);
		assert.equal(ancRes.readError, null);
		assert.equal(ancCase.openFds.size, 0);

		// 6. Unexpected non-SafeReadError fault during openSync maps to opaque READ_FAULT without fd leak.
		const faultCase = makeTrackedFs({
			realpathSync: (p) => p,
			openSync: () => {
				throw Object.assign(new Error('raw fault'), { code: 'E_RAW_FAULT_LEAK' });
			},
		});
		const faultRes = readSafeJsonl(evPath, { stopAt: common, fs: faultCase.mockFs });
		assert.equal(faultRes.readError, 'READ_FAULT');
		assert.equal(faultRes.symlinkBlocked, false);
		assert.equal(faultCase.openFds.size, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R16.F6 unscrubbed secrets, host paths, nested keys, or non-ASCII leaks across all 7 logs
test('scrubs secrets, host paths, traversal segments, and non-ASCII across all 7 logs including nested arrays and object keys', () => {
	const dir = mkTempDir();
	try {
		const common = path.join(dir, 'scrub-all-7');
		fs.mkdirSync(common, { recursive: true });

		const fakeAnt = ['sk', 'ant', 'api03', 'X9y8Z7w6V5u4T3s2R1q0P9o8'].join('-');
		const fakeGh = ['ghp', 'D'.repeat(34)].join('_');
		const fakeGl = ['glpat', 'E'.repeat(24)].join('-');
		const winPath = ['C:', 'Users', 'Carol', 'proj', 'env.txt'].join('\\');
		const unixPath = ['', 'home', 'dave', 'proj', 'key.pem'].join('/');
		const trav = ['..', '..', 'secret', 'dir'].join('/');

		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), JSON.stringify({
			kind: 'note',
			[`key-${fakeGh}`]: [fakeAnt, [winPath, trav]],
			snow: 'snowman \u2603 ok',
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [{ id: fakeGl, paths: [unixPath, trav] }],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), JSON.stringify({
			kind: 'decision',
			contract: `${winPath}`,
			note: `${fakeAnt} ${trav}`,
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-lane-state.json'), JSON.stringify({
			epoch: 2,
			[`lane-${winPath}`]: [fakeGh, unixPath],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-spend-state.json'), JSON.stringify({
			run: fakeGl,
			notes: [trav, 'ice \u2603 end'],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-merge-gate.log'), `2026-12-30T10:00:00Z ARMED ${fakeAnt} ${unixPath} ${trav} \u2603\n`);
		fs.writeFileSync(path.join(common, 'kit-fix-rounds.jsonl'), JSON.stringify({
			runId: 'ci-9',
			items: [fakeGh, winPath, trav],
		}) + '\n');

		const snap = readLiveSnapshot({ commonDir: common });
		assert.equal(snap.summary.presentCount, 7);
		const dumped = JSON.stringify(snap);
		for (const forbidden of [fakeAnt, fakeGh, fakeGl, 'Carol', 'dave', '../', 'secret/dir', '\u2603']) {
			assert.equal(dumped.includes(forbidden), false, `must not leak ${forbidden}`);
		}
		assert.equal(/^[\x20-\x7e]*$/.test(dumped), true);
		assert.equal(snap.logs.events.rows[0].snow, 'snowman   ok');
		assert.equal(snap.logs.spendState.data.notes[1], 'ice   end');
		assert.equal(Object.keys(snap.logs.events.rows[0]).includes(`key-${REDACTED_SECRET}`), true);
		assert.equal(snap.logs.sweepApprovals.rows[0].contractId, sha16(winPath), 'contractId hashes raw contract path before basename scrub');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R16.F7 edge input crashes (empty, array/null JSON, BOM, invalid maxBytes) and R16.F8 host HOME leakage
test('handles edge inputs (empty, []/null JSON, BOM, bad maxBytes, laneState cap) and isolates no-arg calls from host HOME', () => {
	const dir = mkTempDir();
	const prevHome = process.env.HOME;
	const prevUserProfile = process.env.USERPROFILE;
	try {
		const common = path.join(dir, 'edge-common');
		fs.mkdirSync(common, { recursive: true });

		// Table-driven JSON root edge cases: empty file, [], null, and UTF-8 BOM-prefixed JSON.
		const jsonEdgeCases = [
			{ name: 'empty.json', content: '', allowArray: false, expectErr: 'INVALID_JSON', expectData: null },
			{ name: 'arr-disallowed.json', content: '[]', allowArray: false, expectErr: 'INVALID_JSON', expectData: null },
			{ name: 'arr-allowed.json', content: '[1,2]', allowArray: true, expectErr: null, expectData: [1, 2] },
			{ name: 'null-root.json', content: 'null', allowArray: false, expectErr: 'INVALID_JSON', expectData: null },
			{ name: 'bom.json', content: '\uFEFF{"ok":true}', allowArray: false, expectErr: 'INVALID_JSON', expectData: null },
		];
		for (const tc of jsonEdgeCases) {
			const fp = path.join(common, tc.name);
			fs.writeFileSync(fp, tc.content);
			const res = readSafeJson(fp, { stopAt: common, allowArray: tc.allowArray });
			assert.equal(res.readError, tc.expectErr, tc.name);
			assert.deepEqual(res.data, tc.expectData, tc.name);
		}

		// Empty JSONL and empty text log.
		const emptyJsonl = path.join(common, 'empty.jsonl');
		const emptyLog = path.join(common, 'empty.log');
		fs.writeFileSync(emptyJsonl, '');
		fs.writeFileSync(emptyLog, '');
		assert.deepEqual(readSafeJsonl(emptyJsonl, { stopAt: common }).rows, []);
		assert.deepEqual(readSafeTextLog(emptyLog, { stopAt: common }).lines, []);

		// maxBytes edge inputs: 0, -1, NaN, 'abc', and laneStateMaxBytes above maxBytes.
		const maxCases = [
			{ input: 0, expected: 0 },
			{ input: -1, expected: LIVE_SNAPSHOT_MAX_BYTES },
			{ input: Number.NaN, expected: LIVE_SNAPSHOT_MAX_BYTES },
			{ input: 'abc', expected: LIVE_SNAPSHOT_MAX_BYTES },
		];
		for (const mc of maxCases) {
			const s = readLiveSnapshot({ commonDir: common, maxBytes: mc.input });
			assert.equal(s.maxBytes, mc.expected, `maxBytes=${String(mc.input)}`);
		}

		// laneStateMaxBytes above maxBytes is clamped to maxBytes.
		fs.writeFileSync(path.join(common, 'kit-lane-state.json'), JSON.stringify({ epoch: 1, pad: 'x'.repeat(200) }));
		const clampedSnap = readLiveSnapshot({ commonDir: common, maxBytes: 64, laneStateMaxBytes: 999999 });
		assert.equal(clampedSnap.maxBytes, 64);
		assert.equal(clampedSnap.logs.laneState.readError, 'FILE_OVERSIZE');

		// R16.F8: omitted commonDir / no-args isolation with HOME/USERPROFILE overridden and fail-on-touch spyFs.
		const scratchHome = path.join(dir, 'scratch-home');
		fs.mkdirSync(scratchHome, { recursive: true });
		process.env.HOME = scratchHome;
		process.env.USERPROFILE = scratchHome;
		let fsCalls = 0;
		const noTouchFs = {
			lstatSync: () => { fsCalls += 1; throw new Error('unexpected lstatSync'); },
			openSync: () => { fsCalls += 1; throw new Error('unexpected openSync'); },
			statSync: () => { fsCalls += 1; throw new Error('unexpected statSync'); },
		};
		const snapEmptyObj = readLiveSnapshot({ fs: noTouchFs });
		const snapNoArgs = readLiveSnapshot();
		assert.equal(fsCalls, 0);
		assert.equal(snapEmptyObj.commonSha16, null);
		assert.equal(snapEmptyObj.summary.missingCount, 7);
		assert.equal(snapNoArgs.commonSha16, null);
		assert.equal(snapNoArgs.summary.missingCount, 7);
	} finally {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = prevUserProfile;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
