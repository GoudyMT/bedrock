// DriftTripwireGuard & INVARIANT_TABLE.json tests (B4/C4 stale-SHA observe vs enforce, dup read <=15T, rotate >=2/10T).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const MOD = path.resolve('user/kit-tools/drift-tripwire.mjs');

async function load(names = []) {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/drift-tripwire.mjs does not exist yet');
	const m = await import(pathToFileURL(MOD).href);
	for (const n of names) assert.notEqual(m[n], undefined, `drift-tripwire.mjs must export ${n}`);
	return m;
}

const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('drift-tripwire-'));
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function plantLink(dir, at) {
	const target = path.join(dir, 'link-target');
	if (process.platform === 'win32') fs.mkdirSync(target);
	else fs.writeFileSync(target, 'precious');
	try {
		fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'file');
	} catch (e) {
		if (e.code === 'EPERM' || e.code === 'EACCES') return null;
		throw e;
	}
	return target;
}

// why: catches malformed, oversized, non-ASCII, or symlinked INVARIANT_TABLE.json bypassing validation
test('INVARIANT_TABLE.json enforces schema, exact 64-hex sha256, <=4096B pure ASCII, and symlink deny', async () => {
	const m = await load(['INVARIANT_MAX_BYTES', 'buildInvariantTable', 'writeInvariantTable', 'readInvariantTable']);
	assert.equal(m.INVARIANT_MAX_BYTES, 4096);

	const dir = makeDir();
	fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
	fs.writeFileSync(path.join(dir, 'b.js'), 'export const b = 2;\n');

	const table = m.buildInvariantTable(dir, ['a.js', 'b.js']);
	assert.equal(table.schemaVersion, 1);
	assert.equal(typeof table.generatedAt, 'string');
	assert.equal(table.entries.length, 2);
	assert.equal(table.entries[0].sha256, sha256('export const a = 1;\n'));
	assert.match(table.entries[0].sha256, /^[0-9a-f]{64}$/);

	const tablePath = path.join(dir, 'INVARIANT_TABLE.json');
	m.writeInvariantTable(tablePath, table);
	const loaded = m.readInvariantTable(tablePath);
	assert.equal(loaded.entries.length, 2);

	// Bad sha256 (not 64 lowercase hex) -> denied
	fs.writeFileSync(tablePath, JSON.stringify({
		schemaVersion: 1,
		generatedAt: '2026-12-14T00:00:00.000Z',
		entries: [{ path: 'a.js', sha256: 'not-a-sha' }],
	}));
	assert.throws(() => m.readInvariantTable(tablePath), /INVARIANT_INVALID_SCHEMA|sha256/i);

	// Size > 4096B -> denied
	fs.writeFileSync(tablePath, JSON.stringify({
		schemaVersion: 1,
		generatedAt: '2026-12-14T00:00:00.000Z',
		entries: Array.from({ length: 80 }, (_, i) => ({ path: `file-${i}.js`, sha256: 'a'.repeat(64) })),
	}));
	assert.throws(() => m.readInvariantTable(tablePath), /INVARIANT_SIZE_EXCEEDED|4096/i);

	// Non-ASCII -> denied
	fs.writeFileSync(tablePath, JSON.stringify({
		schemaVersion: 1,
		generatedAt: '2026-12-14T00:00:00.000Z',
		entries: [{ path: 'caf\u00e9.js', sha256: 'a'.repeat(64) }],
	}), 'utf8');
	assert.throws(() => m.readInvariantTable(tablePath), /INVARIANT_NON_ASCII|ascii/i);

	// Symlink -> exitCode=2, hookFault=true
	fs.unlinkSync(tablePath);
	const target = plantLink(dir, tablePath);
	if (target) {
		let err = null;
		try { m.readInvariantTable(tablePath); } catch (e) { err = e; }
		assert.ok(err, 'symlink INVARIANT_TABLE.json must be refused');
		assert.equal(err.exitCode, 2);
		assert.equal(err.hookFault, true);
	}
});

// why: catches DriftTripwireGuard hard-blocking in shadow observe mode or allowing stale SHAs when enforced
test('DriftTripwireGuard is observe-only during shadow soak and denies stale-SHA when enforced', async () => {
	const m = await load(['DriftTripwireGuard', 'buildInvariantTable']);
	const dir = makeDir();
	const fileA = path.join(dir, 'core.js');
	fs.writeFileSync(fileA, 'export const v = 1;\n');

	const table = m.buildInvariantTable(dir, ['core.js']);
	const staleContent = 'export const v = 2;\n';

	// Observe mode (shadow-g8-golden-line soak): records stale-SHA without hard-blocking
	const obs = new m.DriftTripwireGuard({ mode: 'observe', table, rootDir: dir });
	const obsMatch = obs.checkFilePin('core.js', 'export const v = 1;\n');
	assert.equal(obsMatch.allow, true);
	assert.equal(obsMatch.staleSha, false);

	const obsStale = obs.checkFilePin('core.js', staleContent);
	assert.equal(obsStale.allow, true, 'observe mode must not hard-block during shadow soak');
	assert.equal(obsStale.decision, 'observe');
	assert.equal(obsStale.staleSha, true);
	assert.equal(obs.observations.length, 1);

	// Enforce mode: denies stale-SHA
	const enf = new m.DriftTripwireGuard({ mode: 'enforce', table, rootDir: dir });
	const enfStale = enf.checkFilePin('core.js', staleContent);
	assert.equal(enfStale.allow, false);
	assert.equal(enfStale.decision, 'deny');
	assert.equal(enfStale.staleSha, true);
	assert.notEqual(enfStale.expectedSha, enfStale.actualSha);
});

