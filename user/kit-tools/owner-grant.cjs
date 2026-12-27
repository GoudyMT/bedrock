'use strict';
// K176 (build 23b): the owner's yes from a card, for a cloud worker. A cloud worker has no pop-up, so the owner taps
// Yes on the lead thread's card, and the lead turns that tap into a one-time grant (grant.mjs): bound to one worker
// session (and, when given, a provider and its conversation id), one tool and the exact act the guard quoted, good for
// one hour (the pop-up yes's own limit; 4h for a ci-fix gate-yes grant bound to branch, baseSha and hunkSha, which only the closeout check reads that long), spent on first use. A tool call spends <hash>.tool-spent; the pre-push hook
// spends <hash>.push-spent through owner-yes.cjs, so one tool lift still covers the push that call runs. The launcher (kit-launch.cjs, and the plugin launcher) lifts one "Owner's yes needed" hold with it, never a
// subagent's call and never any other refusal.
// Limits: the grants folder is on the same machine and user as the worker. The guards refuse a tool write there and
// any runtime call that names the grant code, and the content hash catches a hand edit, but a program that writes a
// whole new grant some other way is not stopped (the hash has no key the worker cannot read): a slip-catcher like the
// pop-up path, not a lock.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { actText, FRESH_MS, GRANT_FILE, CONVERSATION_ID, SKEW_MS, throughLink } = require('./owner-yes.cjs');

const DIR = 'kit-grants';
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CARD = /^[A-Za-z0-9_.:-]{1,200}$/;
// A hyphen too: an MCP server's tools carry its name (mcp__t3-code__...).
const TOOL = /^[A-Za-z0-9_-]{1,100}$/;
// A grant names its provider and that provider's conversation id together, or neither.
const PROVIDERS = new Set(['claude', 'antigravity', 'grok']);
// The call a grant is spent on is named: four safe signs at least, so no empty, dotted or stream-like value binds one.
const TOOL_USE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;
const ASK = "Owner's yes needed: ";
// The same squash the guards match an act by (owner-yes.cjs): runs of spaces and tabs read as one, ends trimmed.
const squash = (s) => String(s).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
const homeOf = (env = process.env) => env.KIT_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
// A bound grant (kit-grant/3) also signs the branch, the base commit and the hash of the one gate hunk it was tapped for, so a
// grant cannot move to another branch, base or hunk. The 4h window is only the closeout check's, and only for a bound
// ci-fix gate-yes act (closeout.mjs kitGrantProof); lift() and the push check keep the one-hour limit for every grant.
const SESSION_GRANT_TTL_MS = 4 * 60 * 60 * 1000;
const BRANCH_REF = /^(?!-)[A-Za-z0-9._/@+-]{1,160}$/;
const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const isBoundCifixAct = (act) => /^ci-fix\s+gate-yes\b/.test(squash(act || ''));
const isBound = (g) => g.branch !== undefined || g.baseSha !== undefined || g.hunkSha !== undefined;
// owner-yes.cjs carries the same hash for the pre-push check (its own standalone reader).
const hashOf = (g) => {
	const base = [g.id, g.session, g.provider || '', g.conversationId || '', g.tool, g.act, g.card, g.at];
	if (isBound(g)) return crypto.createHash('sha256').update(JSON.stringify(['kit-grant/3', ...base, String(g.branch || ''), String(g.baseSha || ''), String(g.hunkSha || '')])).digest('hex');
	return crypto.createHash('sha256').update(JSON.stringify(['kit-grant/2', ...base])).digest('hex');
};
function validateBind({ branch, baseSha, hunkSha }) {
	if (typeof branch !== 'string' || !BRANCH_REF.test(branch) || branch === 'HEAD') throw new Error('the branch name is not a valid bound branch');
	if (typeof baseSha !== 'string' || !SHA40.test(baseSha)) throw new Error('the baseSha is not a 40-hex commit SHA');
	if (typeof hunkSha !== 'string' || !SHA64.test(hunkSha)) throw new Error('the hunkSha is not a 64-hex SHA-256');
}
// The card text the owner reads before the tap: what is bound and for how long, so the owner never taps a window the card did not say.
function formatOwnerCardPrompt({ act, branch, baseSha, hunkSha }) {
	if (branch !== undefined || baseSha !== undefined || hunkSha !== undefined) {
		validateBind({ branch, baseSha, hunkSha });
		const ttl = isBoundCifixAct(act) ? '4h' : '60m';
		return `Approve \`${act}\` on branch \`${branch}\` (base \`${baseSha}\`, hunk \`${hunkSha}\`, TTL ${ttl})?`;
	}
	return `Approve \`${act}\` (TTL 60m)?`;
}

