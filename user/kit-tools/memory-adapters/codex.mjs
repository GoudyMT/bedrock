// Thin Codex memory hook/CLI adapter (v2.6.0 U5, Intake #204; v2.6.4 U2).
// Pure ASCII, <= 150 LOC, delegates all logic to memory-hook-core.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { handleMemoryHook } from '../memory-hook-core.mjs';

export const PROVIDER = 'codex';

export function runCodexMemoryHook(event = {}, opts = {}) {
	const src = event && typeof event === 'object' ? event : {};
	const evName = String(src.event || src.hook_event_name || src.hookEventName || 'prompt');
	const rawTurnId = src.turnId ?? src.turn_id;
	const rawRole = src.role ?? src.agent_role ?? src.agentRole;
	const rawToolName = src.tool_name ?? src.toolName;
	const res = handleMemoryHook(
		{
			...src,
			provider: PROVIDER,
			event: evName,
			session_id: String(src.thread_id || src.session_id || src.conversation_id || src.conversationId || process.env.CODEX_THREAD_ID || ''),
			...(rawTurnId !== undefined && rawTurnId !== null && String(rawTurnId) !== '' ? { turnId: String(rawTurnId) } : {}),
			...(rawRole !== undefined && rawRole !== null && String(rawRole) !== '' ? { role: String(rawRole) } : {}),
			...(rawToolName !== undefined && rawToolName !== null && String(rawToolName) !== '' ? { tool_name: String(rawToolName) } : {}),
		},
		{ ...opts, provider: PROVIDER },
	);
	const turn0Meta = {
		...(res.turn0BadgeStrip ? { badges: res.turn0BadgeStrip } : {}),
		...(res.sealCheck ? { sealStatus: res.sealStatus, sealCheck: res.sealCheck } : {}),
	};
	const output = res.bytes > 0
		? { context: res.text, indicator: res.ch1, receipt: res.receipt, ...turn0Meta }
		: (res.seal
			? { indicator: res.ch1, seal: res.seal, ...turn0Meta }
			: (Object.keys(turn0Meta).length > 0 ? { indicator: res.ch1, ...turn0Meta } : {}));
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
