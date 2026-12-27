#!/usr/bin/env node
// K176 (build 23b): the lead's side of the owner's yes from a card. After the owner taps Yes on the lead thread's card
// for an act a cloud worker handed back, the lead records it as a one-time grant the worker's launcher accepts:
//   node grant.mjs <worker session id> <tool> "<the exact act the guard quoted>" <card id> [<provider> [<conversation id>]]
// The provider is claude (the default), antigravity or grok; the conversation id is that provider's, the session id when
// none is given. The grant file is named by a SHA-256.
// The grant is written under <Claude folder>/kit-grants/ (KIT_CLAUDE_HOME, then CLAUDE_CONFIG_DIR, then ~/.claude: set
// it to the worker's Claude folder). It is good for one hour (4h for a ci-fix gate-yes grant bound to a branch, a base
// commit and a gate hunk, for the closeout check only) and one call. A session never grants itself.
// Bound grant (kit-grant/3): add --branch <branch> --base-sha <40 hex> --hunk-sha <64 hex> (the three come from
// `closeout.mjs gate-hunk`). --prompt prints the card text the owner reads before the tap (it needs no <card id>) and writes
// nothing; without it the card text is printed first and the grant is written after it.
import { createRequire } from 'node:module';

const { writeGrant, formatOwnerCardPrompt, isBoundCifixAct, homeOf, FRESH_MS, SESSION_GRANT_TTL_MS } = createRequire(import.meta.url)('./owner-grant.cjs');
const FLAGS = { '--branch': 'branch', '--base-sha': 'baseSha', '--hunk-sha': 'hunkSha' };
const rawArgs = process.argv.slice(2);
const posArgs = [];
const bind = {};
let promptOnly = false;
let badFlag = false;
for (let i = 0; i < rawArgs.length; i++) {
	if (rawArgs[i] === '--prompt') promptOnly = true;
	else if (Object.hasOwn(FLAGS, rawArgs[i])) {
		const v = rawArgs[++i];
		if (v === undefined) badFlag = true;
		else bind[FLAGS[rawArgs[i - 1]]] = v;
	} else posArgs.push(rawArgs[i]);
}
const [session, tool, act, card, provider = 'claude', conversationId = session] = posArgs;
if (badFlag || !session || !tool || !act || (!promptOnly && !card)) {
	console.error('Usage: node grant.mjs [--prompt] <worker session id> <tool> "<exact act>" [<card id>] [<provider> [<conversation id>]] [--branch <branch> --base-sha <sha> --hunk-sha <sha>]');
	process.exit(2);
}
// The tool shell names the session that runs it: a worker granting itself would be its own yes.
const own = ['CLAUDE_CODE_SESSION_ID', 'GROK_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID'].map((k) => process.env[k]).filter(Boolean);
if (own.includes(session) || own.includes(conversationId)) {
	console.error('Refused: a session cannot grant itself. Only the lead records the owner\'s tap, for a worker.');
	process.exit(1);
}
try {
	console.log(`Owner card prompt (before tap): ${formatOwnerCardPrompt({ act, ...bind })}`);
	if (promptOnly) process.exit(0);
	const g = writeGrant({ home: homeOf(), session, tool, act, card, provider, conversationId, ...bind });
	const longTtl = g.hunkSha !== undefined && isBoundCifixAct(g.act);
	const until = new Date(Date.parse(g.at) + (longTtl ? SESSION_GRANT_TTL_MS : FRESH_MS)).toISOString();
	console.log(`Grant ${g.id} for ${g.tool} in session ${g.session}, provider ${g.provider}, conversation ${g.conversationId}, from card ${g.card}, granted at ${g.at}, good until ${until} (${longTtl ? '4h' : '60m'}), once: ${g.act}`);
} catch (e) {
	console.error(`Refused: ${e.message}. No grant written.`);
	process.exit(1);
}
