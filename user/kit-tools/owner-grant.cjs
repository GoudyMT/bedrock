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
const { actText, FRESH_MS, SESSION_GRANT_TTL_MS, GRANT_FILE, CONVERSATION_ID, SKEW_MS, throughLink, isCanonicalRepoRelPath, parseCifixGateActFile, isBoundCifixAct, isBoundGrant, liveCifixBindCtx, revokeGrant, isGrantRevoked, cardTombstoneName } = require('./owner-yes.cjs');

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
const BRANCH_REF = /^(?!-)[A-Za-z0-9._/@+-]{1,160}$/;
const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const isBound = isBoundGrant;
const hashOf = (g) => {
	const base = [g.id, g.session, g.provider || '', g.conversationId || '', g.tool, g.act, g.card, g.at];
	if (isBound(g)) return crypto.createHash('sha256').update(JSON.stringify(['kit-grant/3', ...base, String(g.branch || ''), String(g.baseSha || ''), String(g.hunkSha || ''), String(g.bindFile || '')])).digest('hex');
	return crypto.createHash('sha256').update(JSON.stringify(['kit-grant/2', ...base])).digest('hex');
};
function validateBind({ branch, baseSha, hunkSha }) {
	if (typeof branch !== 'string' || !BRANCH_REF.test(branch) || branch === 'HEAD' || SHA40.test(branch)) throw new Error('the branch name is not a valid bound branch');
	if (typeof baseSha !== 'string' || !SHA40.test(baseSha)) throw new Error('the baseSha is not a 40-hex commit SHA');
	if (typeof hunkSha !== 'string' || !SHA64.test(hunkSha)) throw new Error('the hunkSha is not a 64-hex SHA-256');
}
function formatOwnerCardPrompt({ act, branch, baseSha, headSha, hunkSha, bindFile }) {
	const a = squash(act || '');
	if (branch !== undefined || baseSha !== undefined || headSha !== undefined || hunkSha !== undefined || bindFile !== undefined) {
		if (headSha !== undefined) throw new Error('headSha is not accepted on kit-grant/3');
		if (!isBoundCifixAct(a)) throw new Error('kit-grant/3 is allowed only for ci-fix gate-yes acts');
		validateBind({ branch, baseSha, hunkSha });
		const actFile = parseCifixGateActFile(a);
		if (!actFile || typeof bindFile !== 'string' || !isCanonicalRepoRelPath(bindFile) || bindFile !== actFile) {
			throw new Error('ci-fix gate-yes kit-grant/3 requires canonical repo-relative bindFile matching the act file');
		}
		return `Approve \`${a}\` on branch \`${branch}\` (file \`${bindFile}\`, base \`${baseSha}\`, hunk \`${hunkSha}\`, TTL 4h)?`;
	}
	return `Approve \`${a}\` (TTL 60m)?`;
}

// The lead's side: one grant, written whole or not at all (a temp file renamed into place).
function writeGrant({ home = homeOf(), session, tool, act, card, now = Date.now(), provider, conversationId, branch, baseSha, headSha, hunkSha, bindFile, bind = null }) {
	const a = squash(act || '');
	const bound = provider !== undefined || conversationId !== undefined;
	const other = bound && provider !== 'claude' && CONVERSATION_ID.test(String(session || ''));
	if (!SESSION.test(String(session || '')) && !other) throw new Error('the session id is not a session id');
	if (bound && !PROVIDERS.has(provider)) throw new Error(`the provider is not one of ${[...PROVIDERS].join(', ')}`);
	if (bound && !CONVERSATION_ID.test(String(conversationId || ''))) throw new Error('the conversation id is not a conversation id');
	if (!TOOL.test(String(tool || ''))) throw new Error('the tool is not a tool name');
	if (!CARD.test(String(card || ''))) throw new Error('the card id holds a sign a card id never has');
	if (!a || a.includes('`')) throw new Error('the act is empty or holds a backtick, which no guard can quote');
	if (branch !== undefined || baseSha !== undefined || headSha !== undefined || hunkSha !== undefined || bindFile !== undefined) {
		throw new Error('caller-supplied branch/baseSha/headSha/hunkSha/bindFile are refused; pass bind { root, base, relFile } so writeGrant computes live git state');
	}
	let v3Fields = null;
	if (bind !== null && bind !== undefined) {
		if (!isBoundCifixAct(a)) throw new Error('kit-grant/3 is allowed only for ci-fix gate-yes acts');
		if (typeof bind !== 'object' || !bind.root || !bind.base) throw new Error('kit-grant/3 requires live git bind { root, base, relFile }');
		if (bind.end !== undefined || bind.branch !== undefined || bind.baseSha !== undefined || bind.headSha !== undefined || bind.hunkSha !== undefined || bind.bindFile !== undefined) {
			throw new Error('caller-shaped bind fields (including end) inside bind are refused');
		}
		const actFile = parseCifixGateActFile(a);
		const relFile = typeof bind.relFile === 'string' ? bind.relFile : '';
		if (!actFile || !isCanonicalRepoRelPath(relFile) || relFile !== actFile) {
			throw new Error('ci-fix gate-yes kit-grant/3 requires canonical repo-relative bindFile matching the act file');
		}
		const live = liveCifixBindCtx(bind.root, bind.base, relFile);
		if (!live) throw new Error('kit-grant/3 live git ci-fix bind context could not be resolved at branch tip HEAD');
		validateBind(live);
		v3Fields = { schema: 'kit-grant/3', branch: live.branch, baseSha: live.baseSha, hunkSha: live.hunkSha, bindFile: live.bindFile };
	}
	const dir = path.join(home, DIR);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (throughLink(dir)) throw new Error(`${dir} is reached through a link`);
	const id = (bound || v3Fields) ? crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex') : crypto.randomBytes(16).toString('hex');
	const g = { ...(v3Fields || {}), id, session: String(session), ...(bound ? { provider, conversationId: String(conversationId) } : {}), tool: String(tool), act: a, card: String(card), at: new Date(now).toISOString() };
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
			if (isGrantRevoked(dir, g)) continue;
			const at = Date.parse(g.at);
			// R6-P1-1 / Option A (rule:outward-acts): lift() keeps the 60m FRESH_MS ceiling on ALL grants; 4h is closeout alone.
			if (!Number.isFinite(at) || now < at - SKEW_MS || now - at > FRESH_MS) continue;
			if (isBoundGrant(g)) {
				if (g.headSha !== undefined || !isBoundCifixAct(g.act)) continue;
				const actFile = parseCifixGateActFile(g.act);
				if (!actFile || typeof g.bindFile !== 'string' || !isCanonicalRepoRelPath(g.bindFile) || g.bindFile !== actFile) continue;
				const cwd = String(input.cwd || process.cwd());
				const ctx = liveCifixBindCtx(cwd, g.baseSha, g.bindFile);
				if (!ctx || g.branch !== ctx.branch || String(g.baseSha || '').toLowerCase() !== ctx.baseSha || String(g.hunkSha || '').toLowerCase() !== ctx.hunkSha) continue;
			}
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

module.exports = { lift, writeGrant, hashOf, formatOwnerCardPrompt, isCanonicalRepoRelPath, parseCifixGateActFile, isBoundCifixAct, isBoundGrant, liveCifixBindCtx, revokeGrant, isGrantRevoked, cardTombstoneName, runsGrantTool, homeOf, onlyAsks, FRESH_MS, SESSION_GRANT_TTL_MS, DIR };
