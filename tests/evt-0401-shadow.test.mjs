import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	EVT_0401_SHADOW_BASENAME,
	emitEvt0401Shadow,
} from '../user/kit-tools/lane-ctl.mjs';
import {
	EVT_0401_SHADOW_BASENAME as WARM_EVT_0401_BASENAME,
	emitEvt0401Shadow as emitWarmEvt0401Shadow,
} from '../user/kit-tools/warm.mjs';

kitTemp.sessionRoot();

// why: catches regression in evt-0401-warm-lane shadow basename matches registry contract in lane-ctl and warm
test('evt-0401-warm-lane shadow basename matches registry contract in lane-ctl and warm', () => {
	assert.equal(EVT_0401_SHADOW_BASENAME, 'evt-0401-warm-lane-shadow.jsonl');
	assert.equal(WARM_EVT_0401_BASENAME, 'evt-0401-warm-lane-shadow.jsonl');
});

// why: catches regression in lane-ctl and warm emit pure-ASCII <=400B rows with rowSha256 and 0 evRef
test('lane-ctl and warm emit pure-ASCII <=400B rows with rowSha256 and 0 evRef', () => {
	const dir = kitTemp.makeTemp('u12-evt0401-shadow-');
	const logFile = path.join(dir, 'evt-0401-warm-lane-shadow.jsonl');
	const resetLog = path.join(dir, 'reset.jsonl');

	const r1 = emitEvt0401Shadow({
		source: 'lane-ctl',
		op: 'open',
		lane: 'lane-1',
		role: 'builder',
		ok: true,
		canary: false,
		hookFault: false,
		evRef: 'strip-me',
		probe: 'rotate_with_signed_receipt',
	}, { filePath: logFile });
	assert.equal(r1.ok, true);
	assert.equal(r1.hookFault, false);

	const r2 = emitWarmEvt0401Shadow({
		source: 'warm',
		op: 'reset',
		role: 'builder',
		tokens: 95000,
		ok: true,
		canary: false,
		hookFault: false,
		evRef: 'strip-me',
	}, { filePath: logFile });
	assert.equal(r2.ok, true);
	assert.equal(r2.hookFault, false);

	const cliRun = spawnSync(process.execPath, [
		path.resolve('user/kit-tools/warm.mjs'),
		'reset',
		'--agent', 'agent-1',
		'--role', 'builder',
		'--tokens', '94000',
		'--reason', 'cap',
		'--log', resetLog,
	], {
		env: { ...process.env, KIT_EVT_0401_SHADOW_PATH: logFile },
		encoding: 'utf8',
	});
	assert.equal(cliRun.status, 0, cliRun.stderr);

	const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
	assert.equal(lines.length, 3);
	for (const line of lines) {
		assert.ok(Buffer.byteLength(line, 'utf8') <= 400);
		assert.match(line, /^[\x20-\x7e]+$/);
		const row = JSON.parse(line);
		assert.equal(row.ok, true);
		assert.equal(row.canary, false);
		assert.equal(row.hookFault, false);
		assert.match(row.rowSha256, /^[0-9a-f]{64}$/);
		assert.equal('evRef' in row, false);
	}
});

// why: catches regression in evt-0401 emitters reject hardlinks and isolate default test runs
test('evt-0401 emitters reject hardlinks and isolate default test runs', () => {
	const dir = kitTemp.makeTemp('u12-evt0401-hardlink-');
	const target = path.join(dir, 'target.jsonl');
	const link = path.join(dir, 'hardlink.jsonl');
	fs.writeFileSync(target, '', 'utf8');
	fs.linkSync(target, link);

	assert.equal(emitEvt0401Shadow({ ok: true }, { filePath: link }).hookFault, true);
	assert.equal(emitWarmEvt0401Shadow({ ok: true }, { filePath: link }).hookFault, true);

	const prev = process.env.KIT_EVT_0401_SHADOW_PATH;
	delete process.env.KIT_EVT_0401_SHADOW_PATH;
	try {
		assert.equal(emitEvt0401Shadow({ ok: true }).skipped, true);
		assert.equal(emitWarmEvt0401Shadow({ ok: true }).skipped, true);
	} finally {
		if (prev !== undefined) process.env.KIT_EVT_0401_SHADOW_PATH = prev;
	}
});