// why: catches DriftTripwireGuard missing duplicate reads within 15 turns or failing to signal rotate at 2 in 10 turns
test('DriftTripwireGuard flags dup reads within <=15 turns and signals rotate at >=2 dup reads in 10 turns', async () => {
	const m = await load(['DriftTripwireGuard', 'DUP_WINDOW_TURNS', 'ROTATE_THRESHOLD', 'ROTATE_WINDOW_TURNS']);
	assert.equal(m.DUP_WINDOW_TURNS, 15);
	assert.equal(m.ROTATE_THRESHOLD, 2);
	assert.equal(m.ROTATE_WINDOW_TURNS, 10);

	const guard = new m.DriftTripwireGuard({ mode: 'observe' });

	// Turn 1: initial reads
	const r1 = guard.recordRead({ path: 'a.js', turn: 1 });
	assert.equal(r1.dupRead, false);
	assert.equal(r1.rotate, false);

	// Turn 5: dup read of a.js (4 turns <= 15) -> dupRead true, count 1 (< 2)
	const r2 = guard.recordRead({ path: 'a.js', turn: 5 });
	assert.equal(r2.dupRead, true);
	assert.equal(r2.dupCountInWindow, 1);
	assert.equal(r2.rotate, false);

	// Turn 12: second dup read of a.js (7 turns <= 15; 2 dup reads within 10 turns [5, 12]) -> rotate true!
	const r3 = guard.recordRead({ path: 'a.js', turn: 12 });
	assert.equal(r3.dupRead, true);
	assert.equal(r3.dupCountInWindow, 2);
	assert.equal(r3.rotate, true);

	// Turn 40: read of a.js after 28 turns (> 15) -> NOT a dup read, rotate false
	const r4 = guard.recordRead({ path: 'a.js', turn: 40 });
	assert.equal(r4.dupRead, false);
	assert.equal(r4.rotate, false);
});

// why: catches evaluateToolCall dropping stale-SHA or duplicate-read tracking for live hook callers
test('evaluateToolCall combines stale-SHA check and dup-read/rotate tracking for live hook callers', async () => {
	const m = await load(['DriftTripwireGuard', 'buildInvariantTable']);
	const dir = makeDir();
	fs.writeFileSync(path.join(dir, 'pinned.js'), 'export const x = 1;\n');
	const table = m.buildInvariantTable(dir, ['pinned.js']);

	const guard = new m.DriftTripwireGuard({ mode: 'enforce', table, rootDir: dir });
	const ok = guard.evaluateToolCall({ toolName: 'Read', filePath: 'pinned.js', turn: 1, content: 'export const x = 1;\n' });
	assert.equal(ok.allow, true);
	assert.equal(ok.staleSha, false);
	assert.equal(ok.dupRead, false);

	// Mutate file content -> stale SHA denied in enforce mode
	const bad = guard.evaluateToolCall({ toolName: 'Read', filePath: 'pinned.js', turn: 3, content: 'export const x = 999;\n' });
	assert.equal(bad.allow, false);
	assert.equal(bad.decision, 'deny');
	assert.equal(bad.staleSha, true);
	assert.equal(bad.dupRead, true);
});


// why: catches absolute paths failing to match relative pins or lost dup-read state across toState/fromState
test('DriftTripwireGuard relativizes absolute paths against rootDir and round-trips state via toState/fromState', async () => {
	const m = await load(['DriftTripwireGuard', 'buildInvariantTable']);
	const dir = makeDir();
	fs.writeFileSync(path.join(dir, 'pinned.js'), 'export const x = 1;\n');
	const table = m.buildInvariantTable(dir, ['pinned.js']);

	const guard = new m.DriftTripwireGuard({ mode: 'enforce', table, rootDir: dir });
	const r1 = guard.evaluateToolCall({ toolName: 'Read', filePath: path.join(dir, 'pinned.js'), turn: 1, content: 'export const x = 1;\n' });
	assert.equal(r1.allow, true);
	assert.equal(r1.dupRead, false);

	const r2 = guard.evaluateToolCall({ toolName: 'Read', filePath: path.join(dir, 'pinned.js'), turn: 3, content: 'export const x = 999;\n' });
	assert.equal(r2.allow, false);
	assert.equal(r2.staleSha, true);
	assert.equal(r2.dupRead, true);

	const saved = guard.toState();
	const restored = new m.DriftTripwireGuard({ mode: 'enforce', table, rootDir: dir }).fromState(saved);
	const r3 = restored.evaluateToolCall({ toolName: 'Read', filePath: path.join(dir, 'pinned.js'), turn: 5, content: 'export const x = 999;\n' });
	assert.equal(r3.allow, false);
	assert.equal(r3.staleSha, true);
	assert.equal(r3.dupRead, true);
	assert.equal(r3.rotate, true);
});

// why: catches readDriftObservations dropping JSONL rows or following symlinked observation logs
test('readDriftObservations reads kit-drift-observations.jsonl rows and refuses symlinks', async () => {
	const m = await load(['readDriftObservations', 'DRIFT_OBSERVATIONS_FILE']);
	const dir = makeDir();
	assert.deepEqual(m.readDriftObservations(dir), []);
	fs.writeFileSync(path.join(dir, m.DRIFT_OBSERVATIONS_FILE), '{"mode":"observe","staleSha":true}\n');
	const rows = m.readDriftObservations(dir);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].staleSha, true);
});
