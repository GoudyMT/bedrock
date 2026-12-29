'use strict';
// The owner's yes for one held act (T1, the owner 2026-11-10: "Pop-up record"). A guard that holds an act refuses it
// and names it; Claude asks the owner with Claude Code's choice pop-up (AskUserQuestion), the question quoting the act
// exactly in one code span (`...`), one option labelled "Yes" and one starting "No". When the owner picks Yes, the same
// act run again passes, once. The proof is the record Claude Code writes when a person answers: the session
// transcript's answered pop-up, marked accepted by the user, for a pop-up Claude asked with no answers filled in.
// Never Claude's own account of it.
// Limits: the transcript is a file of the same user; the owner-proof guard refuses tool writes to it, but a program
// that writes it outside the tools is not stopped (the hard layer for main is GitHub's protection). A subagent never
// gets a yes: its transcript is not the owner's.
// CLI, for the pre-push hook: node owner-yes.cjs --push <ref> [force|delete] [<git common dir>]  exits 0 when the owner said yes, in this session's
// pop-up, to a push command naming that ref's branch or tag in the last hour.
// A worker has no pop-up: its yes is a grant (owner-grant.cjs). node owner-yes.cjs --push-check [--remote=<name>]
// <[force:|delete:]ref>...  prints the ids of the grants that cover every ref, spending nothing; node owner-yes.cjs
// --push-spend <id>...  spends them, once.
const fs = require('fs');
const os = require('os');
const path = require('path');

// How long a yes stays good: long enough to run the act, short enough that an old answer does not linger.
const FRESH_MS = 60 * 60 * 1000;
// install project fills this in, so a caller cannot move the transcripts with CLAUDE_CONFIG_DIR.
const INSTALLED_HOME = "{{CLAUDE_HOME}}";
const home = () => (INSTALLED_HOME.startsWith('{' + '{') ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') : INSTALLED_HOME);
const slash = (p) => path.resolve(p).split('\\').join('/').toLowerCase();
// The words an act is matched by: runs of spaces and tabs read as one, ends trimmed. A line break stays one: a shell
// runs a new line as a new command, so a quote on one line never stands for an act on two (the 1.25.0 sweep).
const squash = (s) => String(s).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
// The answer that is a yes: the label "Yes" itself (with the pop-up's "(Recommended)" mark). A label that limits it
// ("Yes, but only a dry run") is not the act quoted, so it is no yes (the 1.25.0 sweep).
const YES_LABEL = /^yes(\s*\(recommended\))?$/i;

// The tools of the T3 Code server whose call leaves the machine, or changes what the owner sees there: each waits for
// the owner's yes (guard.cjs). A host names them bare or with the server's prefix.
const OUTWARD_TOOLS = ['pull_request_create', 'pull_request_update', 'pull_request_review', 'pull_request_merge', 'pull_request_respond', 'ci_rerun', 'create_issue', 'comment_on_issue', 'set_issue_state', 't3_project_create', 't3_project_update', 't3_project_delete', 't3_project_clone', 't3_environment_preferences_update', 't3_theme_set', 'request_secret'];
const MCP_PREFIX = /^(?:mcp__(?:plugin_[\w-]+_)?t3-code__|mcp_t3-code_)/;

// The act as the pop-up must quote it. A write is bound to everything that decides what it writes: the place it
// replaces and the text it puts there. A tool whose input is not one of these shapes gets no act, so no yes.
function actText(input) {
	const t = (input && input.tool_input) || {};
	const name = String((input && input.tool_name) || '');
	const str = (v) => typeof v === 'string';
	if (['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal'].includes(name)) return str(t.command) ? squash(t.command) : '';
	if (name === 'Write' && str(t.file_path) && str(t.content)) return squash(`Write ${t.file_path}: ${t.content}`);
	// An edit whose text holds the quote's own separators would read as another edit, so it has no act and no yes: the
	// owner makes that edit (the 1.25.0 sweep, R1.5). Any "=>" or ";" at all, so no split at an edge reads two ways
	// (the review on ceecedd).
	const sep = (s) => /=>|;/.test(s);
	if (['Edit', 'MultiEdit'].includes(name) && [t.old_string, t.new_string, ...(Array.isArray(t.edits) ? t.edits.flatMap((e) => [e && e.old_string, e && e.new_string]) : [])].some((s) => str(s) && sep(s))) return '';
	if (name === 'Edit' && str(t.file_path) && str(t.old_string) && str(t.new_string)) return squash(`Edit ${t.file_path}${t.replace_all ? ' (every match)' : ''}: ${t.old_string} => ${t.new_string}`);
	if (name === 'MultiEdit' && str(t.file_path) && Array.isArray(t.edits) && t.edits.every((e) => e && str(e.old_string) && str(e.new_string))) {
		return squash(`MultiEdit ${t.file_path}: ${t.edits.map((e) => `${e.old_string} => ${e.new_string}${e.replace_all ? ' (every match)' : ''}`).join(' ; ')}`);
	}
	// A process hold (a spawn, a message, a question) stops a call with no file or command to quote: its act is the tool, its
	// target and a hash of the whole input, so the quote names the call and no other (a backtick in a named part ends the quote).
	const digest = (v) => require('crypto').createHash('sha256').update(stable(v)).digest('hex').slice(0, 32);
	const plain = (v) => str(v) && !v.includes('`');
	// A readable start of the text the call sends, so the owner sees what the yes lifts; the hash binds the rest.
	const gist = (v) => squash((str(v) ? v : stable(v)).replace(/\s+/g, ' ').slice(0, 120));
	if (['Agent', 'Task'].includes(name) && plain(t.subagent_type || '') && plain(t.description || '') && str(t.prompt) && !gist(t.prompt).includes('`')) return squash(`${name} ${t.subagent_type || ''}: ${t.description || ''} | ${gist(t.prompt)} #${digest(t)}`);
	if (name === 'SendMessage' && plain(t.to) && t.message !== undefined && !gist(t.message).includes('`')) return squash(`SendMessage to ${t.to}: ${gist(t.message)} #${digest(t)}`);
	if (OUTWARD_TOOLS.includes(name.replace(MCP_PREFIX, '')) && !gist(t).includes('`')) return squash(`${name}: ${gist(t)} #${digest(t)}`);
	// A pop-up with its answers filled in is no question to a person, so it has no act and no yes.
	if (name === 'AskUserQuestion' && Array.isArray(t.questions) && t.answers === undefined) return `AskUserQuestion #${digest(t)}`;
	return '';
}
// The input as text that does not depend on key order.
function stable(v) {
	if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
	if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
	return JSON.stringify(v === undefined ? null : v);
}

// A transcript's lines, read from its end: a yes counts only while fresh, so only the recent part can hold one, and a
// transcript past V8's string limit could otherwise never be read at all (the 1.25.0 sweep, R7.3). The first line of
// a cut read is a partial one and is dropped.
const TAIL_BYTES = 64 * 1024 * 1024;
// Keep raw tail lines only for a small window (single-session guards ask the same transcript several times), never
// unbounded across thousands of historical project transcripts (Relock R2 OOM fix).
const TAIL_MEMO = new Map();
const TAIL_MEMO_MAX = 4;
const YESES_MEMO = new Map();
const YESES_MEMO_MAX = 4096;

function readTailLines(file, st, cap = TAIL_BYTES) {
	if (st.size <= cap) return fs.readFileSync(file, 'utf8').split('\n');
	const buf = Buffer.alloc(cap);
	const fd = fs.openSync(file, 'r');
	try { fs.readSync(fd, buf, 0, cap, st.size - cap); } finally { fs.closeSync(fd); }
	return buf.toString('utf8').split('\n').slice(1);
}

function tailLines(file, cap = TAIL_BYTES) {
	const st = fs.statSync(file);
	const stamp = `${cap}:${st.size}:${st.mtimeMs}`;
	const kept = TAIL_MEMO.get(file);
	if (kept && kept.stamp === stamp) return kept.lines;
	const lines = readTailLines(file, st, cap);
	if (TAIL_MEMO.size >= TAIL_MEMO_MAX) TAIL_MEMO.delete(TAIL_MEMO.keys().next().value);
	TAIL_MEMO.set(file, { stamp, lines });
	return lines;
}

// Parse and cache only the tiny yeses() output per (file, stamp), letting raw transcript lines be garbage-collected
// immediately so scanning thousands of historical session transcripts never exhausts V8 heap.
function fileYeses(file, { all = false, cap = TAIL_BYTES, since = 0 } = {}) {
	const st = fs.statSync(file);
	if (since > 0 && st.isFile() && st.mtimeMs < since) return [];
	const stamp = `${cap}:${st.size}:${st.mtimeMs}`;
	let parsed = YESES_MEMO.get(file);
	if (!parsed || parsed.stamp !== stamp) {
		const lines = readTailLines(file, st, cap);
		parsed = { stamp, rows: yeses(lines, { all: true }) };
		if (YESES_MEMO.size >= YESES_MEMO_MAX) YESES_MEMO.delete(YESES_MEMO.keys().next().value);
		YESES_MEMO.set(file, parsed);
	}
	return all ? parsed.rows : parsed.rows.filter((y) => y.yes);
}

// R7.1 (build 23a): the record shape a person's answer must carry to count, in one place, so the readers here and the
// use check agree (it once read only whether .decision existed, K224). Claude Code does not document this field: if
// it changes, no yes is read (fail closed) and yesCanary names why.
const YES_RECORD = (e) => { const d = e && e.permissionDecision; return Boolean(d && d.decision === 'accept' && /^user(_temporary)?$/.test(String(d.source || ''))); };

// The code spans of a question: the acts it quotes, each read whole.
const spans = (question) => [...String(question).matchAll(/`([^`]+)`/g)].map((m) => squash(m[1]));

// Every accepted Yes in a transcript, oldest first: { at, acts, line, id } for each pop-up a person answered Yes to.
// With all, every answer a person gave, each with yes true or false: the owner's latest word on an act is the one
// that counts (the build 12 sweep: a later No took nothing back).
function yeses(lines, { all = false } = {}) {
	const asked = new Map();
	const out = [];
	for (let n = 0; n < lines.length; n++) {
		const raw = lines[n];
		if (!raw) continue;
		if (!raw.includes('AskUserQuestion') && !(raw.includes('tool_result') && raw.includes('permissionDecision'))) continue;
		let e;
		try { e = JSON.parse(raw); } catch { continue; }
		if (e.isSidechain) continue;
		const c = e.message && Array.isArray(e.message.content) ? e.message.content : [];
		for (const b of c) {
			if (!b) continue;
			// A pop-up Claude filled in itself is no person's answer.
			if (b.type === 'tool_use' && b.name === 'AskUserQuestion' && e.type === 'assistant' && b.input && b.input.answers === undefined && Array.isArray(b.input.questions)) asked.set(b.id, { questions: b.input.questions, line: n });
			if (b.type !== 'tool_result' || e.type !== 'user' || !asked.has(b.tool_use_id)) continue;
			const r = e.toolUseResult || {};
			if (!YES_RECORD(e) || !r.answers) continue;
			const at = Date.parse(e.timestamp);
			if (!Number.isFinite(at)) continue;
			const qs = asked.get(b.tool_use_id).questions;
			for (const [k, q] of qs.entries()) {
				const answer = String(r.answers[q.question] ?? '');
				const labels = (q.options || []).map((o) => String(o.label || ''));
				// Answers are kept by question text, so two questions of one text share one answer: neither is a yes.
				const twin = qs.filter((x) => x.question === q.question).length > 1;
				const yes = !twin && YES_LABEL.test(answer) && labels.includes(answer) && labels.some((l) => /^no\b/i.test(l));
				// K144 (build 18): each question of a pop-up is its own tap, kept by the pop-up's id and the question's place;
				// a pop-up of one question keeps the plain id, as taps spent before 1.44.0 were kept.
				const id = qs.length > 1 ? `${b.tool_use_id}_q${k}` : String(b.tool_use_id);
				if (yes || all) out.push({ at, acts: spans(q.question), text: squash(q.question), line: n, asked: asked.get(b.tool_use_id).line, id, yes, answer });
			}
		}
	}
	return out;
}

// Whether the transcript this hook names is the main session's own, in the Claude folder's transcripts.
function ownTranscript(input) {
	const file = String(input.transcript_path || '');
	if (!file || input.agent_id) return false;
	const root = slash(path.join(home(), 'projects')) + '/';
	if (!slash(file).startsWith(root)) return false;
	return !input.session_id || path.basename(file) === `${input.session_id}.jsonl`;
}

// The time of the owner's yes for this act, or null. A yes counts once: an act the session ran after the yes spends it.
function ownerYes(input, now = Date.now()) {
	const act = actText(input);
	if (!act || !ownTranscript(input)) return null;
	let lines;
	try { lines = tailLines(String(input.transcript_path)); } catch { return null; }
	// The owner's latest answer to a question quoting this act decides, and a yes counts only for a question that quotes
	// one act (the build 12 sweep: a later No took nothing back, and a question quoting two acts was a yes to both).
	const yes = yeses(lines, { all: true }).filter((y) => y.acts.includes(act)).pop();
	if (!yes || !yes.yes || yes.acts.length !== 1 || now - yes.at < 0 || now - yes.at > FRESH_MS) return null;
	// The yes is for the shell the held call ran in: Bash and PowerShell read the same text differently (the 1.25.0
	// sweep, R1.6). The last call of this act before the pop-up names it. With no held call before it, a question that
	// names one shell binds it (K97 and New 6, build 12: asking first cost a second tap); one naming none binds nothing.
	let tried = '';
	for (const raw of lines.slice(0, yes.asked)) {
		let e;
		try { e = JSON.parse(raw); } catch { continue; }
		if (e.isSidechain || e.type !== 'assistant') continue;
		for (const b of (e.message && Array.isArray(e.message.content) ? e.message.content : [])) {
			if (b && b.type === 'tool_use' && actText({ tool_name: b.name, tool_input: b.input }) === act) tried = String(b.name);
		}
	}
	const named = ['Bash', 'PowerShell'].filter((s) => new RegExp(`\\b${s}\\b`, 'i').test(yes.text.replace(/`[^`]*`/g, ' ')));
	if (!tried && named.length === 1) tried = named[0];
	const shell = ['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal'].includes(String(input.tool_name));
	if ((shell && !tried) || (tried && tried !== String(input.tool_name))) return null;
	// Spent by any run of the act after the pop-up was asked, the answer's own line or not: Claude Code writes every
	// tool call of a message before their results, so an act sent beside the pop-up sits above the answer (the 1.25.0
	// sweep: one tap ran it twice).
	for (const raw of lines.slice(yes.asked)) {
		let e;
		try { e = JSON.parse(raw); } catch { continue; }
		if (e.isSidechain || e.type !== 'assistant') continue;
		for (const b of (e.message && Array.isArray(e.message.content) ? e.message.content : [])) {
			if (b && b.type === 'tool_use' && b.id !== input.tool_use_id && actText({ tool_name: b.name, tool_input: b.input }) === act) return null;
		}
	}
	return spend(yes.id, input.tool_use_id) ? yes.at : null;
}

