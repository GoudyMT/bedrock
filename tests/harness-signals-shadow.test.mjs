import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	HARNESS_SIGNALS_SHADOW_BASENAME,
	emitHarnessSignalsShadow as emitWorkerHarnessShadow,
} from '../user/kit-tools/worker.mjs';

const require = createRequire(import.meta.url);
const callCap = require('../user/kit-hooks/call-cap.cjs');

kitTemp.sessionRoot();

// why: catches regression in harness-signals shadow basename matches registry contract in both worker and call-cap
test('harness-signals shadow basename matches registry contract in both worker and call-cap', () => {
	assert.equal(HARNESS_SIGNALS_SHADOW_BASENAME, 'harness-signals-shadow.jsonl');
	assert.equal(callCap.HARNESS_SIGNALS_SHADOW_BASENAME, 'harness-signals-shadow.jsonl');
});

// why: catches regression in worker and call-cap emit pure-ASCII <=400B rows with rowSha256 and 0 evRef
test('worker and call-cap emit pure-ASCII <=400B rows with rowSha256 and 0 evRef', () => {
	const dir = kitTemp.makeTemp('u12-harness-shadow-');
	const logFile = path.join(dir, 'harness-signals-shadow.jsonl');

	const r1 = emitWorkerHarnessShadow({
		source: 'worker',
		ok: true,
		wouldWarn: true,
		envFaultKind: 'missing_dep',
		exitCode: 2,
		rollbackActive: false,
		canary: false,
		evRef: 'forbidden-secret-ref',
		probe: 'g2_env_fault_enum_valid',
	}, { filePath: logFile });
	assert.equal(r1.ok, true);
	assert.equal(r1.hookFault, false);

	const r2 = callCap.emitHarnessSignalsShadow({
		source: 'call-cap',
		role: 'builder',
		pct: 88,
		phase: 1,
		wouldWarn: true,
		ok: true,
		canary: false,
		evRef: 'forbidden-secret-ref',
		probe: 'g1_role_85pct_knee_merge',
	}, { filePath: logFile });
	assert.equal(r2.ok, true);
	assert.equal(r2.hookFault, false);

	const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
	assert.equal(lines.length, 2);
	for (const line of lines) {
		assert.ok(Buffer.byteLength(line, 'utf8') <= 400, `row exceeds 400B: ${line}`);
		assert.match(line, /^[\x20-\x7e]+$/);
		const row = JSON.parse(line);
		assert.match(row.rowSha256, /^[0-9a-f]{64}$/);
		assert.equal('evRef' in row, false);
	}
});

// why: catches regression in harness-signals emitters reject hardlinks and isolate test runs without override
test('harness-signals emitters reject hardlinks and isolate test runs without override', () => {
	const dir = kitTemp.makeTemp('u12-harness-hardlink-');
	const target = path.join(dir, 'target.jsonl');
	const link = path.join(dir, 'hardlink.jsonl');
	fs.writeFileSync(target, '', 'utf8');
	fs.linkSync(target, link);

	const r1 = emitWorkerHarnessShadow({ ok: true }, { filePath: link });
	assert.equal(r1.ok, false);
	assert.equal(r1.hookFault, true);

	const r2 = callCap.emitHarnessSignalsShadow({ ok: true }, { filePath: link });
	assert.equal(r2.ok, false);
	assert.equal(r2.hookFault, true);

	const prev = process.env.KIT_HARNESS_SIGNALS_SHADOW_PATH;
	delete process.env.KIT_HARNESS_SIGNALS_SHADOW_PATH;
	try {
		const iso1 = emitWorkerHarnessShadow({ ok: true });
		const iso2 = callCap.emitHarnessSignalsShadow({ ok: true });
		assert.equal(iso1.skipped, true);
		assert.equal(iso2.skipped, true);
	} finally {
		if (prev !== undefined) process.env.KIT_HARNESS_SIGNALS_SHADOW_PATH = prev;
	}
});
