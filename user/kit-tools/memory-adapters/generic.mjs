// Thin generic (6th+) vendor memory hook adapter (v2.6.0 U5, Intake #204).
// Pure ASCII, <= 150 LOC, delegates all logic to memory-hook-core.mjs with zero core edits per vendor.
import fs from 'node:fs';
import path from 'node:path';
import { handleMemoryHook } from '../memory-hook-core.mjs';

export const PROVIDER = 'generic';

export function runGenericMemoryHook(event = {}, opts = {}) {
	const provider = String(opts.provider || event.provider || PROVIDER).trim().toLowerCase() || PROVIDER;
	const res = handleMemoryHook(
		{
			...event,
			provider,
		},
		{ ...opts, provider },
	);
	const output = res.bytes > 0
		? { provider: res.provider, indicator: res.ch1, context: res.text, receipt: res.receipt }
		: { provider: res.provider, indicator: res.ch1, context: '' };
	return { ...res, output };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
	try {
		const raw = fs.readFileSync(0, 'utf8');
		const input = JSON.parse(raw || '{}');
		const res = runGenericMemoryHook(input);
		process.stdout.write(`${JSON.stringify(res.output)}\n`);
	} catch (err) {
		if (err && err.exitCode === 2) {
			process.stderr.write(`${String(err.message || err)}\n`);
			process.exitCode = 2;
		}
	}
}
