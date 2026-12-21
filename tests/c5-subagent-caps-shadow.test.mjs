import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';

const require = createRequire(import.meta.url);
const callCap = require('../user/kit-hooks/call-cap.cjs');

kitTemp.sessionRoot();

// why: pin: c5-subagent-caps shadow basename matches registry contract
test('c5-subagent-caps shadow basename matches registry contract', () => {
	assert.equal(callCap.C5_SUBAGENT_CAPS_SHADOW_BASENAME, 'c5-subagent-caps-shadow.jsonl');
});

// why: catches regression in emitC5SubagentCapsShadow writes pure-ASCII <=400B rows with rowSha256 and 0 evRef
test('emitC5SubagentCapsShadow writes pure-ASCII <=400B rows with rowSha256 and 0 evRef', () => {
	assert.equal(typeof callCap.emitC5SubagentCapsShadow, 'function');
	const dir = kitTemp.makeTemp('u12-c5-shadow-');
	const logFile = path.join(dir, 'c5-subagent-caps-shadow.jsonl');

	const res = callCap.emitC5SubagentCapsShadow({
		source: 'role-cap',
		role: 'writer',
		calls: 120,
		limCalls: 120,
		spent: 1.85,
		limDollars: 2.5,
		wouldDeny: true,
		ok: true,
		canary: false,
		evRef: 'must-be-stripped',
		probe: 'g1_role_limits_and_default_cap',
	}, { filePath: logFile });
	assert.equal(res.ok, true);
	assert.equal(res.hookFault, false);

	const raw = fs.readFileSync(logFile, 'utf8').trim();
	assert.ok(Buffer.byteLength(raw, 'utf8') <= 400);
	assert.match(raw, /^[\x20-\x7e]+$/);
	const row = JSON.parse(raw);
	assert.equal(row.role, 'writer');
	assert.equal(row.wouldDeny, true);
	assert.equal(row.ok, true);
	assert.match(row.rowSha256, /^[0-9a-f]{64}$/);
	assert.equal('evRef' in row, false);
});

// why: catches regression in emitC5SubagentCapsShadow rejects hardlinks and isolates default test runs
test('emitC5SubagentCapsShadow rejects hardlinks and isolates default test runs', () => {
	assert.equal(typeof callCap.emitC5SubagentCapsShadow, 'function');
	const dir = kitTemp.makeTemp('u12-c5-hardlink-');
	const target = path.join(dir, 'target.jsonl');
	const link = path.join(dir, 'hardlink.jsonl');
	fs.writeFileSync(target, '', 'utf8');
	fs.linkSync(target, link);

	const bad = callCap.emitC5SubagentCapsShadow({ role: 'drafter', ok: true }, { filePath: link });
	assert.equal(bad.ok, false);
	assert.equal(bad.hookFault, true);

	const prev = process.env.KIT_C5_SHADOW_PATH;
	delete process.env.KIT_C5_SHADOW_PATH;
	try {
		const iso = callCap.emitC5SubagentCapsShadow({ role: 'drafter', ok: true });
		assert.equal(iso.skipped, true);
		assert.equal(iso.hookFault, false);
	} finally {
		if (prev !== undefined) process.env.KIT_C5_SHADOW_PATH = prev;
	}
});