// One tap runs one call, across every session (the build 12 sweep: a forked session copies the transcript, tap and
// all, and each copy read it unspent). The first call a yes lets through is written in the Claude folder under the
// pop-up's id, made whole or not at all; another call finds it there. The same call asked again (each guard asks) passes.
function spend(popUp, call) {
	if (!call) return true;
	const dir = path.join(home(), 'kit-yes-spent');
	const file = path.join(dir, String(popUp).replace(/[^A-Za-z0-9_-]/g, '_'));
	// A pop-up spent before 1.44.0 was kept under its plain id, whatever question ran: each of its questions is spent.
	const plain = /_q\d+$/.test(String(popUp)) && path.join(dir, String(popUp).replace(/_q\d+$/, '').replace(/[^A-Za-z0-9_-]/g, '_'));
	if (plain && fs.existsSync(plain)) { try { return fs.readFileSync(plain, 'utf8') === String(call); } catch { return false; } }
	try {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, String(call), { flag: 'wx' });
		return true;
	} catch {
		try { return fs.readFileSync(file, 'utf8') === String(call); } catch { return false; }
	}
}

// The R7.1 canary: when no yes was read for an act, whether a person's Yes to it is in the transcript all the same, on a
// record that fails YES_RECORD. That means Claude Code changed the record, not that the owner said nothing: the named
// warning, or ''. It never grants; a No, a pop-up Claude filled in itself and a subagent's answer stay quiet.
function yesCanary(input, acts = [actText(input)]) {
	const want = acts.map((a) => squash(a)).filter(Boolean);
	if (!want.length || !input || !ownTranscript(input)) return '';
	let lines;
	try { lines = tailLines(String(input.transcript_path)); } catch { return ''; }
	const asked = new Map();
	let found = '';
	for (const raw of lines) {
		let e;
		try { e = JSON.parse(raw); } catch { continue; }
		if (!e || e.isSidechain) continue;
		for (const b of (e.message && Array.isArray(e.message.content) ? e.message.content : [])) {
			if (!b) continue;
			if (b.type === 'tool_use' && b.name === 'AskUserQuestion' && e.type === 'assistant' && b.input && b.input.answers === undefined && Array.isArray(b.input.questions)) asked.set(b.id, b.input.questions);
			if (b.type !== 'tool_result' || e.type !== 'user' || !asked.has(b.tool_use_id)) continue;
			const r = e.toolUseResult || {};
			if (!r.answers || typeof r.answers !== 'object') continue;
			const said = asked.get(b.tool_use_id).some((q) => q && spans(q.question).some((a) => want.includes(a)) && YES_LABEL.test(String(r.answers[q.question] ?? '')));
			if (!said) continue;
			// The newest answer to the act decides: a later good record clears an older changed one.
			found = YES_RECORD(e) ? '' : `Canary (R7.1): a Yes to this act is in the transcript, but its record's permissionDecision is ${JSON.stringify(e.permissionDecision ?? null).slice(0, 80)}, not {decision: "accept", source: "user..."}. Claude Code may have changed the record; the guards cannot read the owner's yes until the kit follows. Report this to the kit; asking again will not help.`;
		}
	}
	return found;
}

