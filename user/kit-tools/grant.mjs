#!/usr/bin/env node
// K176 + #232-C Rev7: owner card grant CLI with ci-fix gate-yes-only live git-bound kit-grant/3 and persistent revocation tombstones.
// Mint:   node grant.mjs [--prompt] <session> <tool> "<exact act>" [<card id>] [<provider> [<conversation id>]] [--base <rev> --file <relFile> [--repo <dir>]]
// Revoke: node grant.mjs revoke <grant-id|grant-hash|card-id> [--reason <text>]
import { createRequire } from 'node:module';

const {
	writeGrant,
	formatOwnerCardPrompt,
	isCanonicalRepoRelPath,
	parseCifixGateActFile,
	isBoundCifixAct,
	liveCifixBindCtx,
	revokeGrant,
	homeOf,
	FRESH_MS,
	SESSION_GRANT_TTL_MS,
} = createRequire(import.meta.url)('./owner-grant.cjs');

const rawArgs = process.argv.slice(2);
if (rawArgs[0] === 'revoke') {
	let target = '';
	let reason = 'owner-revoked';
	let bad = false;
	for (let i = 1; i < rawArgs.length; i++) {
		const a = rawArgs[i];
		if (a === '--reason') {
			const v = rawArgs[++i];
			if (v === undefined) bad = true;
			else reason = v;
		} else if (a.startsWith('--reason=')) {
			reason = a.slice('--reason='.length);
		} else if (a.startsWith('-')) {
			bad = true;
		} else if (!target) {
			target = a;
		} else {
			bad = true;
		}
	}
	if (bad || !target) {
		console.error('Usage: node grant.mjs revoke <grant-id|grant-hash|card-id> [--reason <text>]');
		process.exit(2);
	}
	try {
		const res = revokeGrant(homeOf(), target, { reason });
		console.log(`Revoked ${res.target} (${res.matchedCount} grant(s)): ${res.tombstones.join(', ')}`);
		process.exit(0);
	} catch (e) {
		console.error(`Refused: ${e.message}.`);
		process.exit(1);
	}
}

const FLAGS = { '--repo': 'repo', '--base': 'base', '--bind-base': 'base', '--file': 'relFile' };
const BANNED_FLAGS = ['--branch', '--base-sha', '--hunk-sha', '--head-sha', '--end'];
const posArgs = [];
const bindOpts = {};
let promptOnly = false;
let badFlag = false;
let bannedFlag = '';
for (let i = 0; i < rawArgs.length; i++) {
	const arg = rawArgs[i];
	if (arg === '--prompt') {
		promptOnly = true;
		continue;
	}
	const hitBanned = BANNED_FLAGS.find((bf) => arg === bf || arg.startsWith(`${bf}=`));
	if (hitBanned) {
		bannedFlag = hitBanned;
		if (arg === hitBanned && i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith('-')) i++;
		continue;
	}
	if (Object.hasOwn(FLAGS, arg)) {
		const v = rawArgs[++i];
		if (v === undefined) badFlag = true;
		else bindOpts[FLAGS[arg]] = v;
		continue;
	}
	const eqFlag = Object.keys(FLAGS).find((fk) => arg.startsWith(`${fk}=`));
	if (eqFlag) {
		bindOpts[FLAGS[eqFlag]] = arg.slice(eqFlag.length + 1);
		continue;
	}
	if (arg.startsWith('-')) {
		badFlag = true;
		continue;
	}
	posArgs.push(arg);
}
if (bannedFlag) {
	console.error(`Refused: caller-supplied ${bannedFlag} is not accepted; pass --base <rev> --file <relFile> [--repo <dir>] so grant.mjs computes bind live at branch tip HEAD.`);
	process.exit(1);
}
const [session, tool, act, card, provider = 'claude', conversationId = session] = posArgs;
if (badFlag || !session || !tool || !act || (!promptOnly && !card)) {
	console.error('Usage: node grant.mjs [--prompt] <worker session id> <tool> "<exact act>" [<card id>] [<provider> [<conversation id>]] [--base <rev> --file <relFile> [--repo <dir>]]');
	process.exit(2);
}
const own = ['CLAUDE_CODE_SESSION_ID', 'GROK_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID'].map((k) => process.env[k]).filter(Boolean);
if (own.includes(session) || own.includes(conversationId)) {
	console.error("Refused: a session cannot grant itself. Only the lead records the owner's tap, for a worker.");
	process.exit(1);
}
try {
	let bind = null;
	let previewBind = {};
	if (bindOpts.base !== undefined || bindOpts.relFile !== undefined || bindOpts.repo !== undefined) {
		if (!isBoundCifixAct(act)) throw new Error('kit-grant/3 is allowed only for ci-fix gate-yes acts');
		if (bindOpts.base === undefined) throw new Error('kit-grant/3 requires --base <rev>');
		const root = bindOpts.repo || process.cwd();
		const actFile = parseCifixGateActFile(act);
		const relFile = typeof bindOpts.relFile === 'string' ? bindOpts.relFile : '';
		if (!actFile || !isCanonicalRepoRelPath(relFile) || relFile !== actFile) {
			throw new Error('ci-fix gate-yes kit-grant/3 requires --file <canonical-repo-rel-path> matching the act file');
		}
		const live = liveCifixBindCtx(root, bindOpts.base, relFile);
		if (!live) throw new Error('kit-grant/3 live git ci-fix bind context could not be resolved at branch tip HEAD');
		bind = { root, base: bindOpts.base, relFile };
		previewBind = { branch: live.branch, baseSha: live.baseSha, hunkSha: live.hunkSha, bindFile: live.bindFile };
	}
	console.log(`Owner card prompt (before tap): ${formatOwnerCardPrompt({ act, ...previewBind })}`);
	if (promptOnly) process.exit(0);
	const g = writeGrant({ home: homeOf(), session, tool, act, card, provider, conversationId, bind });
	const longTtl = g.hunkSha !== undefined && isBoundCifixAct(g.act);
	const until = new Date(Date.parse(g.at) + (longTtl ? SESSION_GRANT_TTL_MS : FRESH_MS)).toISOString();
	console.log(`Grant ${g.id} for ${g.tool} in session ${g.session}, provider ${g.provider}, conversation ${g.conversationId}, from card ${g.card}, granted at ${g.at}, good until ${until} (${longTtl ? '4h' : '60m'}), once: ${g.act}`);
} catch (e) {
	console.error(`Refused: ${e.message}. No grant written.`);
	process.exit(1);
}
