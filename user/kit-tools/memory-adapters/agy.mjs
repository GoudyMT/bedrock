// Thin Antigravity memory hook adapter (v2.6.0 U5, Intake #204).
// Pure ASCII, <= 150 LOC, delegates all logic to memory-hook-core.mjs.
// NG #443: never emits injectSteps on PreToolUse; routes prompt context to PreInvocation.
import fs from 'node:fs';
import path from 'node:path';
import { handleMemoryHook } from '../memory-hook-core.mjs';

export const PROVIDER = 'agy';

export function runAgyMemoryHook(event = {}, opts = {}) {
	const evName = String(event.hookEventName || event.hook_event_name || 'PreInvocation');
	const res = handleMemoryHook(
		{
			...event,
			provider: PROVIDER,
			hookEventName: evName,
			prompt: event.lastUserInput ?? event.prompt ?? '',
			session_id: event.conversationId ?? event.session_id ?? '',
		},
		{ ...opts, provider: PROVIDER },
	);
	let output = {};
	if (res.bytes > 0 && (evName === 'PreInvocation' || evName === 'SessionStart')) {
		output = { injectSteps: [{ systemMessage: { systemMessage: res.text } }] };
	}
	return { ...res, output };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
	try {
		const raw = fs.readFileSync(0, 'utf8');
		const input = JSON.parse(raw || '{}');
		const res = runAgyMemoryHook(input);
		process.stdout.write(`${JSON.stringify(res.output)}\n`);
	} catch (err) {
		if (err && err.exitCode === 2) {
			process.stderr.write(`${String(err.message || err)}\n`);
			process.exitCode = 2;
		}
	}
}