// What Claude is told when an act is held: how to get the owner's yes, or, in a subagent, to hand it back.
// With an act, the refusal names that one act to quote and run, so the session never has two to choose from (the
// 1.26.0 sweep, C7); `lead` opens the instruction ("To run it", or a condition such as "Only for a new repo's first push").
function howToAsk(input, act = '', lead = 'To run it') {
	if (input && input.agent_id) return ' A subagent cannot get that yes: leave this out and name it in your report, so the lead asks.';
	// A shell act's question names its shell, so a yes asked before any try binds it (K97, New 6, build 12).
	const shellWords = ['Bash', 'PowerShell'].includes(String(input && input.tool_name)) ? ` and the words "in ${input.tool_name}"` : '';
	if (act) return ` ${lead}: ask the owner with the AskUserQuestion pop-up, the question quoting this act exactly in one code span: \`${act}\`${shellWords}, one option labelled "Yes" and one starting "No", and nothing else in the same message; after the owner picks Yes, run that act, once.`;
	return ` ${lead}: ask the owner with the AskUserQuestion pop-up, the question quoting the act exactly in one code span (\`<the exact command>\`, or for a file \`Edit <file>: <old text> => <new text>\`)${shellWords}, one option labelled "Yes" and one starting "No", and nothing else in the same message; after the owner picks Yes, run it again unchanged, once.`;
}

// One voice for every refusal (T16a, the owner 2026-11-11): each opens with its kind, then the limit it hit, then what
// to do. The kinds: "Owner's yes needed" (the pop-up below), "Hand back" (a subagent cannot ask), "Never by a tool"
// (no yes makes a tool do it) and "Held" (the call cannot go on until something is put right: a guard that could not
// run or read the call, guard files not as install left them, a step's rules not yet read). The openings are the
// order a session acts on.
function askText(what, input, act = '', lead = 'To run it') {
	if (input && input.agent_id) return `Hand back: a subagent cannot get the owner's yes. Leave this out (${what}) and name it in your report, so the lead asks.`;
	let canary = '';
	try { canary = yesCanary(input, [actText(input), act]); } catch { /* the refusal stands without it */ }
	return `Owner's yes needed: ${what}.` + howToAsk(input, act, lead) + (canary ? ` ${canary}` : '');
}
const heldText = (what) => `Held: ${what}.`;
const yesText = (what) => `Owner's yes given in the pop-up for this exact command: ${what}.`;
const neverText = (what) => `Never by a tool: ${what}.`;

// The destination refs of a push command the owner said yes to, and whether it forces or deletes:
// `KIT_PUSH_APPROVED=1 git push origin main` -> { dests: ['main'], force: false, del: false }.
// This folder and every folder above it: the folders a session may have run in for this repo. A sibling folder whose
// name this one starts with is not one of them (the 1.25.0 sweep: "...\working" passed for "...\working-methodology").
function above(dir) {
	const out = [];
	for (let d = path.resolve(dir); ; d = path.dirname(d)) {
		out.push(d);
		if (path.dirname(d) === d) return out;
	}
}
// The git push options whose next word is their value, never the remote or a ref.
const PUSH_VALUED = new Set(['--push-option', '--repo', '--receive-pack', '--exec']);
function pushWords(act) {
	const cmds = [[]];
	let cur = '';
	let hasWord = false;
	let q = '';
	const end = () => { if (hasWord) cmds[cmds.length - 1].push(cur); cur = ''; hasWord = false; };
	for (let i = 0; i < act.length; i++) {
		const ch = act[i];
		if (q) { if (ch === q) q = ''; else cur += ch; continue; }
		if (ch === '"' || ch === "'") { q = ch; hasWord = true; continue; }
		if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
			end();
			if ((ch === '|' || ch === '&') && act[i + 1] === ch) i++;
			cmds.push([]);
			continue;
		}
		if (/\s/.test(ch)) { end(); continue; }
		cur += ch;
		hasWord = true;
	}
	end();
	return cmds;
}
function pushAct(act) {
	const w = pushWords(String(act || '')).find((c) => c.includes('git') && c.indexOf('push') > c.indexOf('git'));
	if (!w) return null;
	const at = w.indexOf('push');
	const flags = [];
	const words = [];
	let options = true;
	for (let i = at + 1; i < w.length; i++) {
		const x = w[i];
		if (!options || !x.startsWith('-')) { words.push(x); continue; }
		if (x === '--') { options = false; continue; }
		flags.push(x);
		if (x.startsWith('--')) {
			// A dry run sends nothing, so a yes to one is no yes to a push (git takes any prefix from --dr on).
			if (x.length >= 4 && '--dry-run'.startsWith(x)) return null;
			if (PUSH_VALUED.has(x)) i++;
			continue;
		}
		// A cluster of short options: n is a dry run, and o takes the rest of the word, or the next word, as its value.
		for (let c = 1; c < x.length; c++) {
			if (x[c] === 'n') return null;
			if (x[c] === 'o') { if (c === x.length - 1) i++; break; }
		}
	}
	const specs = words.slice(1);
	return {
		// The build 23a sweep: the remote the yes names, so a yes to push one remote is no yes for another.
		remote: words[0] || '',
		dests: specs.map((s) => s.replace(/^\+/, '').split(':').pop()),
		force: flags.some((f) => /^(-f|--force|--force-with-lease)$|^--force-with-lease=/.test(f) || (f.startsWith('-') && !f.startsWith('--') && f.includes('f'))) || specs.some((s) => s.startsWith('+')),
		del: flags.includes('-d') || flags.includes('--delete') || specs.some((s) => s.startsWith(':')),
	};
}

