// Thin Codex memory hook/CLI adapter (v2.6.0 U5, Intake #204).
// Pure ASCII, <= 150 LOC, delegates all logic to memory-hook-core.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { handleMemoryHook } from '../memory-hook-core.mjs';

export const PROVIDER = 'codex';

export function runCodexMemoryHook(event = {}, opts = {}) {
	const evName = String(event.event || event.hook_event_name || 'prompt');
	const res = handleMemoryHook(
		{
			...event,
			provider: PROVIDER,
			event: evName,
			session_id: event.thread_id ?? event.session_id ?? process.env.CODEX_THREAD_ID ?? '',
		},
		{ ...opts, provider: PROVIDER },
	);
	const output = res.bytes > 0 ? { context: res.text, indicator: res.ch1, receipt: res.receipt } : {};
	return { ...res, output };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
	try {
		const raw = fs.readFileSync(0, 'utf8');
		const input = JSON.parse(raw || '{}');
		const res = runCodexMemoryHook(input);
		process.stdout.write(`${JSON.stringify(res.output)}\n`);
	} catch (err) {
		if (err && err.exitCode === 2) {
			process.stderr.write(`${String(err.message || err)}\n`);
			process.exitCode = 2;
		}
	}
}