// The lead's side: one grant, written whole or not at all (a temp file renamed into place).
function writeGrant({ home = homeOf(), session, tool, act, card, now = Date.now(), provider, conversationId, branch, baseSha, hunkSha }) {
	const a = squash(act || '');
	const bound = provider !== undefined || conversationId !== undefined;
	// Another provider names its sessions by its own conversation ids, which are not UUIDs.
	const other = bound && provider !== 'claude' && CONVERSATION_ID.test(String(session || ''));
	if (!SESSION.test(String(session || '')) && !other) throw new Error('the session id is not a session id');
	if (bound && !PROVIDERS.has(provider)) throw new Error(`the provider is not one of ${[...PROVIDERS].join(', ')}`);
	if (bound && !CONVERSATION_ID.test(String(conversationId || ''))) throw new Error('the conversation id is not a conversation id');
	if (!TOOL.test(String(tool || ''))) throw new Error('the tool is not a tool name');
	if (!CARD.test(String(card || ''))) throw new Error('the card id holds a sign a card id never has');
	if (!a || a.includes('`')) throw new Error('the act is empty or holds a backtick, which no guard can quote');
	const hasBind = branch !== undefined || baseSha !== undefined || hunkSha !== undefined;
	if (hasBind) validateBind({ branch, baseSha, hunkSha });
	const dir = path.join(home, DIR);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (throughLink(dir)) throw new Error(`${dir} is reached through a link`);
	// A bound grant is named by a SHA-256 of its own random bytes; an unbound one keeps the shorter name.
	const id = bound ? crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex') : crypto.randomBytes(16).toString('hex');
	const g = { id, session: String(session), ...(bound ? { provider, conversationId: String(conversationId) } : {}), tool: String(tool), act: a, card: String(card), at: new Date(now).toISOString(), ...(hasBind ? { branch, baseSha: baseSha.toLowerCase(), hunkSha: hunkSha.toLowerCase() } : {}) };
	g.hash = hashOf(g);
	const tmp = path.join(dir, `.${g.id}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(g), { flag: 'wx', mode: 0o600 });
	fs.renameSync(tmp, path.join(dir, `${g.id}.json`));
	return g;
}

// Whether the refusal holds only for the owner's yes: every merged reason (guard.cjs joins them with " | ") opens with
// "Owner's yes needed". The act each one quotes may hold " | " itself, so its quote is taken out first; anchored on the
// words before the quote, a quote can never reach across into the next reason.
function onlyAsks(reason, act) {
	const quote = `code span: \`${act}\``;
	const parts = String(reason).split(quote).join('code span: <act>').split(' | ');
	return parts.every((p) => p.startsWith(ASK));
}

// One grant read from its file: whole, unedited, a plain file (never a link), or null.
function readGrant(dir, name) {
	const file = path.join(dir, name);
	const st = fs.lstatSync(file);
	if (!st.isFile() || st.size > 64 * 1024) return null;
	const g = JSON.parse(fs.readFileSync(file, 'utf8'));
	if (!g || g.id !== name.slice(0, -5) || g.hash !== hashOf(g)) return null;
	return g;
}

/**
 * The launcher's answer, with one "Owner's yes needed" hold lifted by a matching grant, or the answer unchanged.
 *
 * Args:
 *     answer: the guard's merged answer for this call
 *     input: the hook input
 *     home: the Claude folder that holds kit-grants/
 *     now: the clock (tests)
 */
function lift(answer, input, home, now = Date.now()) {
	try {
		const h = answer && answer.hookSpecificOutput;
		if (!h || h.permissionDecision !== 'deny' || !input || input.agent_id) return answer;
		const act = actText(input);
		const session = String(input.session_id || '');
		const tool = String(input.tool_name || '');
		const call = String(input.tool_use_id || '');
		if (!act || act.includes('`') || !(SESSION.test(session) || CONVERSATION_ID.test(session)) || !TOOL_USE_ID.test(call) || !onlyAsks(h.permissionDecisionReason || '', act)) return answer;
		const dir = path.join(home, DIR);
		if (throughLink(dir) || !fs.lstatSync(dir).isDirectory()) return answer;
		for (const name of fs.readdirSync(dir).filter((n) => GRANT_FILE.test(n)).sort()) {
			let g = null;
			try { g = readGrant(dir, name); } catch { continue; }
			if (!g || (g.session !== session && g.conversationId !== session) || (input.provider && g.provider && g.provider !== String(input.provider).toLowerCase()) || g.tool !== tool || g.act !== act || !CARD.test(String(g.card))) continue;
			const at = Date.parse(g.at);
			// Fresh for an hour from the tap; a grant dated further ahead of this clock than the skew is no grant.
			if (!Number.isFinite(at) || now < at - SKEW_MS || now - at > FRESH_MS) continue;
			// A push already spent this grant.
			if (fs.existsSync(path.join(dir, `${g.hash}.push-spent`))) continue;
			// Spent before it is used, made whole or not at all: of two calls racing for it, one creates the mark. The
			// folders are walked again right before the write.
			if (throughLink(dir)) return answer;
			try { fs.writeFileSync(path.join(dir, `${g.hash}.tool-spent`), call, { flag: 'wx' }); } catch { continue; }
			const note = `Kit: the owner's yes from card ${g.card} was used for this act, once.`;
			return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: note, additionalContext: [note, h.additionalContext].filter(Boolean).join(' ') } };
		}
	} catch { /* a missing, unreadable or bad grants folder leaves the hold in place */ }
	return answer;
}