// Whether a yes to this act covers a push of this ref: a destination written in full (refs/heads/x, refs/tags/x) names
// only that kind of ref; a short name covers either, as git itself resolves it (the 1.25.0 sweep, R2.9: a yes to push
// a branch let a tag of the same name go).
function grantsRef(act, ref, kind = '', remote = '') {
	const p = pushAct(act);
	if (!p || (remote && p.remote !== remote)) return false;
	const short = String(ref).replace(/^refs\/(heads|tags)\//, '');
	const named = p.dests.some((d) => (/^refs\//.test(d) ? d === ref : d === short));
	return named && (kind !== 'force' || p.force) && (kind !== 'delete' || p.del);
}

// The pre-push hook's check behind the marker: this session's own transcript (Claude Code names the session in the
// tool shell), in this repo's folder of transcripts, holds a fresh Yes to a push whose destination is this ref, that
// forces or deletes only if the yes says so, and that no owner push of this ref in the push log has used yet.
// kind: '' (a plain push), 'force' or 'delete', as the hook read the ref line.
// remote: the remote the hook pushes to (its first argument), which the yes must name. maxAge: how old a yes may be, in
// minutes (the owner's own push takes 10, the build 23a sweep: a session id can name any session of the project).
function pushGrant(ref, sessionId, kind = '', common = '', repo = process.cwd(), now = Date.now(), remote = '', maxAge = FRESH_MS / 60000) {
	const name = String(ref).replace(/^refs\/(heads|tags)\//, '');
	if (!name || !/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return false;
	const root = path.join(home(), 'projects');
	// Claude Code names a project's transcript folder by its path, every other sign a dash: the session ran in this
	// repo or a folder above it, its name ending where a part of the path ends.
	const key = (p) => path.resolve(p).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
	let real = repo;
	try { real = fs.realpathSync.native(repo); } catch { /* as given */ }
	// The build 23a sweep: the session ran in this repo (or the main checkout of this worktree), not a folder above it
	// that holds other repos too.
	const keys = [real, common ? path.dirname(path.resolve(repo, common)) : real].map(key);
	let dirs = [];
	try { dirs = fs.readdirSync(root).filter((d) => keys.includes(d.toLowerCase())); } catch { return false; }
	// The push log the hook writes, in the repo's common git folder (a worktree shares it); unreadable but present
	// refuses, so a yes is never reused by hiding its use.
	const log = path.join(common || path.join(repo, '.git'), 'kit-push.log');
	let used = [];
	// A push of either kind of ref with this name spends a yes, so one tap to a short name allows one push (the review
	// on ceecedd).
	// K215 (build 23a): the owner's own push (owner-hand) now runs on a yes too, so its log line spends one.
	const kinds = [ref, `refs/heads/${name}`, `refs/tags/${name}`];
	try { used = fs.readFileSync(log, 'utf8').split('\n').map((l) => l.split(' ')).filter((p) => (p[1] === 'owner' || p[1] === 'owner-hand') && kinds.includes(p[2])).map((p) => Date.parse(p[0])); } catch (e) { if (e.code !== 'ENOENT') return false; }
	for (const d of dirs) {
		let rows;
		try { rows = fileYeses(path.join(root, d, `${sessionId}.jsonl`)); } catch { continue; }
		for (const y of rows) {
			if (now - y.at < 0 || now - y.at > Math.min(FRESH_MS, maxAge * 60000) || used.some((t) => !Number.isFinite(t) || t >= y.at)) continue;
			for (const a of y.acts) if (grantsRef(a, ref, kind, remote)) return true;
		}
	}
	return false;
}

// The owner's latest Yes to one act in this session's own transcript, in this repo's folder of transcripts, after a
// time: { at, tap } (tap names the answer, so one answer is used once), or null. For approve.mjs: an ask or a pause
// prints the act ("sweep yes <code>"), the lead quotes it in a pop-up, and the owner's tap is the yes.
// keys: precomputed folder keys read as given (lowercase, no walk above, no realpath of a built path); faults: an array that
// receives each read error other than ENOENT. Without them the folder and each one above it are read, as before.
function sessionYeses(sessionId, repo, { all = false, keys: given, faults, exact = false, claudeHome, since = 0 } = {}) {
	if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return [];
	const base = INSTALLED_HOME.startsWith('{' + '{') && claudeHome ? claudeHome : home();
	const root = path.join(base, 'projects');
	const key = (p) => path.resolve(p).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
	let real = repo;
	try { real = fs.realpathSync.native(repo); } catch { /* as given */ }
	const keys = Array.isArray(given) ? given.map((k) => String(k).toLowerCase()) : exact ? [key(real)] : above(real).map(key);
	const fault = (e) => { if (Array.isArray(faults) && e && e.code !== 'ENOENT') faults.push(e.code || 'error'); };
	let dirs = [];
	try { dirs = fs.readdirSync(root).filter((d) => keys.includes(d.toLowerCase())); } catch (e) { fault(e); return []; }
	const minMtime = typeof since === 'number' && Number.isFinite(since) && since > 0 ? since : 0;
	const out = [];
	for (const d of dirs) {
		try { out.push(...fileYeses(path.join(root, d, `${sessionId}.jsonl`), { all, since: minMtime })); } catch (e) { fault(e); continue; }
	}
	return out;
}
// Every answer the owner gave to one act after a time (with act null, to any pop-up), oldest first, a No included:
// { at, yes, answer }. For the loop's plan shadow (T7 slice 2), which counts a plan the owner answered No to as a
// disagreement, and (K210) reads what a No said to match it against the risks the verdict named.
function sessionAnswers(act, { since = 0, sessionId = process.env.CLAUDE_CODE_SESSION_ID, repo = process.cwd(), keys, faults, exact = false } = {}) {
	if (typeof since !== 'number' || !Number.isFinite(since)) return [];
	return sessionYeses(sessionId, repo, { all: true, keys, faults, exact, since }).filter((y) => y.at > since && (act === null || y.acts.includes(squash(act)))).map((y) => ({ at: y.at, yes: y.yes, answer: y.answer })).sort((a, b) => a.at - b.at);
}
// The owner's latest answer to one act after a time, as the guards read it: { at, yes, single, tap } or null. single is
// whether the question quoted this act alone (the build 13 sweep: the loop took any Yes, the newest even after a No, and
// a question quoting several acts as a Yes to each).
function sessionLatest(act, { since = 0, sessionId = process.env.CLAUDE_CODE_SESSION_ID, repo = process.cwd(), keys, faults, exact = false } = {}) {
	if (typeof since !== 'number' || !Number.isFinite(since)) return null;
	let best = null;
	for (const y of sessionYeses(sessionId, repo, { all: true, keys, faults, exact, since })) if (y.at > since && y.acts.includes(squash(act)) && (!best || y.at >= best.at)) best = { at: y.at, yes: y.yes, single: y.acts.length === 1, tap: `${sessionId}:${y.id}` };
	return best;
}
// Whether this session's transcript is longer than the part the readers read, so an old answer may be out of sight.
function sessionCut(sessionId, repo) {
	if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return false;
	const root = path.join(home(), 'projects');
	const key = (p) => path.resolve(p).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
	let real = repo;
	try { real = fs.realpathSync.native(repo); } catch { /* as given */ }
	const keys = above(real).map(key);
	let dirs = [];
	try { dirs = fs.readdirSync(root).filter((d) => keys.includes(d.toLowerCase())); } catch { return false; }
	return dirs.some((d) => { try { return fs.statSync(path.join(root, d, `${sessionId}.jsonl`)).size > TAIL_BYTES; } catch { return false; } });
}
function sessionYes(act, { since = 0, sessionId = process.env.CLAUDE_CODE_SESSION_ID, repo = process.cwd(), now = Date.now(), keys, faults, exact = true, claudeHome } = {}) {
	if (typeof since !== 'number' || !Number.isFinite(since) || typeof now !== 'number' || !Number.isFinite(now)) return null;
	const target = squash(act);
	let best = null;
	for (const y of sessionYeses(sessionId, repo, { all: true, keys, faults, exact, claudeHome, since })) if (y.at > since && y.acts.includes(target) && (!best || y.at >= best.at)) best = y;
	if (!best || !best.yes || best.acts.length !== 1 || now - best.at < 0 || now - best.at > FRESH_MS) return null;
	return { at: best.at, tap: `${sessionId}:${best.id}`, id: best.id, text: best.text };
}

// M7 (additive): the owner's passkey tap, asked of the kit-approve.cjs in the Claude folder with no session transcript
// in the loop, so a lane with no Claude transcript (Antigravity, Codex, Gemini) can still hold the owner's yes. The tool
// counts only when kit-install.json records its hash and the bytes read now match it; it is compiled from those bytes
// with builtin modules alone. Any fault (no record, a link, a wrong hash, a throw, anything but true) is a no, and the
// transcript readers above stay the fallback until V2.1.
function loadKitApprove() {
	const base = home();
	// An unfilled copy reads home() from CLAUDE_CONFIG_DIR, which a caller sets: the tap then counts only from the account's
	// own ~/.claude, so a planted folder with its own record and tool is never asked (R3-F1).
	if (INSTALLED_HOME.startsWith('{' + '{') && path.resolve(base) !== path.resolve(path.join(os.homedir(), '.claude'))) return null;
	const plain = (file) => { const st = fs.lstatSync(file, { throwIfNoEntry: false }); return Boolean(st && st.isFile() && !st.isSymbolicLink()); };
	const record = path.join(base, 'kit-install.json');
	const tool = path.join(base, 'kit-tools', 'kit-approve.cjs');
	if (!plain(record) || !plain(tool)) return null;
	const want = ((JSON.parse(fs.readFileSync(record, 'utf8')).files) || {})['kit-tools/kit-approve.cjs'];
	if (typeof want !== 'string' || !want) return null;
	const bytes = fs.readFileSync(tool);
	if (require('crypto').createHash('sha256').update(bytes).digest('hex') !== want) return null;
	const Module = require('module');
	const m = new Module(tool, null);
	m.filename = tool;
	m.paths = Module._nodeModulePaths(path.dirname(tool));
	m.require = (id) => { if (Module.isBuiltin(id)) return require(id); throw new Error(`unverified require ${id}`); };
	m._compile(bytes.toString('utf8'), tool);
	return m.exports;
}

function passkeyApproval(input, kind) {
	try {
		const mod = loadKitApprove();
		if (!mod || typeof mod.ownerApproval !== 'function') return null;
		const got = mod.ownerApproval(input, kind);
		if (!got || typeof got.challenge !== 'string' || !got.challenge || typeof got.approvedAt !== 'number' || !Number.isFinite(got.approvedAt)) return null;
		return { challenge: got.challenge, approvedAt: got.approvedAt };
	} catch { return null; }
}

function passkeyApproved(input, kind) {
	try {
		const mod = loadKitApprove();
		return Boolean(mod && typeof mod.ownerApproved === 'function' && mod.ownerApproved(input, kind) === true);
	} catch { return false; }
}

// Why no pop-up of this session can be read at all, or '' (New 2, build 12): a script run from the owner's terminal
// needs the session's id, and finds its transcript only from the repo that session works in.
function sessionGap({ sessionId = process.env.CLAUDE_CODE_SESSION_ID, repo = process.cwd() } = {}) {
	if (!sessionId) return 'CLAUDE_CODE_SESSION_ID is not set in this shell, so no session\'s pop-ups can be read: set it to the id of the session that asked';
	if (!/^[0-9a-f-]{36}$/i.test(String(sessionId))) return `CLAUDE_CODE_SESSION_ID (${String(sessionId).slice(0, 40)}) is not a session id`;
	const root = path.join(home(), 'projects');
	const key = (p) => path.resolve(p).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
	let real = repo;
	try { real = fs.realpathSync.native(repo); } catch { /* as given */ }
	const keys = above(real).map(key);
	let dirs = [];
	try { dirs = fs.readdirSync(root).filter((d) => keys.includes(d.toLowerCase())); } catch { /* none */ }
	if (dirs.some((d) => fs.existsSync(path.join(root, d, `${sessionId}.jsonl`)))) return '';
	return `no transcript of session ${sessionId} is kept for this repository or a folder above it: run this from the repository that session works in`;
}

// The owner's latest Yes after a time to a question that names the act without backticks around it, so it counts for
// nothing: { at } or null. A refusal names it, so the lead asks again with the act quoted (K91: build 11's resume was
// refused twice on such a Yes, and the refusal read as if the owner had not answered).
function unquotedYes(act, { since = 0, sessionId = process.env.CLAUDE_CODE_SESSION_ID, repo = process.cwd() } = {}) {
	let best = null;
	for (const y of sessionYeses(sessionId, repo)) if (y.at > since && !y.acts.includes(squash(act)) && String(y.text || '').includes(squash(act)) && (!best || y.at >= best.at)) best = { at: y.at };
	return best;
}

// The build 23a sweep (K224): a refused push names the canary when a Yes to it is there but its record changed shape.
function pushCanary(ref, sessionId, repo = process.cwd()) {
	if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return '';
	const root = path.join(home(), 'projects');
	const key = (p) => path.resolve(p).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
	let real = repo;
	try { real = fs.realpathSync.native(repo); } catch { /* as given */ }
	let dirs = [];
	try { dirs = fs.readdirSync(root).filter((d) => d.toLowerCase() === key(real)); } catch { return ''; }
	for (const d of dirs) {
		const file = path.join(root, d, `${sessionId}.jsonl`);
		let lines;
		try { lines = tailLines(file); } catch { continue; }
		// Every act a pop-up quoted, whatever its record: yeses() skips a record that fails the shape test.
		const acts = lines.flatMap((l) => { try { const e = JSON.parse(l); return (e.message && Array.isArray(e.message.content) ? e.message.content : []).filter((b) => b && b.type === 'tool_use' && b.name === 'AskUserQuestion' && b.input && Array.isArray(b.input.questions)).flatMap((b) => b.input.questions.flatMap((q) => spans(q && q.question))); } catch { return []; } }).filter((x) => grantsRef(x, ref));
		const text = acts.length ? yesCanary({ transcript_path: file, session_id: sessionId, cwd: real }, acts) : '';
		if (text) return text;
	}
	return '';
}
// K367 (U26): the owner's yes record. The owner types a name in their own terminal and the writer leaves a JSON record
// {act, target, head, at} under <home>/kit-yes-spent/records/<id>.json. The guard lets one act through for it, once,
// while it is fresh, and only for the target and head it names. Honest limit: this stops slips and written-out
// writes, not a forger with the same user's file access, the same limit as the pop-up yes above.
// CLI: node owner-yes.cjs --record <merge|squash|release> <owner/repo>[#N|@tag] <head sha>
// Only the acts guard-outward honours take a record. A tag, a delete or a force push keeps the pre-push hook's typed-name
// path, so the writer refuses those before it reads the terminal.
const crypto = require('crypto');
const ACTS = ['merge', 'squash', 'release'];
const FULL_SHA = /^[0-9a-f]{40}$/;
const recordsDir = () => path.join(home(), 'kit-yes-spent', 'records');
function recordOf(act, target, head, at) {
	const record = { act, target, head, at };
	const id = crypto.createHash('sha256').update(`${act}|${target}|${head}|${at}`).digest('hex').slice(0, 16);
	return { id, record };
}

// git by its full path, found on an absolute PATH folder: never a bare name, which a project folder could shadow.
function gitBin() {
	const exe = process.platform === 'win32' ? 'git.exe' : 'git';
	for (const d of String(process.env.PATH || '').split(path.delimiter)) {
		if (!d || !path.isAbsolute(d)) continue;
		const f = path.join(d, exe);
		try { if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
	}
	return '';
}
function gitOut(cwd, args) {
	const bin = gitBin();
	if (!bin) return '';
	const r = require('child_process').spawnSync(bin, ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', timeout: 3000, cwd: path.dirname(process.execPath), windowsHide: true });
	return r.status === 0 ? String(r.stdout).trim() : '';
}

// One row {at, hook, cause} in <git common dir>/kit-guard-open.log; a log that cannot be written never lifts a refusal.
function logOpen(cwd, hook, cause) {
	try {
		const common = gitOut(cwd || process.cwd(), ['rev-parse', '--path-format=absolute', '--git-common-dir']);
		if (common) fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook, cause: String(cause).slice(0, 200) })}\n`);
	} catch { /* the refusal stands without the row */ }
}

// The act a plain gh merge or release command is, for a record or a pop-up yes to bind: { kind, act, target, head,
// admin }, or null when the command is anything but one simple gh command read whole. The text is a strict ASCII
// allowlist split on ASCII space only (no quotes, shell signs, @, globs, ~, %, other spaces), an option never takes a
// value that starts with -, and an option given twice or by two aliases is no act. The target names only an explicit -R
// (no origin fallback). A release takes no notes, title or other free text.
const ALIAS = { '--repo': '-R', '--squash': '-s', '--merge': '-m', '--rebase': '-r', '--delete-branch': '-d', '--body': '-b', '--subject': '-t', '--body-file': '-F', '--author-email': '-A', '--draft': '-d', '--prerelease': '-p' };
function parseAct(command) {
	const text = String(command ?? '');
	if (!/^[A-Za-z0-9 ._\/:=#-]+$/.test(text.trim())) return null;
	const w = text.trim().split(' ').filter(Boolean);
	const merge = w[0] === 'gh' && w[1] === 'pr' && w[2] === 'merge';
	const rel = w[0] === 'gh' && w[1] === 'release' && w[2] === 'create';
	if (!merge && !rel) return null;
	const valued = merge ? new Set(['-R', '--match-head-commit']) : new Set(['-R', '--target']);
	const bools = merge ? new Set(['-s', '-m', '-r', '--admin'])
		: new Set(['-d', '-p', '--latest', '--generate-notes', '--verify-tag']);
	const opt = {};
	const pos = [];
	let admin = false;
	for (let i = 3; i < w.length; i++) {
		const eq = w[i].startsWith('--') ? w[i].indexOf('=') : -1;
		const raw = eq > 0 ? w[i].slice(0, eq) : w[i];
		if (!raw.startsWith('-')) { pos.push(raw); continue; }
		const name = ALIAS[raw] || raw;
		if (name === '--admin') { admin = true; continue; }
		if (Object.prototype.hasOwnProperty.call(opt, name)) return null;
		if (valued.has(name)) {
			const v = eq > 0 ? w[i].slice(eq + 1) : w[++i];
			if (!v || v.startsWith('-')) return null;
			opt[name] = v;
		} else if (bools.has(name) && eq < 0) opt[name] = true;
		else return null;
	}
	const repo = opt['-R'] || '';
	if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
	if (pos.length !== 1) return null;
	if (merge) {
		if (!/^\d+$/.test(pos[0])) return null;
		const kinds = ['-s', '-m', '-r'].filter((k) => opt[k]);
		if (kinds.length > 1) return null;
		const head = String(opt['--match-head-commit'] || '').toLowerCase();
		return { kind: 'merge', act: opt['-s'] ? 'squash' : opt['-r'] ? 'rebase' : 'merge', target: repo ? repo + '#' + pos[0] : '', head, admin };
	}
	return { kind: 'release', act: 'release', target: repo ? repo + '@' + pos[0] : '', head: String(opt['--target'] || '').toLowerCase(), admin };
}

// A release also needs its tag absent from origin or already on the recorded head, looked up in the call's repo with
// git by its full path. A lookup that fails is no answer, so the release is held.
function tagFree(tag, head, cwd, repo = '') {
	const bin = gitBin();
	if (!bin || !cwd) return false;
	// The record counts only for the repo origin's raw configured url (before any rewrite) names: github.com over https
	// or ssh, its path exactly the -R owner/repo. A local path, a file url, another host or an unreadable url holds, and so
	// does an origin with more than one raw url. A url rewrite in the repo's own config that redirects this lookup is a
	// written-out change to that config, inside the F10 honest limit: this stops slips, not a forger with the same file access.
	const urls = gitOut(cwd, ['config', '--get-all', 'remote.origin.url']).split('\n').filter(Boolean);
	const m = urls.length === 1 ? /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(urls[0]) : null;
	if (!m || `${m[1]}/${m[2]}`.toLowerCase() !== String(repo).toLowerCase()) return false;
	const r = require('child_process').spawnSync(bin, ['-C', cwd, '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', 'ls-remote', '--tags', 'origin', tag], { encoding: 'utf8', timeout: 20000, cwd: path.dirname(process.execPath), windowsHide: true });
	if (r.error || r.status !== 0) return false;
	const refs = {};
	for (const l of String(r.stdout).split('\n').filter(Boolean)) { const [sha, ref] = l.split('\t'); refs[ref] = String(sha).toLowerCase(); }
	const on = refs['refs/tags/' + tag + '^{}'] || refs['refs/tags/' + tag];
	return !on || on === head;
}

// Whether a fresh, unspent record names this act (parseAct's answer) exactly: { id, at } and the record is spent by a
// wx create, or null. A record file that cannot be read, or a records folder that cannot be listed, throws: the act is
// refused and logged by the caller, a good record beside the bad one or not.
function recordYes(p, call, now = Date.now(), cwd = '') {
	if (!p || !p.act || !p.target || !FULL_SHA.test(p.head) || p.admin || !call) return null;
	const dir = recordsDir();
	let names;
	try { names = fs.readdirSync(dir); } catch (e) { if (e && e.code === 'ENOENT') return null; throw e; }
	const fit = [];
	for (const name of names.filter((n) => n.endsWith('.json'))) {
		let r;
		try { r = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (e) { throw new Error(`a yes record cannot be read: ${name}`); }
		const ok = r && typeof r === 'object' && typeof r.act === 'string' && typeof r.target === 'string' && typeof r.head === 'string' && Number.isFinite(r.at) && recordOf(r.act, r.target, r.head, r.at).id + '.json' === name;
		if (!ok) throw new Error(`a yes record is not one the writer made: ${name}`);
		if (r.act === p.act && r.target.toLowerCase() === p.target.toLowerCase() && r.head.toLowerCase() === p.head && now - r.at >= 0 && now - r.at <= FRESH_MS) fit.push({ id: name.slice(0, -5), at: r.at });
	}
	if (fit.length && p.kind === 'release' && !tagFree(p.target.split('@').pop(), p.head, cwd, p.target.split('@')[0])) return null;
	for (const f of fit.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1))) if (spend(f.id, call)) return f;
	return null;
}

// K176: a worker's grant (owner-grant.cjs, which the lead writes after the owner's tap). The launcher spends it for the
// tool call; the push that call runs is checked again by the pre-push hook, which reads it first and spends it last.
const GRANT_FILE = /^(?:[0-9a-f]{32}|[0-9a-f]{64})\.json$/;
// A provider's conversation id starts with a letter or digit (never read as an option) and holds no colon (a Windows
// file stream).
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
// How far ahead of this clock a grant may be dated: the writer's clock and the reader's are not always one.
const SKEW_MS = 30 * 1000;

// macOS keeps /var, /tmp and /etc as the system's own links into /private.
const systemLink = (p) => process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(p) && fs.realpathSync.native(p) === `/private${p}`;

/**
 * Whether any folder on the way to a path is a link or a junction. A missing folder throws.
 *
 * Args:
 *     target: the folder to walk to, from the root
 *
 * Returns:
 *     true when a part of the path leads elsewhere
 */
function throughLink(target) {
	const full = path.resolve(target);
	let at = path.parse(full).root;
	for (const part of full.slice(at.length).split(path.sep).filter(Boolean)) {
		const up = at;
		at = path.join(at, part);
		if (fs.lstatSync(at).isSymbolicLink()) {
			if (systemLink(at)) continue;
			return true;
		}
		// A reparse point that lstat does not name still resolves elsewhere. An 8.3 short name (RUNNER~1) resolves to
		// its long name in the same parent folder.
		const realAt = fs.realpathSync.native(at);
		const realUp = fs.realpathSync.native(up);
		if (path.dirname(realAt).toLowerCase() !== realUp.toLowerCase() || realAt.toLowerCase() === realUp.toLowerCase()) return true;
		if (!/^[^~]{1,6}~\d+(?:\.[^~]{1,3})?$/.test(part) && path.basename(realAt).toLowerCase() !== part.toLowerCase()) return true;
	}
	return false;
}

// The grant's content hash, as owner-grant.cjs writes it (the project's copy of this file ships without that one).
// A bound grant (kit-grant/3) signs its branch, base commit and gate hunk too; the push check keeps its one-hour window for it.
const SESSION_GRANT_TTL_MS = 4 * 60 * 60 * 1000;
const SHA40_RE_232 = /^[0-9a-f]{40}$/i;
const SHA64_RE_232 = /^[0-9a-f]{64}$/i;
const BRANCH_REF_232 = /^(?!-)[A-Za-z0-9._/@+-]{1,160}$/;
const HEX_KEY_232 = /^[0-9a-f]{32,64}$/i;
const CARD_KEY_232 = /^[A-Za-z0-9_.:-]{1,200}$/;

function isCanonicalRepoRelPath(p) {
	if (typeof p !== 'string' || p.length === 0 || p.length > 512) return false;
	if (p !== p.trim() || p.startsWith('/') || p.endsWith('/') || p.includes('\\') || p.includes('//')) return false;
	if (/^[A-Za-z]:/.test(p) || /[\x00-\x1f\x7f]/.test(p)) return false;
	const parts = p.split('/');
	if (!parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')) return false;
	return path.posix.normalize(p) === p;
}

function parseCifixGateActFile(act) {
	const sq = squash(act || '');
	const m = /^ci-fix\s+gate-yes\s+([^:\s]+):([\s\S]+)$/.exec(sq);
	if (!m || !m[2].trim()) return '';
	return isCanonicalRepoRelPath(m[1]) ? m[1] : '';
}

const isBoundCifixAct = (act) => Boolean(parseCifixGateActFile(act));
const isBoundGrant = (g) => Boolean(g && (g.schema === 'kit-grant/3' || g.branch !== undefined || g.baseSha !== undefined || g.headSha !== undefined || g.hunkSha !== undefined || g.bindFile !== undefined));
const cardTombstoneName = (cardId) => `card-${crypto.createHash('sha256').update(String(cardId), 'utf8').digest('hex')}.revoked`;

function runGitRead232(bin, root, args) {
	return require('child_process').spawnSync(bin, ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
		encoding: 'utf8',
		timeout: 15000,
		cwd: path.dirname(process.execPath),
		windowsHide: true,
		maxBuffer: 16 * 1024 * 1024,
	});
}

function liveCifixBindCtx(root, base, relFile = '') {
	const bin = gitBin();
	if (!bin || typeof root !== 'string' || !root.trim() || typeof base !== 'string' || !base.trim()) return null;
	if (!isCanonicalRepoRelPath(relFile)) return null;
	const brRes = runGitRead232(bin, root, ['symbolic-ref', '--short', 'HEAD']);
	const branch = brRes.status === 0 ? String(brRes.stdout || '').trim() : '';
	if (!branch || branch === 'HEAD' || SHA40_RE_232.test(branch) || !BRANCH_REF_232.test(branch)) return null;
	const baseRes = runGitRead232(bin, root, ['rev-parse', '--verify', `${base}^{commit}`]);
	const baseSha = baseRes.status === 0 ? String(baseRes.stdout || '').trim().toLowerCase() : '';
	if (!SHA40_RE_232.test(baseSha)) return null;
	const headRes = runGitRead232(bin, root, ['rev-parse', '--verify', 'HEAD^{commit}']);
	const headSha = headRes.status === 0 ? String(headRes.stdout || '').trim().toLowerCase() : '';
	const tipRes = runGitRead232(bin, root, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
	const tipSha = tipRes.status === 0 ? String(tipRes.stdout || '').trim().toLowerCase() : '';
	if (!SHA40_RE_232.test(headSha) || headSha !== tipSha) return null;
	if (runGitRead232(bin, root, ['merge-base', '--is-ancestor', baseSha, headSha]).status !== 0) return null;
	const hasBaseBlob = runGitRead232(bin, root, ['cat-file', '-e', `${baseSha}:${relFile}`]).status === 0;
	const hasEndBlob = runGitRead232(bin, root, ['cat-file', '-e', `${headSha}:${relFile}`]).status === 0;
	if (!hasBaseBlob || !hasEndBlob) return null;
	const diffRes = runGitRead232(bin, root, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', baseSha, headSha, '--', relFile]);
	if (diffRes.status !== 0) return null;
	const hunkSha = crypto.createHash('sha256').update(String(diffRes.stdout || ''), 'utf8').digest('hex');
	return { kind: 'cifix', branch, baseSha, headSha, hunkSha, bindFile: relFile };
}

function isGrantRevoked(dir, g) {
	if (!dir || !g) return true;
	if (typeof g.hash === 'string' && HEX_KEY_232.test(g.hash) && fs.existsSync(path.join(dir, `${g.hash.toLowerCase()}.revoked`))) return true;
	if (typeof g.id === 'string' && HEX_KEY_232.test(g.id) && fs.existsSync(path.join(dir, `${g.id.toLowerCase()}.revoked`))) return true;
	if (typeof g.card === 'string' && CARD_KEY_232.test(g.card) && fs.existsSync(path.join(dir, cardTombstoneName(g.card)))) return true;
	return false;
}

function revokeGrant(claudeHome, target, meta = {}) {
	const key = String(target || '').trim();
	const isHex = HEX_KEY_232.test(key);
	const isCard = CARD_KEY_232.test(key);
	if (!key || (!isHex && !isCard)) throw new Error('invalid grant id, hash, or card id');
	const dir = path.join(claudeHome, 'kit-grants');
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (throughLink(dir)) throw new Error(`${dir} is reached through a link`);
	const payload = JSON.stringify({ target: key, revokedAt: new Date(meta.at || Date.now()).toISOString(), reason: String(meta.reason || 'owner-revoked') });
	const tombstones = new Set();
	const writeTomb = (name) => {
		fs.writeFileSync(path.join(dir, name), payload, { mode: 0o600 });
		tombstones.add(name);
	};
	if (isHex) writeTomb(`${key.toLowerCase()}.revoked`);
	if (isCard) writeTomb(cardTombstoneName(key));
	let matchedCount = 0;
	for (const fname of fs.readdirSync(dir).filter((n) => GRANT_FILE.test(n)).sort()) {
		try {
			const fp = path.join(dir, fname);
			const st = fs.lstatSync(fp);
			if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) continue;
			const g = JSON.parse(fs.readFileSync(fp, 'utf8'));
			if (!g || typeof g !== 'object') continue;
			const idHit = typeof g.id === 'string' && g.id.toLowerCase() === key.toLowerCase();
			const hashHit = typeof g.hash === 'string' && g.hash.toLowerCase() === key.toLowerCase();
			const cardHit = typeof g.card === 'string' && g.card === key;
			if (!idHit && !hashHit && !cardHit) continue;
			matchedCount++;
			if (typeof g.hash === 'string' && HEX_KEY_232.test(g.hash)) writeTomb(`${g.hash.toLowerCase()}.revoked`);
			if (typeof g.id === 'string' && HEX_KEY_232.test(g.id)) writeTomb(`${g.id.toLowerCase()}.revoked`);
			if (typeof g.card === 'string' && CARD_KEY_232.test(g.card)) writeTomb(cardTombstoneName(g.card));
		} catch { /* skip unreadable grant file */ }
	}
	return { ok: true, target: key, matchedCount, tombstones: [...tombstones].sort() };
}

const grantHash = (g) => {
	const base = [g.id, g.session, g.provider || '', g.conversationId || '', g.tool, g.act, g.card, g.at];
	if (isBoundGrant(g)) {
		return crypto.createHash('sha256').update(JSON.stringify(['kit-grant/3', ...base, String(g.branch || ''), String(g.baseSha || ''), String(g.hunkSha || ''), String(g.bindFile || '')])).digest('hex');
	}
	return crypto.createHash('sha256').update(JSON.stringify(['kit-grant/2', ...base])).digest('hex');
};
// The pre-push hook reads grants from the account's own Claude folder: no variable the pushing shell sets moves it.
const pushHome = () => (INSTALLED_HOME.startsWith('{' + '{') ? path.join(os.userInfo().homedir, '.claude') : INSTALLED_HOME);

// Every grant a push by this session may still use: whole, unedited, this session's, a shell act, fresh, and spent by
// no push. A tool call's own spend does not count here, since that call is the one pushing.
function pushable(claude, sessionId, now, provider = '') {
	if (!CONVERSATION_ID.test(String(sessionId || ''))) return [];
	const dir = path.join(claude, 'kit-grants');
	const out = [];
	try {
		if (throughLink(dir)) return [];
		for (const name of fs.readdirSync(dir).filter((n) => GRANT_FILE.test(n)).sort()) {
			try {
				const st = fs.lstatSync(path.join(dir, name));
				if (!st.isFile() || st.size > 64 * 1024) continue;
				const g = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
				if (!g || g.id !== name.slice(0, -5) || g.hash !== grantHash(g) || typeof g.act !== 'string') continue;
				if ((g.session !== sessionId && g.conversationId !== sessionId) || (provider && g.provider && g.provider !== String(provider).toLowerCase()) || !['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal'].includes(g.tool)) continue;
				if (isBoundGrant(g) || isGrantRevoked(dir, g) || fs.existsSync(path.join(dir, `${g.hash}.push-spent`))) continue;
				const at = Date.parse(g.at);
				if (!Number.isFinite(at) || now < at - SKEW_MS || now - at > FRESH_MS) continue;
				out.push(g);
			} catch { /* one unreadable file is no grant */ }
		}
	} catch { return []; }
	return out;
}

/**
 * The grants that cover a push, read and left unspent.
 *
 * Args:
 *     home: the Claude folder that holds kit-grants/
 *     refs: each pushed ref, a full name, or { ref, kind } with kind '', 'force' or 'delete'
 *     now: the clock (tests)
 *     sessionId: the pushing session's or conversation's id
 *     remote: the remote pushed to, which the act must name when given
 *
 * Returns:
 *     { ok, ids }: ok only when every ref is covered; ids are those grants' ids, sorted
 */
function pushCheck({ home: claude = pushHome(), refs, now = Date.now(), sessionId, provider = '', remote = '' } = {}) {
	const none = { ok: false, ids: [] };
	const want = (Array.isArray(refs) ? refs : []).map((r) => (typeof r === 'string' ? { ref: r, kind: '' } : r));
	if (!want.length || !want.every((r) => r && typeof r.ref === 'string' && r.ref)) return none;
	const live = pushable(claude, sessionId, now, provider);
	const ids = new Set();
	for (const { ref, kind = '' } of want) {
		const g = live.find((x) => grantsRef(x.act, ref, kind, remote));
		if (!g) return none;
		ids.add(g.id);
	}
	return { ok: true, ids: [...ids].sort() };
}

/**
 * Spends the grants a push used, so no second push runs on them.
 *
 * Args:
 *     home: the Claude folder that holds kit-grants/
 *     ids: the ids pushCheck gave
 *     now: the clock (tests)
 *     sessionId: the pushing session's or conversation's id
 *
 * Returns:
 *     { ok }: false when any id is no live grant of this session, or another push spent it first
 */
function pushSpend({ home: claude = pushHome(), ids, now = Date.now(), sessionId, provider = '' } = {}) {
	const live = pushable(claude, sessionId, now, provider);
	// Every id is checked before any is spent.
	const found = [...new Set(Array.isArray(ids) ? ids : [])].map((id) => live.find((g) => g.id === id));
	if (!found.length || !found.every(Boolean)) return { ok: false };
	const dir = path.join(claude, 'kit-grants');
	for (const g of found) {
		try {
			if (throughLink(dir)) return { ok: false };
			fs.writeFileSync(path.join(dir, `${g.hash}.push-spent`), String(sessionId), { flag: 'wx' });
		} catch { return { ok: false }; }
	}
	return { ok: true };
}

// Each id the tool shell names itself by: the grant is bound to one of them.
const shellSessions = () => [['CLAUDE_CODE_SESSION_ID', 'claude'], ['ANTIGRAVITY_CONVERSATION_ID', 'antigravity'], ['GROK_SESSION_ID', 'grok']].map(([k, provider]) => (process.env[k] ? { sessionId: process.env[k], provider } : null)).filter(Boolean);

// The typed name, read from the terminal device and never from stdin: an agent's shell has piped stdin and no terminal.
function typedAtTerminal(prompt) {
	if (!require('tty').isatty(0)) throw new Error('no terminal: the owner types the name at their own terminal, and stdin here is not one');
	let fd;
	try { fd = fs.openSync(process.platform === 'win32' ? 'CONIN$' : '/dev/tty', 'r'); } catch { throw new Error('no terminal (tty) to read a typed name from'); }
	process.stderr.write(prompt);
	const one = Buffer.alloc(1);
	let s = '';
	try { while (s.length < 300 && fs.readSync(fd, one, 0, 1, null) === 1 && one[0] !== 10) s += String.fromCharCode(one[0]); } finally { fs.closeSync(fd); }
	return s.replace(/\r$/, '');
}
// #214 U4: the AI shell markers a yes record refuses. These two are the core floor, and they stay: agent-markers.json (its
// toolMarkers class ONLY, never sessionMarkers or ciMarkers) can only add to them, so a rewritten registry can never drop one. A
// registry that is a link, not a plain file, unreadable or not valid JSON of the right shape fails closed (the writer throws and
// writes nothing); an absent one (this file copied alone) leaves the floor and nothing else: never open, never an owner terminal.
const TOOL_MARKERS_FLOOR = ['CLAUDECODE', 'AI_AGENT'];
const MARKERS_FILE = 'agent-markers.json';
const MARKERS_MAX_BYTES = 4096;
const MARKER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MARKER_CLASSES = ['toolMarkers', 'sessionMarkers', 'ciMarkers'];
const markerFault = (file, why) => new Error(`${MARKERS_FILE} cannot be trusted (${why}): ${file}`);
// The file beside this one first; the kit source repo's copy only when this file sits in that repo itself (its scripts/kit.mjs is
// there), so an installed <project>/.claude/owner-yes.cjs never reads outside its own project.
function markerCandidates() {
	const near = path.join(__dirname, MARKERS_FILE);
	const repoRoot = path.resolve(__dirname, '..', '..');
	if (!fs.existsSync(path.join(repoRoot, 'scripts', 'kit.mjs'))) return [near];
	return [near, path.join(repoRoot, 'user', 'kit-tools', MARKERS_FILE)];
}
function loadAgentMarkers() {
	for (const file of markerCandidates()) {
		let st;
		try {
			st = fs.lstatSync(file);
		} catch (e) {
			if (e && e.code === 'ENOENT') continue;
			throw markerFault(file, `stat ${e && e.code}`);
		}
		if (st.isSymbolicLink() || !st.isFile()) throw markerFault(file, 'not a plain file');
		if (st.size > MARKERS_MAX_BYTES) throw markerFault(file, 'too large');
		let parsed;
		let fd = null;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw markerFault(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw markerFault(file, 'not an object');
		for (const k of MARKER_CLASSES) {
			const list = parsed[k];
			if (!Array.isArray(list) || list.length > 64 || !list.every((n) => typeof n === 'string' && MARKER_NAME.test(n))) throw markerFault(file, `bad ${k}`);
		}
		return parsed;
	}
	return null;
}
// The floor plus the registry's toolMarkers. Throws when the registry cannot be trusted.
function toolMarkers() {
	const reg = loadAgentMarkers();
	return reg ? [...new Set([...TOOL_MARKERS_FLOOR, ...reg.toolMarkers])] : TOOL_MARKERS_FLOOR;
}
function assertOwnerShell(what) {
	for (const m of toolMarkers()) if (process.env[m]) throw new Error('the AI shell marker ' + m + ' is set here: this is an agent shell, and ' + what + ' is written only from the owner own terminal');
}

// #192 C5: the owner's proof for one memory tombstone scope. The project copy ships without contracts.mjs, so the red-run key is
// read here by the same rules (<claude home>/kit-guard/<record>/red-run.key, 32 bytes, a plain single-link file, no link on the
// way). The proof is HMAC-SHA256 over ['kit-owner-proof/1', act, scope, at, nonce, recordId] with an ASCII recordId, and
// memory-tombstone.mjs verifies the same bytes. No owner-grant is involved.
const PROOF_ACT = 'tombstone';
const recordNameOf = (dir) => {
	const full = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${crypto.createHash('sha256').update(full).digest('hex').slice(0, 10)}`;
};
function linkOnTheWay(target) {
	let cur = path.resolve(target);
	for (;;) {
		try {
			if (fs.lstatSync(cur).isSymbolicLink()) return true;
			fs.readlinkSync(cur);
			return true;
		} catch { /* not a link here */ }
		const up = path.dirname(cur);
		if (up === cur) return false;
		cur = up;
	}
}
function readRedRunKey(dirs, opts = {}) {
	const claude = opts.claudeHome || (INSTALLED_HOME.startsWith('{' + '{') ? process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') : INSTALLED_HOME);
	if (!path.isAbsolute(claude) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(claude)) return null;
	const guard = path.join(path.resolve(claude), 'kit-guard');
	if (linkOnTheWay(guard)) return null;
	const names = new Set();
	for (const d of [].concat(dirs)) {
		if (typeof d !== 'string' || d === '') continue;
		names.add(recordNameOf(d));
		try { names.add(recordNameOf(fs.realpathSync.native(d))); } catch { /* a gone folder names no record */ }
	}
	for (const name of names) {
		const file = path.join(guard, name, 'red-run.key');
		try {
			if (linkOnTheWay(path.join(guard, name)) || linkOnTheWay(file)) return null;
			const st = fs.lstatSync(file, { throwIfNoEntry: false });
			if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue;
			const buf = fs.readFileSync(file);
			if (buf.length === 32) return buf;
		} catch { /* an unreadable key is no key */ }
	}
	return null;
}
/**
 * The owner's signed proof for one tombstone scope.
 *
 * Args:
 *     scope: the 64-hex scope hash memory-tombstone.mjs --dry-run prints
 *     opts: { dirs, key, now, claudeHome } (key defaults to readRedRunKey(dirs))
 *
 * Returns:
 *     { p, act, scope, at, nonce, recordId, alg, hmac }; throws when the key cannot be read
 */
function ownerProof(scope, { dirs = [process.cwd()], key, now = Date.now(), claudeHome } = {}) {
	if (!/^[0-9a-f]{64}$/.test(String(scope))) throw new Error('the scope is a 64-hex scope hash');
	const k = key || readRedRunKey(dirs, claudeHome ? { claudeHome } : {});
	if (!k) throw new Error('the red-run key cannot be read, so no proof is signed');
	const at = new Date(now).toISOString();
	const nonce = crypto.randomBytes(16).toString('hex');
	const recordId = crypto.createHash('sha256').update(`${PROOF_ACT}|${scope}|${at}|${nonce}`).digest('hex').slice(0, 16);
	const hmac = crypto.createHmac('sha256', k).update(JSON.stringify(['kit-owner-proof/1', PROOF_ACT, scope, at, nonce, recordId]), 'utf8').digest('hex');
	return { p: 'owner-proof', act: PROOF_ACT, scope, at, nonce, recordId, alg: 'hmac-sha256', hmac };
}
function ownerProofCli(args) {
	assertOwnerShell('an owner proof');
	const [act, scope] = args;
	if (act !== PROOF_ACT || !/^[0-9a-f]{64}$/.test(String(scope))) throw new Error(`usage: owner-yes.cjs --owner-proof ${PROOF_ACT} <64-hex scope hash>`);
	const want = `${PROOF_ACT} ${scope.slice(0, 16)}`;
	if (typedAtTerminal(`Owner proof: type "${want}" to say yes to retiring that memory scope once: `) !== want) throw new Error('the name typed was not ' + want);
	const top = gitOut(process.cwd(), ['rev-parse', '--show-toplevel']);
	process.stdout.write(`${JSON.stringify(ownerProof(scope, { dirs: top ? [process.cwd(), top] : [process.cwd()] }))}\n`);
}
function recordCli(args) {
	assertOwnerShell('a yes record');
	const [act, target, head0] = args;
	const head = String(head0 || '').toLowerCase();
	if (['tag', 'delete', 'force'].includes(act)) throw new Error(`${act} is not a record act: a ${act} push keeps the pre-push hook's typed-name path (the hook asks for the ref's name); the writer takes ${ACTS.join(', ')} only`);
	const shape = act === 'release' ? /^[\w.-]+\/[\w.-]+@\S+$/ : /^[\w.-]+\/[\w.-]+#\d+$/;
	if (!ACTS.includes(act) || !shape.test(String(target)) || !FULL_SHA.test(head)) throw new Error(`usage: owner-yes.cjs --record <${ACTS.join('|')}> <owner/repo>[#N|@tag] <full head sha> (merge and squash name #N, release names @tag)`);
	const want = `${act} ${target}`;
	if (typedAtTerminal(`Yes record: type "${want}" (head ${head}) to say yes to it once: `) !== want) throw new Error('the name typed was not ' + want);
	const { id, record } = recordOf(act, target, head, Date.now());
	fs.mkdirSync(recordsDir(), { recursive: true });
	fs.writeFileSync(path.join(recordsDir(), `${id}.json`), JSON.stringify(record), { flag: 'wx' });
	process.stdout.write(`Yes recorded: ${id} (${want}, head ${head}, good for one hour, once)\n`);
}
if (require.main === module && process.argv[2] === '--record') {
	try { recordCli(process.argv.slice(3)); } catch (e) { process.stderr.write(`Not recorded: ${e.message}\n`); process.exitCode = 1; }
}
if (require.main === module && process.argv[2] === '--owner-proof') {
	try { ownerProofCli(process.argv.slice(3)); } catch (e) { process.stderr.write(`No proof: ${e.message}\n`); process.exitCode = 1; }
}
if (require.main === module && process.argv[2] === '--push') {
	const [ref, kind, common, remote, age] = process.argv.slice(3);
	const ok = pushGrant(ref, process.env.CLAUDE_CODE_SESSION_ID, kind || '', common || '', process.cwd(), Date.now(), remote || '', Number(age) || FRESH_MS / 60000);
	if (!ok) { const c = pushCanary(ref, process.env.CLAUDE_CODE_SESSION_ID); if (c) process.stderr.write(c + '\n'); }
	process.exitCode = ok ? 0 : 1;
}
if (require.main === module && process.argv[2] === '--push-check') {
	let remote = '';
	const refs = [];
	for (const a of process.argv.slice(3)) {
		if (a.startsWith('--remote=')) { remote = a.slice('--remote='.length); continue; }
		const m = /^(force|delete):(.*)$/.exec(a);
		refs.push(m ? { ref: m[2], kind: m[1] } : { ref: a, kind: '' });
	}
	const found = shellSessions().map(({ sessionId, provider }) => pushCheck({ refs, sessionId, provider, remote })).find((r) => r.ok);
	if (found) process.stdout.write(`${found.ids.join('\n')}\n`);
	process.exitCode = found ? 0 : 1;
}
if (require.main === module && process.argv[2] === '--push-spend') {
	const ids = process.argv.slice(3);
	process.exitCode = shellSessions().some(({ sessionId, provider }) => pushSpend({ ids, sessionId, provider }).ok) ? 0 : 1;
}

module.exports = { YES_RECORD, yesCanary, home, ownerYes, actText, howToAsk, askText, yesText, neverText, heldText, pushGrant, grantsRef, sessionYeses, sessionYes, passkeyApproval, passkeyApproved, sessionAnswers, sessionLatest, sessionCut, unquotedYes, sessionGap, tailLines, FRESH_MS, recordOf, parseAct, recordYes, logOpen, OUTWARD_TOOLS, MCP_PREFIX, GRANT_FILE, CONVERSATION_ID, SKEW_MS, throughLink, pushable, pushAct, pushCheck, pushSpend, SESSION_GRANT_TTL_MS, isCanonicalRepoRelPath, parseCifixGateActFile, isBoundCifixAct, isBoundGrant, liveCifixBindCtx, revokeGrant, isGrantRevoked, cardTombstoneName, toolMarkers, loadAgentMarkers, TOOL_MARKERS_FLOOR, readRedRunKey, ownerProof, recordCli };
