// Speed & Flow (v2.2.0): gear-bridge.cjs hook adapter contracts (SubagentStop,
// TaskCompleted, TeammateIdle; exit 0/2; malformed stdin fail-closed; no onFailure).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = path.resolve(__dirname, '../user/kit-tools/gear-bridge.cjs');
const require = createRequire(import.meta.url);
const isAscii = (s) => /^[\x20-\x7e]+$/.test(s);

function runBridgeCli(stdinText) {
	try {
		const stdout = execFileSync(process.execPath, [BRIDGE_PATH], {
			input: stdinText,
			encoding: 'utf8',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		return { status: 0, stdout: stdout.trim() };
	} catch (err) {
		return {
			status: err.status,
			stdout: String(err.stdout || '').trim(),
			stderr: String(err.stderr || '').trim(),
		};
	}
}

// why: catches gear-bridge failing to advance passing SubagentStop, TaskCompleted, and TeammateIdle events with exit 0 and pure ASCII JSON
test('gear-bridge advances passing SubagentStop, TaskCompleted, and TeammateIdle events via handleEvent and CLI exit 0', () => {
	const { handleEvent } = require(BRIDGE_PATH);
	assert.equal(typeof handleEvent, 'function', 'gear-bridge.cjs exports handleEvent');

	for (const event of ['SubagentStop', 'TaskCompleted', 'TeammateIdle']) {
		const payload = { event, unitId: 'U5', status: 'pass' };
		const direct = handleEvent(payload);
		assert.equal(direct.ok, true, `${event} handleEvent ok=true`);
		assert.equal(direct.action, 'advance', `${event} handleEvent action=advance`);

		const cli = runBridgeCli(JSON.stringify(payload));
		assert.equal(cli.status, 0, `${event} CLI exits 0`);
		assert.ok(isAscii(cli.stdout), `${event} CLI stdout is pure ASCII`);
		const parsed = JSON.parse(cli.stdout);
		assert.equal(parsed.ok, true);
		assert.equal(parsed.action, 'advance');
		assert.doesNotMatch(cli.stdout, /onFailure/, 'CLI output never contains onFailure');
	}
});

// why: catches gear-bridge failing to block failed, breaker-open, or estop events with exit 2 and a reason
test('gear-bridge blocks failed, breaker-open, and estop events with exit 2 and pure ASCII JSON', () => {
	const { handleEvent } = require(BRIDGE_PATH);

	const blockedPayloads = [
		{ event: 'SubagentStop', unitId: 'U5', status: 'failed', reason: 'tests failed' },
		{ event: 'TaskCompleted', unitId: 'U5', status: 'blocked', reason: 'lock conflict' },
		{ event: 'TeammateIdle', unitId: 'U5', status: 'pass', breakerOpen: true },
		{ event: 'SubagentStop', unitId: 'U5', status: 'pass', estopTripped: true },
	];

	for (const payload of blockedPayloads) {
		const direct = handleEvent(payload);
		assert.equal(direct.ok, false, `blocked payload must return ok=false: ${JSON.stringify(payload)}`);
		assert.equal(direct.action, 'block');
		assert.ok(typeof direct.reason === 'string' && direct.reason.length > 0, 'blocked response includes reason');

		const cli = runBridgeCli(JSON.stringify(payload));
		assert.equal(cli.status, 2, `blocked CLI must exit 2: ${JSON.stringify(payload)}`);
		assert.ok(isAscii(cli.stdout), 'blocked CLI stdout must be pure ASCII');
		const parsed = JSON.parse(cli.stdout);
		assert.equal(parsed.ok, false);
		assert.equal(parsed.action, 'block');
		assert.ok(typeof parsed.reason === 'string' && parsed.reason.length > 0);
		assert.doesNotMatch(cli.stdout, /onFailure/, 'blocked output never contains onFailure');
	}
});

// why: catches gear-bridge failing open on malformed or empty JSON stdin or emitting forbidden onFailure keys in source or output
test('gear-bridge fails closed with exit 2 on malformed stdin and never contains onFailure in source or output', () => {
	for (const badInput of ['{malformed json', '', '   ']) {
		const cli = runBridgeCli(badInput);
		assert.equal(cli.status, 2, `malformed stdin "${badInput}" must exit 2`);
		assert.ok(isAscii(cli.stdout), 'error stdout must be pure ASCII');
		const parsed = JSON.parse(cli.stdout);
		assert.equal(parsed.ok, false);
		assert.equal(parsed.action, 'block');
		assert.ok(typeof parsed.reason === 'string' && parsed.reason.length > 0);
		assert.doesNotMatch(cli.stdout, /onFailure/);
	}

	const src = fs.readFileSync(BRIDGE_PATH, 'utf8');
	assert.doesNotMatch(src, /"onFailure"\s*:\s*"block"/, 'source must never contain "onFailure":"block"');
	assert.doesNotMatch(src, /\bonFailure\b/, 'source must never contain onFailure');
});
