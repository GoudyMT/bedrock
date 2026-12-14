// Speed & Flow (v2.2.0): event exit bridge for SubagentStop, TaskCompleted and TeammateIdle. Exit 0 advances,
// exit 2 blocks; anything it cannot read or does not recognize blocks. One line of ASCII JSON on stdout.
'use strict';

const EVENTS = ['SubagentStop', 'TaskCompleted', 'TeammateIdle'];
const PASSING = ['pass', 'passed', 'ok', 'success', 'completed'];
const MAX_TEXT = 500;

// Payload text is echoed back, so it is bounded, printable ASCII, and cannot smuggle in a hook failure-policy key.
function clean(value) {
	return String(value)
		.replace(/[^\x20-\x7e]/g, '?')
		.replace(/on[_-]?failure/gi, 'failure')
		.slice(0, MAX_TEXT);
}

/**
 * Decide one event.
 *
 * Args:
 *     payload: { event | hook_event_name, unitId, status, reason, breakerOpen, estopTripped }
 *
 * Returns:
 *     { ok, action: 'advance' | 'block', event?, unitId?, reason? }
 */
function handleEvent(payload) {
	const block = (reason) => ({ ok: false, action: 'block', reason: clean(reason) });
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return block('payload is not an object');
	const event = payload.event || payload.hook_event_name;
	if (!EVENTS.includes(event)) return block('unknown event');
	if (payload.estopTripped) return block('estop tripped');
	if (payload.breakerOpen) return block('circuit breaker is open');
	if (!PASSING.includes(payload.status)) return block(payload.reason || 'status is not passing');
	const out = { ok: true, action: 'advance', event };
	if (payload.unitId !== undefined) out.unitId = clean(payload.unitId);
	return out;
}

function main() {
	const chunks = [];
	const finish = (result) => {
		process.stdout.write(`${JSON.stringify(result)}\n`);
		// A hook that exits 2 has its stderr read back as the reason.
		if (!result.ok) process.stderr.write(`${result.reason}\n`);
		process.exitCode = result.ok ? 0 : 2;
	};
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', (chunk) => chunks.push(chunk));
	process.stdin.on('error', () => finish({ ok: false, action: 'block', reason: 'stdin could not be read' }));
	process.stdin.on('end', () => {
		let result;
		try {
			result = handleEvent(JSON.parse(chunks.join('')));
		} catch {
			result = { ok: false, action: 'block', reason: 'malformed stdin JSON' };
		}
		finish(result);
	});
}

module.exports = { handleEvent };
if (require.main === module) main();
