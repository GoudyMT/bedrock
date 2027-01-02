// Thin Antigravity memory hook adapter (v2.6.0 U5, Intake #204; v2.6.4 U2, Intake #239).
// Pure ASCII, <= 150 LOC, delegates all logic to memory-hook-core.mjs.
// NG #443: never emits injectSteps on PreToolUse; routes prompt context to PreInvocation.
import fs from 'node:fs';
import path from 'node:path';
import { handleMemoryHook } from '../memory-hook-core.mjs';

export const PROVIDER = 'agy';

const T3_OPEN_TAG = '<t3_code_instructions>';
const T3_CLOSE_TAG = '</t3_code_instructions>';

// Linear-time (ReDoS-safe) strip of <t3_code_instructions>...</t3_code_instructions> blocks.
export function stripT3CodeInstructions(text) {
	if (typeof text !== 'string' || text === '') return '';
	const lower = text.replace(/[A-Z]+/g, (s) => s.toLowerCase());
	const firstOpen = lower.indexOf(T3_OPEN_TAG);
	if (firstOpen === -1) return text;
	const chunks = [];
	let cursor = 0;
	let stripped = false;
	let open = firstOpen;
	while (open !== -1) {
		const close = lower.indexOf(T3_CLOSE_TAG, open + T3_OPEN_TAG.length);
		if (close === -1) break;
		chunks.push(text.slice(cursor, open));
		cursor = close + T3_CLOSE_TAG.length;
		stripped = true;
		open = lower.indexOf(T3_OPEN_TAG, cursor);
	}
	if (!stripped) return text;
	chunks.push(text.slice(cursor));
	return chunks.join('').replace(/\n{3,}/g, '\n\n').trim();
}

export function runAgyMemoryHook(event = {}, opts = {}) {
	const src = event && typeof event === 'object' ? event : {};
	const evName = String(src.hookEventName || src.hook_event_name || src.event || 'PreInvocation');
	const rawTurnId = src.turnId ?? src.turn_id;
	const rawRole = src.role ?? src.agent_role ?? src.agentRole;
	const rawToolName = src.tool_name ?? src.toolName ?? (src.toolCall && typeof src.toolCall === 'object' ? src.toolCall.name : undefined);
	const rawPrompt = src.lastUserInput ?? src.prompt ?? src.text ?? '';
	const prompt = stripT3CodeInstructions(typeof rawPrompt === 'string' ? rawPrompt : String(rawPrompt));
	const res = handleMemoryHook(
		{
			...src,
			provider: PROVIDER,
			hookEventName: evName,
			prompt,
			session_id: String(src.conversationId || src.conversation_id || src.session_id || ''),
			...(rawTurnId !== undefined && rawTurnId !== null && String(rawTurnId) !== '' ? { turnId: String(rawTurnId) } : {}),
			...(rawRole !== undefined && rawRole !== null && String(rawRole) !== '' ? { role: String(rawRole) } : {}),
			...(rawToolName !== undefined && rawToolName !== null && String(rawToolName) !== '' ? { tool_name: String(rawToolName) } : {}),
		},
		{ ...opts, provider: PROVIDER },
	);
	let output = {};
	const isPromptEvent = evName === 'PreInvocation' || evName === 'SessionStart';
	const badgeStrip = res.turn0BadgeStrip || '';
	if (isPromptEvent && res.mode === 'enforce') {
		const parts = [badgeStrip, res.bytes > 0 ? res.text : ''].filter(Boolean);
		if (parts.length > 0) {
			output = {
				injectSteps: [{ systemMessage: { systemMessage: parts.join('\n') } }],
				...(badgeStrip ? { badges: badgeStrip } : {}),
				...(res.sealCheck ? { sealStatus: res.sealStatus, sealCheck: res.sealCheck } : {}),
			};
		}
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
