// Thin generic (6th+) vendor memory hook adapter (v2.6.0 U5, Intake #204; v2.6.4 U2).
// Pure ASCII, <= 150 LOC, delegates all logic to memory-hook-core.mjs with zero core edits per vendor.
import fs from 'node:fs';
import path from 'node:path';
import { handleMemoryHook } from '../memory-hook-core.mjs';

export const PROVIDER = 'generic';

export function runGenericMemoryHook(event = {}, opts = {}) {
	const src = event && typeof event === 'object' ? event : {};
	const safeOpts = opts && typeof opts === 'object' ? opts : {};
	const provider = String(safeOpts.provider || src.provider || PROVIDER).trim().toLowerCase() || PROVIDER;
	const evName = String(src.event || src.hook_event_name || src.hookEventName || 'prompt');
	const rawTurnId = src.turnId ?? src.turn_id;
	const rawRole = src.role ?? src.agent_role ?? src.agentRole;
	const rawToolName = src.tool_name ?? src.toolName;
	const res = handleMemoryHook(
		{
			...src,
			provider,
			event: evName,
			session_id: String(src.session_id || src.conversation_id || src.conversationId || ''),
			...(rawTurnId !== undefined && rawTurnId !== null && String(rawTurnId) !== '' ? { turnId: String(rawTurnId) } : {}),
			...(rawRole !== undefined && rawRole !== null && String(rawRole) !== '' ? { role: String(rawRole) } : {}),
			...(rawToolName !== undefined && rawToolName !== null && String(rawToolName) !== '' ? { tool_name: String(rawToolName) } : {}),
		},
		{ ...safeOpts, provider },
	);
	const turn0Meta = {
		...(res.turn0BadgeStrip ? { badges: res.turn0BadgeStrip } : {}),
		...(res.sealCheck ? { sealStatus: res.sealStatus, sealCheck: res.sealCheck } : {}),
	};
	const output = res.bytes > 0
		? { provider: res.provider, indicator: res.ch1, context: res.text, receipt: res.receipt, ...turn0Meta }
		: { provider: res.provider, indicator: res.ch1, context: '', ...(res.seal ? { seal: res.seal } : {}), ...turn0Meta };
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
