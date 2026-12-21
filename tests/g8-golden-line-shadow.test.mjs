import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	CacheKeeper,
	G8_GOLDEN_LINE_SHADOW_BASENAME,
	emitG8GoldenLineShadow,
} from '../user/kit-tools/cache-keeper.mjs';
import {
	G8_GOLDEN_LINE_SHADOW_BASENAME as WARM_G8_BASENAME,
	emitG8GoldenLineShadow as emitWarmG8Shadow,
} from '../user/kit-tools/warm.mjs';

kitTemp.sessionRoot();

// why: catches regression in g8-golden-line shadow basename matches registry contract in cache-keeper and warm
test('g8-golden-line shadow basename matches registry contract in cache-keeper and warm', () => {
	assert.equal(G8_GOLDEN_LINE_SHADOW_BASENAME, 'g8-golden-line-shadow.jsonl');
	assert.equal(WARM_G8_BASENAME, 'g8-golden-line-shadow.jsonl');
});

// why: catches regression in cache-keeper and warm emit pure-ASCII <=400B rows with rowSha256 and 0 evRef
test('cache-keeper and warm emit pure-ASCII <=400B rows with rowSha256 and 0 evRef', () => {
	const dir = kitTemp.makeTemp('u12-g8-shadow-');
	const logFile = path.join(dir, 'g8-golden-line-shadow.jsonl');

	const keeper = new CacheKeeper({ sessionId: 'sess-1', family: 'C1M' });
	keeper.recordPing({ nowMs: 1000, cacheHitRate: 0.92, shadowLogPath: logFile });

	const r2 = emitWarmG8Shadow({
		source: 'warm',
		family: 'ACP',
		state: 'KEEP_ALIVE',
		pingCount: 1,
		ok: true,
		canary: false,
		rollbackActive: false,
		evRef: 'strip-me',
		probe: 'p1_fork_ping_flags',
	}, { filePath: logFile });
	assert.equal(r2.ok, true);
	assert.equal(r2.hookFault, false);

	const cliRun = spawnSync(process.execPath, [
		path.resolve('user/kit-tools/warm.mjs'),
		'keep-alive',
		'--provider', 'claude',
		'--tokens', '50000',
		'--common', dir,
	], {
		env: { ...process.env, KIT_G8_SHADOW_PATH: logFile },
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
		assert.match(row.rowSha256, /^[0-9a-f]{64}$/);
		assert.equal('evRef' in row, false);
	}
});

// why: catches regression in g8-golden-line emitters reject hardlinks and isolate default test runs
test('g8-golden-line emitters reject hardlinks and isolate default test runs', () => {
	const dir = kitTemp.makeTemp('u12-g8-hardlink-');
	const target = path.join(dir, 'target.jsonl');
	const link = path.join(dir, 'hardlink.jsonl');
	fs.writeFileSync(target, '', 'utf8');
	fs.linkSync(target, link);

	assert.equal(emitG8GoldenLineShadow({ ok: true }, { filePath: link }).hookFault, true);
	assert.equal(emitWarmG8Shadow({ ok: true }, { filePath: link }).hookFault, true);

	const prev = process.env.KIT_G8_SHADOW_PATH;
	delete process.env.KIT_G8_SHADOW_PATH;
	try {
		assert.equal(emitG8GoldenLineShadow({ ok: true }).skipped, true);
		assert.equal(emitWarmG8Shadow({ ok: true }).skipped, true);
	} finally {
		if (prev !== undefined) process.env.KIT_G8_SHADOW_PATH = prev;
	}
});
