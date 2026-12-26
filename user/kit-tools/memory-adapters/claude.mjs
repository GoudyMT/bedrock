// Thin Claude memory hook adapter (v2.6.0 U5, Intake #204).
// Pure ASCII, <= 150 LOC, delegates all logic to memory-hook-core.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { handleMemoryHook } from '../memory-hook-core.mjs';

export const PROVIDER = 'claude';

export function runClaudeMemoryHook(event = {}, opts = {}) {
	const evName = String(event.hook_event_name || 'UserPromptSubmit');
	const res = handleMemoryHook(
		{
			...event,
			provider: PROVIDER,
			hook_event_name: evName,
		},
		{ ...opts, provider: PROVIDER },
	);
	let output = null;
	if (res.bytes > 0 && (evName === 'UserPromptSubmit' || evName === 'PreToolUse')) {
		output = {
			hookSpecificOutput: {
				hookEventName: evName,
				additionalContext: res.text,
			},
		};
	}
	return { ...res, output };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
	try {
		const raw = fs.readFileSync(0, 'utf8');
		const input = JSON.parse(raw || '{}');
		const res = runClaudeMemoryHook(input);
		if (res.output) process.stdout.write(`${JSON.stringify(res.output)}\n`);
	} catch (err) {
		if (err && err.exitCode === 2) {
			process.stderr.write(`${String(err.message || err)}\n`);
			process.exitCode = 2;
		}
	}
}