// A worker runs no grant.mjs: a grant is the lead's record of the owner's tap, and a session that wrote its own would
// be its own yes. Held from any kit-guarded session (the lead is a cloud thread the kit does not guard).
function runsGrantTool(input) {
	if (!input || !['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal'].includes(String(input.tool_name))) return null;
	const command = String((input.tool_input && input.tool_input.command) ?? '');
	// The build 23b sweep: a run keyed on "node ... grant.mjs" missed its library (node -e require), a copy, a quoted
	// node path and a pipe into node. Any command that starts a JavaScript runtime and names the grant code or its folder
	// is held; naming the files with no runtime (git add, a read) is no run.
	const hitGrant = (flat) => /(^|[^A-Za-z0-9_])(node|nodejs|bun|deno)(\.exe)?([^A-Za-z0-9_]|$)/i.test(flat) && /(^|[^A-Za-z0-9_.-])grant\.mjs\b|owner-grant\.cjs|writeGrant|kit-grants/i.test(flat);
	if (!hitGrant(command.replace(/["'`^]/g, '').replace(/\\/g, ' ')) && !hitGrant(command.replace(/["'`\\^]/g, ''))) return null;
	return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Never by a tool: grant.mjs records the owner\'s tap on a card, so only the lead thread runs it, never a session the kit guards. Hand the act back to the lead, quoted exactly.' } };
}

module.exports = { lift, writeGrant, hashOf, formatOwnerCardPrompt, isBoundCifixAct, runsGrantTool, homeOf, onlyAsks, FRESH_MS, SESSION_GRANT_TTL_MS, DIR };
