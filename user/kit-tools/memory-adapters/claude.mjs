// Thin Claude memory hook adapter (v2.6.0 U5, Intake #204).
// Pure ASCII, <= 150 LOC, delegates all logic to memory-hook-core.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { handleMemoryHook } from '../memory-hook-core.mjs';

export const PROVIDER = 'claude';

export function runClaudeMemoryHook(event = {}, opts = {}) {
	const src = event && typeof event === 'object' ? event : {};
	const evName = String(src.hook_event_name || src.hookEventName || src.event || 'UserPromptSubmit');
	const rawTurnId = src.turnId ?? src.turn_id;
	const rawRole = src.role ?? src.agent_role;
	const rawToolName = src.tool_name ?? src.toolName;
	const res = handleMemoryHook(
		{
			...src,
			provider: PROVIDER,
			hook_event_name: evName,
			session_id: String(src.session_id || src.conversation_id || src.conversationId || ''),
			...(rawTurnId !== undefined && rawTurnId !== null && String(rawTurnId) !== '' ? { turnId: String(rawTurnId) } : {}),
			...(rawRole !== undefined && rawRole !== null && String(rawRole) !== '' ? { role: String(rawRole) } : {}),
			...(rawToolName !== undefined && rawToolName !== null && String(rawToolName) !== '' ? { tool_name: String(rawToolName) } : {}),
		},
		{ ...opts, provider: PROVIDER },
	);
	let output = null;
	const isPromptEvent = evName === 'UserPromptSubmit' || evName === 'PreInvocation' || evName === 'SessionStart';
	const badgeStrip = res.turn0BadgeStrip || '';
	if (isPromptEvent && res.mode === 'enforce') {
		const parts = [badgeStrip, res.bytes > 0 ? res.text : ''].filter(Boolean);
		if (parts.length > 0) {
			output = {
				hookSpecificOutput: {
					hookEventName: evName,
					additionalContext: parts.join('\n'),
					...(badgeStrip ? { badges: badgeStrip } : {}),
					...(res.sealCheck ? { sealStatus: res.sealStatus, sealCheck: res.sealCheck } : {}),
				},
			};
		}
	} else if (res.bytes > 0 && evName === 'PreToolUse') {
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
