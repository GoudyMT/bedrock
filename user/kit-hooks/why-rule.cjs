// The why rule (rule:test-value; K368, U21): what a test's why line must say, and how a test file splits into its tests.
// The edit fence and handoff-gate load this file from their own folder, and scripts/test-check.mjs imports it too, so the
// hooks and the CI check judge one rule. It requires only node's own modules, so it loads from an installed kit's hook folder.

// The top-level test( of a line, with its name as the first quoted string.
const NAMED = /\btest\((['"`])((?:\\.|(?!\1).)*)\1/;
// A loop at the margin that makes tests: a for, or a forEach over a literal array, a named array or Object.entries/keys/values.
const LOOP = /^(for\s*\(|\[[^\n]*\]\.forEach\(|[\w$.]+\.forEach\(|Object\.(entries|keys|values)\([^\n]*\)\.forEach\()/;

// A test's tags: the comment lines above it, never a line inside its body (the build 14 PR: a sample tag in a string
// was read as the test's own).
const headOf = (body) => {
	const lines = String(body).split('\n');
	const end = lines.findIndex((l) => !/^\s*\/\//.test(l));
	return lines.slice(0, end < 0 ? lines.length : end).join('\n');
};

// Test folders and test file names, the same reading for the edit fence and the hand-back gate.
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);
// A path as Windows opens it: each part loses an NTFS stream suffix and its trailing dots and spaces, so
// user/CLAUDE.md::$DATA and rules./a.md are read as the files they open. The drive root, "." and ".." are kept. It is
// applied on every system: elsewhere it can only hold more.
function openedName(p) {
	const text = String(p);
	const drive = /^(?:[\\/]{2}\?[\\/])?[A-Za-z]:/.exec(text);
	const root = drive ? drive[0] : '';
	return root + text.slice(root.length).split(/([\\/])/).map((part) => (part === '.' || part === '..' || part === '/' || part === '\\' ? part : part.replace(/:.*$/, '').replace(/[. ]+$/, ''))).join('');
}

// Lower-cased first: Windows ignores case, so TESTS/foo.TEST.mjs is a test file there and must be linted as one.
const isTestFile = (rel) => {
	const parts = String(rel || '').toLowerCase().split(/[\\/]/);
	return parts.slice(0, -1).some((d) => TEST_DIRS.has(d)) || /\.(test|spec)\./.test(parts[parts.length - 1]);
};

// The known rule id at most two letters away from a mistyped one, or '': the deny can then name the fix.
function nearestRule(id, known) {
	let best = '';
	let bestAt = 3;
	for (const rule of known) {
		if (Math.abs(rule.length - id.length) >= bestAt) continue;
		let prev = Array.from({ length: rule.length + 1 }, (_, i) => i);
		for (let i = 1; i <= id.length; i++) {
			const row = [i];
			for (let j = 1; j <= rule.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (id[i - 1] === rule[j - 1] ? 0 : 1));
			prev = row;
		}
		if (prev[rule.length] < bestAt) { best = rule; bestAt = prev[rule.length]; }
	}
	return best;
}

/**
 * A6: what is wrong with a test's why line, or null when it has one of the kit's shapes (rule:test-value; the owner,
 * 2026-11-17: "we have the standard, now we just need to enforce it").
 *
 * Args:
 *     body: the test's text with the comment lines above it
 *     known: the rule ids of the rule index, or null to leave a rule's existence to A2
 *
 * Returns:
 *     null, or the fault in words
 */
function whyFault(body, known = null) {
	const why = (/^\s*\/\/ why: (.*)$/m.exec(headOf(body)) || [])[1];
	if (why === undefined) return 'no why line: name the real use or failure it guards (// why: guards rule:<id>, or catches <the failure>)';
	if (/^guards\b/.test(why)) {
		const rules = [...why.matchAll(/\brule:([a-z0-9-]+)/g)].map((m) => m[1]);
		const unknown = known ? rules.filter((r) => !known.has(r)) : [];
		if (unknown.length) {
			const near = nearestRule(unknown[0], known);
			return `its why line names rule:${unknown.join(', rule:')}, which is not in the rule index${near ? `; did you mean rule:${near}?` : ''}`;
		}
		return rules.length || /\bthe owner/.test(why) ? null : 'its why line says guards but names no rule (rule:<id>) and not the owner';
	}
	if (/^catches\b/.test(why)) return why.trim().split(/\s+/).length >= 6 ? null : 'its why line is too short to name the failure it catches (6 words or more)';
	// U21: the exempt shapes A2 passes without a flip (rule:test-value) name their claim, pin or proof in six words or more.
	if (/^(doc claim|pin|guard proof):/.test(why)) return why.slice(why.indexOf(':') + 1).trim().split(/\s+/).length >= 6 ? null : 'its why line is too short to name the claim, pin or proof it makes (6 words or more after the colon)';
	return 'its why line starts with neither guards nor catches';
}

// Each line with its strings, comments and regex literals blanked to spaces (same length), so a test( inside a string
// or a comment is never read as a call. A template literal (its ${ } holes too, nested ones included) and a block comment
// may run over many lines; all inside an outer template is blanked but read through, so its quotes balance.
// prev (the last code character) and tail (the last code text) carry over line ends, so a / that starts a line after
// `total` divides. pStack marks each open paren that heads an if, while, for, with or catch: after its ) a / starts a
// regex, where after any other ) it divides. ++ and -- end a value, so a / after them divides.
function codeLines(lines) {
	const stack = []; // 'tpl' for a template's text; a number (brace depth) for a ${ } hole
	const pStack = [];
	let block = false;
	let prev = '';
	let tail = '';
	let cont = null; // the quote of a string that a backslash at the line's end carries onto the next line
	return lines.map((line) => {
		let out = '';
		let k = 0;
		const put = (s) => { out += stack.length ? ' '.repeat(s.length) : s; tail = (tail + s).slice(-48); };
		// Blanks the rest of a string up to its closing quote; a backslash as the last character continues it on the next line.
		const strRest = (q) => {
			while (k < line.length && line[k] !== q) {
				if (line[k] === '\\') {
					if (k + 1 === line.length) { cont = q; out += ' '; k++; return; }
					out += ' '; k++;
				}
				out += ' '; k++;
			}
			if (k < line.length) { put(q); k++; }
		};
		if (cont !== null) { const q = cont; cont = null; strRest(q); prev = q; }
		while (k < line.length) {
			const c = line[k];
			const d = line[k + 1];
			const top = stack[stack.length - 1];
			if (block) { if (c === '*' && d === '/') { block = false; out += '  '; k += 2; } else { out += ' '; k++; } continue; }
			if (top === 'tpl') {
				if (c === '\\') { out += '  '; k += 2; } else if (c === '`') { stack.pop(); put('`'); k++; prev = c; } else if (c === '$' && d === '{') { stack.push(0); out += '  '; k += 2; } else { out += ' '; k++; }
				continue;
			}
			if (c === '/' && d === '/') { out += ' '.repeat(line.length - k); break; }
			if (c === '/' && d === '*') { block = true; out += '  '; k += 2; continue; }
			if (c === '`') { put('`'); stack.push('tpl'); k++; continue; }
			if (c === '{' && typeof top === 'number') stack[stack.length - 1] = top + 1;
			if (c === '}' && typeof top === 'number') {
				if (top === 0) { stack.pop(); out += ' '; k++; continue; }
				stack[stack.length - 1] = top - 1;
			}
			if (c === '"' || c === "'") {
				put(c); k++;
				strRest(c);
				prev = c;
				continue;
			}
			if (c === '(') { pStack.push(/(?:^|[^\w$.])(?:if|while|for|for\s+await|with|catch)\s*$/.test(tail)); put(c); prev = c; k++; continue; }
			if (c === ')') { const cond = pStack.length ? pStack.pop() : false; put(c); prev = cond ? ';' : ')'; k++; continue; }
			if ((c === '+' && d === '+') || (c === '-' && d === '-')) { put(c + d); prev = ')'; k += 2; continue; }
			if (c === '/' && (prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || /\.\.\.\s*$/.test(tail) || /(?:^|[^\w$.])(?:return|typeof|case|in|delete|void|throw|await|yield|new|else|do)\s*$/.test(tail))) {
				let j = k + 1;
				let cls = false;
				while (j < line.length && (cls || line[j] !== '/')) { if (line[j] === '\\') j++; else if (line[j] === '[') cls = true; else if (line[j] === ']') cls = false; j++; }
				if (j < line.length) { put('/' + ' '.repeat(j - k - 1) + '/'); k = j + 1; prev = ')'; continue; }
			}
			put(c);
			if (!/\s/.test(c)) prev = c;
			k++;
		}
		tail = `${tail} `.slice(-48);
		return out.slice(0, line.length).padEnd(line.length, ' ');
	});
}

// The tests of a file's text, line by line: [{ i, name, loop }]. A test is a call of test( (or of a name bound to it, as
// const t = test) on any line, indented or not, outside a string or comment. Its name is its first string, or for a
// non-literal name the text of the first argument. A top-level loop that makes tests is one start at the loop's own
// line, named by its first test( inside, up to the next line at the margin that is not a closing bracket.
function testStarts(text) {
	const lines = String(text).split('\n');
	const code = codeLines(lines);
	const names = new Set(['test']);
	// The names node:test is bound to: a named import (test or it, renamed or not), a default import, or a destructure
	// of the module (import() or require(), renamed with test: t).
	const whole = String(text);
	const bind = (spec) => { for (const part of spec.split(',')) { const m = /^\s*(test|it)\s*(?:(?:as|:)\s*([\w$]+))?\s*$/.exec(part); if (m) names.add(m[2] || m[1]); } };
	for (const m of whole.matchAll(/\bimport\s+(?:([\w$]+)\s*(?:,\s*)?)?(?:\{([^}]*)\}\s*)?from\s*['"](?:node:)?test['"]/g)) { if (m[1]) names.add(m[1]); if (m[2]) bind(m[2]); }
	for (const m of whole.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:await\s+)?(?:import|require)\(\s*['"](?:node:)?test['"]\s*\)/g)) bind(m[1]);
	for (const l of code) {
		for (const m of l.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*test\s*(?:;|$)/g)) names.add(m[1]);
		for (const m of l.matchAll(/\btest\s+as\s+([\w$]+)/g)) names.add(m[1]);
	}
	const call = new RegExp(`(?<![\\w$.])(?<!function\\s+)(?:${[...names].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\(`);
	const nameAt = (i, from) => {
		const rest = lines[i].slice(from);
		const lit = /^[\w$]+\(\s*(['"`])((?:\\.|(?!\1).)*)\1/.exec(rest);
		if (lit) return lit[2].replace(/\\(.)/g, '$1');
		const arg = /^[\w$]+\(\s*([^,)]+?)\s*[,)]/.exec(rest);
		return arg ? arg[1] : '?';
	};
	const starts = [];
	for (let i = 0; i < lines.length; i++) {
		if (LOOP.test(code[i])) {
			let end = i + 1;
			while (end < lines.length && !/^[^\s}\])]/.test(code[end])) end++;
			let found = null;
			for (let j = i; j < end; j++) { const m = call.exec(code[j]); if (m) { found = nameAt(j, m.index); break; } }
			if (found !== null) { starts.push({ i, name: found, loop: true }); i = end - 1; continue; }
		}
		const m = call.exec(code[i]);
		if (m) starts.push({ i, name: nameAt(i, m.index), loop: false });
	}
	return starts;
}

function tests(text) {
	const lines = String(text).split('\n');
	const starts = testStarts(text).map((s) => [s.i, s.name, s.loop]);
	const comment = (l) => /^\s*\/\//.test(l);
	const out = new Map();
	out.loops = new Set(starts.filter((s) => s[2]).map((s) => s[1]));
	out.twice = new Set();
	starts.forEach(([i, name, loop], k) => {
		let head = i;
		while (head > 0 && comment(lines[head - 1])) head--;
		let end = k + 1 < starts.length ? starts[k + 1][0] : lines.length;
		// A plain test ends at its own closing line at the margin, so top-level code after it is not part of it (PR 51:
		// a test inserted after one read the old one as changed). A loop keeps the reach above.
		if (!loop) { const close = lines.slice(i + 1, end).findIndex((l) => /^\}\)/.test(l)); if (close >= 0) end = i + 1 + close + 1; }
		while (end - 1 > i && comment(lines[end - 1])) end--;
		// The build 17 sweep: a second test of the same name is named, never read over in silence.
		if (out.has(name)) out.twice.add(name);
		out.set(name, lines.slice(head, end).join('\n').trimEnd());
	});
	return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The shared test contract. The write guard (project/.claude/guard.cjs), the Antigravity
// adapter and user/kit-tools/test-contract.mjs all read these, so a rule changes in one place. Only node's own modules
// are required, so this file still loads alone from an installed kit's hook folder.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// The rule index of a project: where each rule id is listed, read once per change of the file.
const RULE_INDEXES = ['project/standards/INDEX.md', 'standards/INDEX.md'];
const MAX_INDEX_BYTES = 256 * 1024;
const ruleCache = new Map();

/**
 * The rule ids a project's rule index lists.
 *
 * Args:
 *     dir: the project's top folder
 *
 * Returns:
 *     null when there is no index; else a Set of ids, empty when the index is a link, too big or unreadable (a why line
 *     can then name no rule)
 */
function loadRuleIndex(dir) {
	for (const rel of RULE_INDEXES) {
		const file = path.join(dir, rel);
		try {
			const st = fs.lstatSync(file);
			if (!st.isFile() || st.size > MAX_INDEX_BYTES) return new Set();
			const hit = ruleCache.get(file);
			if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.ids;
			const ids = new Set([...fs.readFileSync(file, 'utf8').matchAll(/^\|[ \t]*([a-z0-9][a-z0-9-]*)[ \t]*\|/gm)].map((m) => m[1]).filter((id) => id !== 'id' && !/^-+$/.test(id)));
			ruleCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, ids });
			return ids;
		} catch (e) {
			if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue;
			return new Set();
		}
	}
	return null;
}

// The kit's twin pairs: one file copied to each place that loads it alone. scripts/round-zero.mjs lists the same groups
// and tests/test-contract.test.mjs holds the two lists equal.
const TWINS = [
	['project/.claude/safe-spawn.cjs', 'user/kit-hooks/safe-spawn.cjs'],
	['project/.claude/safe-spawn.cjs', 'user/kit-tools/safe-spawn.cjs'],
	['project/.claude/safe-spawn.cjs', 'user/kit-tools/audits/safe-spawn.cjs'],
	['project/.claude/ci-digest.mjs', 'user/kit-tools/ci-digest.mjs'],
	['project/.claude/owner-yes.cjs', 'user/kit-tools/owner-yes.cjs'],
	['project/.claude/pr-body-audit.mjs', 'user/kit-tools/audits/pr-body-audit.mjs'],
	['project/.claude/pr-body-audit-core.mjs', 'user/kit-tools/audits/pr-body-audit-core.mjs'],
	['project/.claude/pr-body-audit-lean.mjs', 'user/kit-tools/audits/pr-body-audit-lean.mjs'],
	['project/.claude/kit-temp.cjs', 'user/kit-tools/kit-temp.cjs'],
	['project/.claude/canary-phrase.mjs', 'user/kit-tools/audits/canary-phrase.mjs'],
	['project/.claude/name-check.mjs', 'user/kit-tools/audits/name-check.mjs'],
	['project/.claude/no-attribution.mjs', 'user/kit-tools/audits/no-attribution.mjs'],
	['project/.claude/plan-graph.mjs', 'user/kit-tools/plan-graph.mjs'],
	['project/.claude/version-bump-check.mjs', 'user/kit-tools/audits/version-bump-check.mjs'],
	['project/.claude/visuals.mjs', 'user/kit-tools/audits/visuals.mjs'],
];

// The files the recall and behaviour scores grade: the same pattern as GRADED in scripts/recall.mjs.
const GRADED_FILES = /^(rules\/|project\/.*\.md$|memory\/|user\/CLAUDE\.md$|scripts\/(kit|recall|recall-score|recall-behave)\.mjs$|docs\/evals\/(recall-(questions|scorer-brief)\.md|behaviour-scenarios\.json)$)/i;

// A gate-lock file by name, in any case: Windows opens .KIT/Kit-Gate-Lock.JSON as the same file.
const GATE_LOCK_RE = /(?:^|[\\/])(?:kit-gate-lock\.json|\.kit[\\/](?:kit-)?gate-lock\.json)$/i;

// The folder that holds this worktree's own .git entry (a folder, or a linked worktree's gitdir file), never the common
// dir's parent: a path inside a linked worktree is read from that worktree's top. Null outside a repo.
function worktreeTop(cwd) {
	if (typeof cwd !== 'string' || cwd === '') return null;
	let dir = path.resolve(cwd);
	for (;;) {
		if (fs.existsSync(path.join(dir, '.git'))) return dir;
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

// The git folder of a worktree top: [its own git dir, the common dir], read from files only (no git child process).
function gitDirs(top) {
	const dotGit = path.join(top, '.git');
	try {
		const st = fs.statSync(dotGit);
		if (st.isDirectory()) return [dotGit, dotGit];
		const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
		if (!m) return [null, null];
		const own = path.resolve(top, m[1].trim());
		try { return [own, path.resolve(own, fs.readFileSync(path.join(own, 'commondir'), 'utf8').trim())]; } catch { return [own, own]; }
	} catch {
		return [null, null];
	}
}

/**
 * The gate lock that holds this worktree, read from all 3 places a lock is written: <common>/kit-gate-lock.json,
 * <top>/.kit/gate-lock.json and <top>/.kit/kit-gate-lock.json. Every file is read before the answer, so an unstarted
 * lock never hides a corrupt one.
 *
 * Args:
 *     cwd: the folder of the call
 *
 * Returns:
 *     { corrupt: true, file } for the first file that exists and is not a JSON object (a folder, bad JSON, an array);
 *     else { lock, file } for the lock that holds (plan "none" or a started commit) over one that does not, with a
 *     lock scoped to another branch left out; { lock: null, file: null } when there is none
 */
function activeGateLock(cwd) {
	const top = worktreeTop(cwd);
	if (!top) return { lock: null, file: null };
	const [own, common] = gitDirs(top);
	let branch = null;
	try { branch = (/^ref:\s*refs\/heads\/(.+)$/.exec(fs.readFileSync(path.join(own, 'HEAD'), 'utf8').trim()) || [])[1] || null; } catch { /* a detached or unreadable HEAD scopes nothing */ }
	const files = [path.join(top, '.kit', 'gate-lock.json'), path.join(top, '.kit', 'kit-gate-lock.json'), ...(common ? [path.join(common, 'kit-gate-lock.json')] : [])];
	let found = null;
	let corrupt = null;
	for (const file of files) {
		try { fs.lstatSync(file); } catch { continue; }
		let lock = null;
		try { lock = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* unreadable: corrupt below */ }
		if (!lock || typeof lock !== 'object' || Array.isArray(lock)) { if (!corrupt) corrupt = { corrupt: true, file }; continue; }
		if (lock.branch && branch && lock.branch !== branch) continue;
		if (!found || (lockHolds(lock) && !lockHolds(found.lock))) found = { lock, file };
	}
	return corrupt || found || { lock: null, file: null };
}

// A lock holds graded writes once the gate starts (a startedCommit) or when its plan says no score gate runs.
const lockHolds = (lock) => Boolean(lock && (lock.plan === 'none' || lock.startedCommit));

// A shell word as the program gets it: every quote pair comes off, inside a word too, so ru"le"s reads as rules. A
// backslash inside double quotes keeps both characters, as an inline script needs them.
function unquote(w) {
	let out = '';
	let q = '';
	for (let i = 0; i < w.length; i++) {
		const c = w[i];
		if (q) {
			if (c === '\\' && q === '"' && i + 1 < w.length) out += c + w[++i];
			else if (c === q) q = '';
			else out += c;
		} else if ((c === '"' || c === "'") && w.indexOf(c, i + 1) > i) q = c;
		else out += c;
	}
	return out;
}

// Like unquote, also resolving shell escapes outside single quotes (or inside double quotes for escapable chars).
function unescapeWord(w, psMode = false) {
	if (!psMode && /^[A-Za-z]:\\/.test(w)) return unquote(w);
	const esc = psMode ? '`' : '\\';
	let out = '';
	let q = '';
	for (let i = 0; i < w.length; i++) {
		const c = w[i];
		if (q === "'") {
			if (c === "'") { q = ''; continue; }
			out += c;
		} else if (q === '"') {
			if (c === esc && i + 1 < w.length && (psMode || /[$`"\\]/.test(w[i + 1]))) { out += w[++i]; continue; }
			if (c === '"') { q = ''; continue; }
			out += c;
		} else {
			if (c === esc && i + 1 < w.length) { out += w[++i]; continue; }
			if (c === '"' || c === "'") { q = c; continue; }
			out += c;
		}
	}
	return out;
}

// True when a command word relies on shell expansion, brace expansion, or globbing to hide the program name.
function hasProgramExpansion(rawWord, psMode = false) {
	if (rawWord === '[' || rawWord === '[[' || rawWord === ']' || rawWord === ']]' || rawWord === '{' || rawWord === '}') return false;
	const esc = psMode ? '`' : '\\';
	let q = '';
	for (let i = 0; i < rawWord.length; i++) {
		const c = rawWord[i];
		if (q === "'") {
			if (c === "'") q = '';
			continue;
		}
		if (q === '"') {
			if (c === esc && i + 1 < rawWord.length) { i++; continue; }
			if (c === '"') { q = ''; continue; }
			if (c === '$' || (!psMode && c === '`')) return true;
			continue;
		}
		if (c === esc && i + 1 < rawWord.length) { i++; continue; }
		if (c === "'" || c === '"') { q = c; continue; }
		if (/[$`{*?[]/.test(c)) return true;
	}
	return /%[^%\s]+%/.test(rawWord) && !/^'[^']*'$/.test(rawWord);
}

// Parse a Bash << or <<- heredoc delimiter word starting at start, honoring quotes and escapes.
function readHeredoc(text, start) {
	if (text[start] !== '<' || text[start + 1] !== '<' || text[start + 2] === '<') return null;
	let i = start + 2;
	const stripTabs = text[i] === '-';
	if (stripTabs) i++;
	while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
	const wordStart = i;
	let delim = '';
	let quoted = false;
	let q = '';
	for (; i < text.length; i++) {
		const c = text[i];
		if (q === "'") {
			if (c === '\n' || c === '\r') return { end: i, blind: true };
			if (c === "'") { q = ''; continue; }
			delim += c;
			continue;
		}
		if (q === '"') {
			if (c === '\n' || c === '\r') return { end: i, blind: true };
			if (c === '\\' && i + 1 < text.length && /[$`"\\\n]/.test(text[i + 1])) {
				if (text[i + 1] === '\n') return { end: i + 2, blind: true };
				delim += text[++i];
				continue;
			}
			if (c === '"') { q = ''; continue; }
			delim += c;
			continue;
		}
		if (/[\s;|&<>()]/.test(c)) break;
		if (c === '$' && (text[i + 1] === "'" || text[i + 1] === '"')) return { end: i + 2, blind: true };
		if (c === "'" || c === '"') { q = c; quoted = true; continue; }
		if (c === '\\') {
			quoted = true;
			if (i + 1 >= text.length) return { end: i + 1, blind: true };
			if (text[i + 1] === '\n' || text[i + 1] === '\r') return { end: i + 2, blind: true };
			delim += text[++i];
			continue;
		}
		delim += c;
	}
	if (q || i === wordStart || !delim) return { end: i, blind: true };
	return { end: i, raw: text.slice(start, i), delim, stripTabs, quoted, blind: false };
}

const REDIRECT = '>';

// A command line split into its commands at ; & | and line ends outside quotes, each command as its words with quotes
// kept, so an inline script is read whole. A redirect (>, >>, >|, &>, 2>, *>, 2>&1) becomes the word '>' wherever it
// sits, so `echo x>file` reads as `echo x > file`; a quoted '>' keeps its quotes and is never a redirect.
function shellCommands(cmd, psMode = false) {
	const esc = psMode ? '`' : '\\';
	const heredocs = [];
	const cmds = [];
	let words = [];
	let cur = '';
	let q = '';
	let quoted = false;
	const flush = () => { if (cur !== '' || quoted) words.push(cur); cur = ''; quoted = false; };
	const end = () => { flush(); if (words.length) cmds.push(words); words = []; };
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i];
		if (q) {
			if (!psMode && q === '"' && c === '\\' && (cmd[i + 1] === '\n' || (cmd[i + 1] === '\r' && cmd[i + 2] === '\n'))) {
				i += cmd[i + 1] === '\r' ? 2 : 1;
				continue;
			}
			cur += c;
			if (c === esc && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
			else if (c === q) q = '';
			continue;
		}
		if (c === esc && (cmd[i + 1] === '\n' || (cmd[i + 1] === '\r' && cmd[i + 2] === '\n'))) {
			if (psMode) flush();
			i += cmd[i + 1] === '\r' ? 2 : 1;
			continue;
		}
		if (c === esc && i + 1 < cmd.length && (psMode || !/\s/.test(cmd[i + 1]))) { cur += c + cmd[++i]; continue; }
		if (psMode && cur === '' && !quoted && c === '<' && cmd[i + 1] === '#') {
			const close = cmd.indexOf('#>', i + 2);
			if (close < 0) break;
			i = close + 1;
			continue;
		}
		if (cur === '' && !quoted && c === '#') {
			while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
			continue;
		}
		if (psMode && cur === '' && !quoted && c === '@' && (cmd[i + 1] === '"' || cmd[i + 1] === "'") && (cmd[i + 2] === '\n' || (cmd[i + 2] === '\r' && cmd[i + 3] === '\n'))) {
			const hq = cmd[i + 1];
			const bodyStart = cmd[i + 2] === '\r' ? i + 4 : i + 3;
			const closeRe = new RegExp(`(?:^|\\n)${hq}@(?=$|[\\s;|&)\\r\\n])`);
			const m = closeRe.exec(cmd.slice(bodyStart - 1));
			if (m) {
				const endAt = (bodyStart - 1) + m.index + m[0].length;
				cur += cmd.slice(i, endAt);
				quoted = true;
				i = endAt - 1;
				continue;
			}
		}
		if (!psMode && c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
			const hd = readHeredoc(cmd, i);
			if (hd) {
				if (hd.blind) { cmds.blind = true; break; }
				if (/^\d+$/.test(cur) && !quoted) cur = '';
				heredocs.push(hd);
				flush();
				words.push(hd.raw);
				i = hd.end - 1;
				continue;
			}
		}
		if (!psMode && c === '\n' && heredocs.length) {
			end();
			let pos = i + 1;
			while (heredocs.length && pos <= cmd.length) {
				const hd = heredocs.shift();
				let closed = false;
				while (pos <= cmd.length) {
					const nl = cmd.indexOf('\n', pos);
					const endPos = nl < 0 ? cmd.length : nl;
					let line = cmd.slice(pos, endPos).replace(/\r$/, '');
					if (hd.stripTabs) line = line.replace(/^\t+/, '');
					pos = nl < 0 ? cmd.length + 1 : nl + 1;
					if (line === hd.delim) { closed = true; break; }
				}
				if (!closed) { cmds.blind = true; break; }
			}
			if (cmds.blind || heredocs.length) { cmds.blind = true; break; }
			i = Math.min(pos, cmd.length) - 1;
			continue;
		}
		if (c === '"' || c === "'") { q = c; quoted = true; cur += c; continue; }
		if (!psMode && c === '<' && cmd[i + 1] !== '(') {
			if (/^\d+$/.test(cur) && !quoted) cur = '';
			flush();
			if (cmd[i + 1] === '<' && cmd[i + 2] === '<') {
				words.push('<<<');
				i += 2;
			} else if (cmd[i + 1] === '&') {
				const fm = /^(?:\d+-?|-)(?=$|[\s;|&<>()])/.exec(cmd.slice(i + 2));
				if (fm) {
					words.push(cmd.slice(i, i + 2 + fm[0].length));
					i += 1 + fm[0].length;
				} else {
					words.push('<&');
					i++;
				}
			} else if (cmd[i + 1] === '>') {
				words.push(REDIRECT);
				i++;
			} else {
				words.push('<');
			}
			continue;
		}
		if (c === '>' || (c === '&' && cmd[i + 1] === '>')) {
			if (c === '&') i++;
			if (/^(?:\d+|\*)$/.test(cur) && !quoted) cur = '';
			flush();
			words.push(REDIRECT);
			if (cmd[i + 1] === '>' || cmd[i + 1] === '|') i++;
			// 2>&1, 2>&-, and 2>&3- name a stream, not a file; >&file or 2>& 1 leaves the target as the next word.
			if (cmd[i + 1] === '&') {
				i++;
				const fm = /^(?:\d+-?|-)(?=$|[\s;|&<>()])/.exec(cmd.slice(i + 1));
				if (fm) {
					i += fm[0].length;
					words.push('&');
				}
			}
			continue;
		}
		if (psMode && c === '&') {
			if (cmd[i + 1] === '&') { end(); i++; continue; }
			const psCallOp = (words.length === 0 && cur === '' && !quoted) ||
				(cur !== '' && !quoted && cur.endsWith('=')) ||
				(cur === '' && !quoted && words.length > 0 && (
					words[words.length - 1] === '=' ||
					words[words.length - 1] === '+=' ||
					words[words.length - 1].endsWith(')') ||
					/^(?:return|throw)$/i.test(words[words.length - 1])
				));
			if (psCallOp) { end(); words.push('&'); continue; }
			end();
			continue;
		}
		if (c === ';' || c === '\n' || c === '&' || c === '|') { end(); continue; }
		if (/\s/.test(c)) { flush(); continue; }
		cur += c;
	}
	if (heredocs.length) cmds.blind = true;
	end();
	return cmds;
}

const SHELL_DIR = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
const SHELL_READERS = new Set(['cat', 'head', 'tail', 'type', 'gc', 'get-content', 'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string', 'sls', 'ls', 'dir', 'gci', 'get-childitem', 'get-item', 'gi', 'wc', 'stat', 'test-path', 'diff', 'less', 'more', 'echo', 'printf', 'write-output', 'write-host', 'get-filehash', 'file', 'jq']);
const SHELL_PREFIX = new Set(['!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'coproc', 'in']);
const SHELL_ENV = new Set(['export', 'set', 'declare', 'typeset', 'local', 'unset', 'readonly']);
const SHELL_RUNNERS = new Set(['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd']);
const WRAPPERS = new Set(['env', 'xargs', 'time', 'nice', 'nohup', 'sudo', 'doas', 'npx', 'command', 'exec', 'builtin', 'stdbuf', 'timeout', 'corepack']);
const SCRIPT_RUNNERS = new Set(['node', 'deno', 'bun', 'python', 'python3', 'py', 'perl', 'ruby']);
const INLINE_FLAG = /^(?:-e|--eval|-p|--print|-c|-command|\/c|\/k|-[a-z]*[ec])$/i;
// An inline script joined to its flag: --eval=..., -e=..., -c=....
const INLINE_JOINED = /^(?:--eval|--print|-e|-p|-c|-command)=(.*)$/is;
// A word whose value only the shell knows when it runs: a variable, a substitution or a cmd.exe %name%.
const DYNAMIC = /[$`]|%[^%\s]+%/;
const GIT_WRITES = new Set(['checkout', 'restore', 'rm', 'mv', 'clean', 'reset', 'switch', 'merge-file']);
// git subcommands whose written files come from a patch, a commit or a stash, never from the command line.
const GIT_CONTENT = new Set(['apply', 'am', 'merge', 'cherry-pick', 'rebase', 'pull', 'revert', 'stash']);
// Every other subcommand the guard knows; an unknown one may be an alias, which runs anything. 'init' stays last: with a
// comma after it, the kit rule that every init names its branch reads the list as such a call.
const GIT_KNOWN = new Set(['add', 'archive', 'blame', 'branch', 'bundle', 'cat-file', 'check-attr', 'check-ignore', 'cherry', 'clone', 'commit', 'config', 'count-objects', 'describe', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'fetch', 'for-each-ref', 'format-patch', 'fsck', 'gc', 'grep', 'hash-object', 'help', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge-base', 'name-rev', 'notes', 'push', 'range-diff', 'reflog', 'remote', 'repack', 'rev-list', 'rev-parse', 'shortlog', 'show', 'show-ref', 'status', 'symbolic-ref', 'tag', 'update-index', 'update-ref', 'var', 'verify-commit', 'version', 'worktree', 'init']);
// git's own options that take the next word as their value.
const GIT_VALUE_OPTS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--attr-source', '--config-env']);
// A -c setting that makes git run a program or an alias; the kit's own -c core.fsmonitor=false and quotePath stay readable.
const GIT_EXEC_CONFIG = /^(?:core\.(?:hookspath|sshcommand|pager|editor|askpass|gitproxy)|core\.fsmonitor(?!=false$)|diff\.external|credential\.|alias\.|filter\.|include\.|includeif\.|sequence\.editor|gpg\.|merge\.[^=]*\.driver|[^=]*\.(?:textconv|command|cmd|program|tool|driver)=)/i;
// PowerShell and shell evaluators that run their argument as a command line.
const EVALS = new Set(['eval', 'iex', 'invoke-expression']);
// Commands that write the paths they are piped when they name none.
const PIPE_WRITERS = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content', 'clc', 'move-item', 'mi', 'mv', 'move', 'copy-item', 'cpi', 'cp', 'copy', 'rename-item', 'rni', 'ren', 'new-item', 'ni', 'tee', 'tee-object', 'set-itemproperty', 'sp']);
// A .NET static call that writes or deletes a file, as PowerShell runs it: [IO.File]::WriteAllText("a", "x").
const DOTNET_WRITE = /\]::\s*(?:Write|Append|Delete|Move|Copy|Replace|Create|Open|SetAttributes|Encrypt|Decrypt)\w*\s*\(/i;
// Calls in an inline script that write or delete a file.
const SCRIPT_WRITE = /\b(?:write|append|copy|rename|link|symlink|unlink|rm|rmdir|truncate|open|Set-Content|Add-Content|Out-File|Remove-Item|Clear-Content)\w*\s*\(|\bopen\s*\([^)]*['"][wa]|>/i;

// ---------------------------------------------------------------------------------------------------------------------
// The words a command surely writes or deletes. shellWriteTargets' main list holds every path a command may touch, which
// is right for the graded files but too wide for a test file or a unit's file list: `npm test -- tests/a` writes none.

const NULL_DEVICE = /^(?:\/dev\/(?:null|stdout|stderr|tty)|nul:?|\$null)$/i;
// PowerShell cmdlets and their own aliases, whose targets are named by parameter or by position.
const PS_WRITERS = new Set(['set-content', 'sc', 'add-content', 'ac', 'clear-content', 'clc', 'out-file', 'remove-item', 'ri', 'copy-item', 'cpi', 'move-item', 'mi', 'rename-item', 'rni', 'new-item', 'ni', 'tee-object', 'set-itemproperty', 'sp']);
const PS_VALUED = ['path', 'literalpath', 'filepath', 'destination', 'target', 'value', 'newname', 'name', 'itemtype', 'type', 'encoding', 'filter', 'include', 'exclude', 'stream', 'width', 'inputobject', 'erroraction', 'warningaction', 'variable'];

// The words of a PowerShell file cmdlet that name what it writes; null when it names nothing the guard can see.
function cmdletWrites(name, args) {
	const named = {};
	const free = [];
	for (let i = 0; i < args.length; i++) {
		const m = /^-([A-Za-z]+)(?::(.*))?$/s.exec(args[i]);
		if (!m) { free.push(args[i]); continue; }
		const key = m[1].toLowerCase();
		const full = PS_VALUED.find((p) => p === key) || (key.length > 1 ? PS_VALUED.find((p) => p.startsWith(key)) : undefined);
		if (m[2] !== undefined) named[full || key] = m[2];
		else if (full) named[full] = args[++i];
	}
	const where = named.path ?? named.literalpath ?? named.filepath;
	const first = where ?? free[0];
	const second = named.destination ?? free[where === undefined ? 1 : 0];
	if (name === 'copy-item' || name === 'cpi' || name === 'cp' || name === 'copy') return second === undefined ? null : [second];
	if (name === 'move-item' || name === 'mi' || name === 'mv' || name === 'move') return first === undefined ? null : [first, ...(second === undefined ? [] : [second])];
	if (name === 'rename-item' || name === 'rni' || name === 'ren') {
		const to = named.newname ?? free[where === undefined ? 1 : 0];
		return first === undefined ? null : [first, ...(to === undefined ? [] : [path.join(path.dirname(unquote(first)), unquote(to))])];
	}
	if (name === 'new-item' || name === 'ni') {
		const itemType = unquote(named.itemtype ?? named.type ?? '');
		if (/^dir/i.test(itemType)) return [];
		const dest = named.name !== undefined ? path.join(unquote(first ?? '.'), unquote(named.name)) : first;
		if (/^(?:hardlink|symboliclink|junction)$/i.test(itemType)) {
			const linkTarget = named.target ?? named.value;
			const out = [...(dest !== undefined ? [dest] : []), ...(linkTarget !== undefined ? [linkTarget] : [null])];
			return out.length ? out : null;
		}
		if (named.name !== undefined) return [dest];
	}
	if (name === 'remove-item' || name === 'ri' || name === 'rm' || name === 'del') return where !== undefined ? [where] : free.length ? free : null;
	if (name === 'tee-object' && first === undefined && named.variable !== undefined) return [];
	return first === undefined ? null : [first];
}

// The words a command surely writes, read by its name; an empty list for a command that is no file writer.
function writerWords(name, args, dir) {
	const values = (flags) => args.flatMap((w, i) => (flags.test(w) && i + 1 < args.length ? [args[i + 1]] : []));
	const outFile = values(/^-outfile$/i);
	if (outFile.length) return outFile;
	if (PS_WRITERS.has(name)) return cmdletWrites(name, args) ?? [null];
	if (args.some((w) => /^-(?:path|literalpath|destination|filepath)$/i.test(w))) return cmdletWrites(name, args) ?? [];
	const dosFlags = ['copy', 'move', 'del', 'erase', 'rd', 'rmdir', 'ren', 'rename', 'xcopy', 'robocopy', 'mklink'].includes(name);
	const operands = (valued = null) => {
		const out = [];
		for (let i = 0; i < args.length; i++) {
			if (valued && valued.test(args[i])) { i++; continue; }
			if (/^-./.test(args[i]) || (dosFlags && /^\/[A-Za-z?](?::.*)?$/.test(args[i]))) continue;
			out.push(args[i]);
		}
		return out;
	};
	if (['cp', 'copy', 'ln', 'install', 'mv', 'move'].includes(name)) {
		const into = [...values(/^(?:-t|--target-directory)$/), ...args.flatMap((w) => { const m = /^--target-directory=(.+)$/s.exec(w); return m ? [m[1]] : []; })];
		const rest = operands(/^(?:-t|--target-directory)$/);
		const dest = into[0] ?? (rest.length > 1 ? rest.pop() : undefined);
		if (dest === undefined) return [];
		let written = [dest];
		try { if (fs.statSync(path.resolve(dir, unquote(dest))).isDirectory()) written = rest.map((s) => path.join(unquote(dest), path.basename(unquote(s)))); } catch { /* the destination is a file */ }
		return name === 'mv' || name === 'move' || name === 'ln' ? [...rest, ...written] : written;
	}
	if (['rm', 'del', 'erase', 'rd', 'rmdir', 'unlink', 'shred', 'ren', 'rename', 'tee', 'patch'].includes(name)) return operands();
	if (name === 'touch') return operands(/^-[drt]$/);
	if (name === 'truncate') return operands(/^(?:-s|-r|--size|--reference)$/);
	if (name === 'sed' && args.some((w) => /^(?:-[A-Za-z]*i|--in-place)/.test(w))) {
		const scripted = args.some((w) => /^(?:-[A-Za-z]*[ef]|--expression|--file)/.test(w));
		const rest = operands(/^(?:-e|-f|--expression|--file)$/);
		return scripted ? rest : rest.slice(1);
	}
	if (name === 'tar') {
		const plain = args.map((w) => unquote(w));
		const bsd = plain.length > 0 && !/^-/.test(plain[0]) ? plain[0] : '';
		const isList = plain.some((w) => /^--(?:list|diff|compare)$/.test(w) || (/^-[A-Za-z]+$/.test(w) && !w.startsWith('--') && /[td]/.test(w))) || (bsd && /[td]/.test(bsd) && !/[xcru]/.test(bsd));
		if (isList) return [];
		const isExtract = plain.some((w) => /^--(?:extract|get)$/.test(w) || (/^-[A-Za-z]+$/.test(w) && !w.startsWith('--') && /x/.test(w))) || (bsd && /x/.test(bsd));
		if (isExtract) {
			const dirs = [];
			for (let i = 0; i < plain.length; i++) {
				const w = plain[i];
				if ((w === '-C' || w === '--directory') && i + 1 < plain.length) dirs.push(plain[++i]);
				else if (/^--directory=(.+)$/s.test(w)) dirs.push(w.slice('--directory='.length));
				else if (/^-C(.+)$/s.test(w)) dirs.push(w.slice(2));
			}
			return [...dirs, null];
		}
		const isCreate = plain.some((w) => /^--(?:create|append|update)$/.test(w) || (/^-[A-Za-z]+$/.test(w) && !w.startsWith('--') && /[cru]/.test(w))) || (bsd && /[cru]/.test(bsd));
		if (isCreate) {
			let archive = null;
			for (let i = 0; i < plain.length; i++) {
				const w = plain[i];
				if ((w === '--file' || (/^-[A-Za-z]*f$/.test(w) && !w.startsWith('--'))) && i + 1 < plain.length) { archive = plain[i + 1]; break; }
				const eq = /^--file=(.+)$/s.exec(w);
				if (eq) { archive = eq[1]; break; }
				const joined = /^-[A-Za-z]*f(.+)$/s.exec(w);
				if (joined && !w.startsWith('--')) { archive = joined[1]; break; }
			}
			if (archive === null && bsd && /f/.test(bsd) && plain.length > 1) archive = plain[1];
			return archive && archive !== '-' ? [archive] : [null];
		}
		return [];
	}
	if (name === 'unzip') {
		const plain = args.map((w) => unquote(w));
		if (plain.some((w) => /^--(?:list|help|version)$/.test(w) || (/^-[A-Za-z]+$/.test(w) && !w.startsWith('--') && /[lZtpvh]/.test(w)))) return [];
		if (!plain.length) return [];
		const dests = [];
		for (let i = 0; i < plain.length; i++) {
			const w = plain[i];
			if ((w === '-d' || w === '--directory') && i + 1 < plain.length) dests.push(plain[++i]);
			else if (/^-d(.+)$/s.test(w)) dests.push(w.slice(2));
			else if (/^--directory=(.+)$/s.test(w)) dests.push(w.slice('--directory='.length));
		}
		return [...dests, null];
	}
	if (name === 'xcopy' || name === 'robocopy') {
		const ops = operands();
		if (name === 'robocopy') return ops.length >= 2 ? [ops[1], null] : ops.length ? [null] : [];
		return ops.length >= 2 ? [ops[1], null] : ops.length ? [null] : [];
	}
	if (name === 'rsync') {
		const plain = args.map((w) => unquote(w));
		if (plain.some((w) => /^--(?:dry-run|list-only|help|version)$/.test(w) || (/^-[A-Za-z]+$/.test(w) && !w.startsWith('--') && /[nh]/.test(w)))) return [];
		const valued = /^(?:-e|--rsh|--exclude|--exclude-from|--include|--include-from|--files-from|--filter|--chmod|--chown|--bwlimit|--timeout|--compare-dest|--copy-dest|--link-dest|--backup-dir|--suffix|--log-file|--out-format|--port|--address|--password-file|--temp-dir|--partial-dir|--sockopts)$/;
		const ops = operands(valued);
		if (ops.length < 2) return ops.length ? [null] : [];
		const dest = ops[ops.length - 1];
		const recursive = ops.length > 2 || plain.some((w) => /^--(?:recursive|archive)$/.test(w) || (/^-[A-Za-z]+$/.test(w) && !w.startsWith('--') && /[ra]/.test(w))) || /[\\/]$/.test(unquote(dest)) || (() => { try { return fs.statSync(path.resolve(dir, unquote(dest))).isDirectory(); } catch { return false; } })();
		return recursive ? [dest, null] : [dest];
	}
	if (name === 'awk' || name === 'gawk') {
		const plain = args.map((w) => unquote(w));
		const inplace = plain.some((w, i) => (w === '-i' && /^(?:inplace|xml)$/i.test(plain[i + 1] || '')) || /^-(?:i|l)inplace$/i.test(w) || /^--(?:include|load)=inplace$/i.test(w));
		if (!inplace) return [];
		const ops = operands(/^(?:-[ilvFfeEW]|--(?:include|load|assign|field-separator|file|source|exec))$/);
		const hasProg = plain.some((w) => /^(?:-[efE]|--(?:file|source|exec))(?:=|$)/.test(w));
		const files = hasProg ? ops : ops.slice(1);
		return files.length ? files : [null];
	}
	if (name === 'mklink') {
		const ops = operands();
		return ops.length >= 2 ? ops : ops.length ? [...ops, null] : [null];
	}
	if (name === 'dd') return args.flatMap((w) => { const m = /^of=(.+)$/s.exec(unquote(w)); return m ? [m[1]] : []; });
	if (name === 'sort' || name === 'curl' || name === 'wget') {
		const flag = name === 'wget' ? 'O' : 'o';
		const long = name === 'wget' ? '--output-document' : '--output';
		return args.flatMap((w, i) => {
			const text = unquote(w);
			if (text.startsWith(`${long}=`)) return [text.slice(long.length + 1)];
			const m = new RegExp(`^-[A-Za-z0-9]*?${flag}(.*)$`, 's').exec(text);
			if (text !== long && (!m || text.startsWith('--'))) return [];
			return m && m[1] ? [m[1]] : args.slice(i + 1, i + 2);
		});
	}
	return [];
}

// A string literal at the start of a call's argument list, followed by the next argument or the end of the call.
const FIRST_LITERAL = /^\s*(?:[rRbBu]{1,2})?(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*(?=[,)])/;
const SCRIPT_CALL = /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|copyFileSync|copyFile|cpSync|renameSync|renames|rename|linkSync|link|symlinkSync|symlink|unlinkSync|unlink|rmSync|rmdirSync|rmtree|rmdir|rm|truncateSync|truncate|openSync|open|copytree|copyfile|copy2|copy|move|remove|writeSync|write|Set-Content|Add-Content|Out-File|Remove-Item|Clear-Content)\s*\(/g;

/**
 * What an inline node or python script writes.
 *
 * Args:
 *     script: the script text
 *
 * Returns:
 *     { files, blind }: the paths named as plain literals, and true when a write's target is not one
 */
function scriptWrites(script) {
	const s = String(script).replace(/\\(["'])/g, '$1');
	const files = [];
	let blind = /\[\s*(['"`])(?:write|append|rm|unlink|rename|copy|truncate)\w*\1\s*\]\s*\(/.test(s);
	for (const m of s.matchAll(SCRIPT_CALL)) {
		const name = m[1];
		const before = s.slice(0, m.index);
		const method = before.endsWith('.');
		const owner = (/([\w$]+)\.$/.exec(before) || [])[1] || '';
		// A method on an open handle or a list (f.write, a.remove, d.copy) names no path; the open that made it did.
		if (method && (name === 'write' || ((name === 'copy' || name === 'remove') && !/^(?:os|fs|shutil)$/.test(owner)) || (name === 'open' && !/^(?:fs|io|codecs|gzip|promises)$/.test(owner)))) continue;
		const rest = s.slice(m.index + m[0].length);
		if (/^\s*\)/.test(rest) || (name === 'writeSync' && /^\s*[12]\s*,/.test(rest))) continue;
		const first = FIRST_LITERAL.exec(rest);
		if (!first || (first[1] === '`' && first[2].includes('${'))) { blind = true; continue; }
		const after = rest.slice(first[0].length);
		if (name === 'open' || name === 'openSync') {
			const mode = /^,\s*(['"])([^'"]*)\1/.exec(after);
			if (after.startsWith(')') || (mode && /^r[bt]?$/.test(mode[2]))) continue;
		}
		if (/^(?:copy|cpSync|rename|move|link|symlink)/.test(name)) {
			const second = FIRST_LITERAL.exec(after.replace(/^,/, ''));
			if (!second || (second[1] === '`' && second[2].includes('${'))) { blind = true; continue; }
			if (/^(?:rename|move|link|symlink)/.test(name)) files.push(first[2]);
			files.push(second[2]);
			continue;
		}
		files.push(first[2]);
	}
	// A python Path object carries its own path, so its writing methods are read from the Path( ) before them.
	for (const m of s.matchAll(/\.(?:write_text|write_bytes)\s*\(/g)) {
		const made = /\bPath\s*\(\s*(['"])([^'"]*)\1\s*\)\s*$/.exec(s.slice(0, m.index));
		if (made) files.push(made[2]);
		else blind = true;
	}
	return { files, blind };
}

/**
 * The files and folders a shell command may write or delete, as absolute paths: redirect targets, the words of a
 * command that is not a plain reader, the paths of git's writing subcommands, and the quoted paths an inline script
 * (node -e, python -c, bash -c, cmd /c, pwsh -Command) writes. A cd, pushd or Set-Location moves the folder the later
 * words are read from. A script file run by node or python is not a target, so running scripts/recall.mjs is never
 * read as writing it. A target only the shell knows (a variable, a substitution) is listed in the result's dynamic.
 *
 * Args:
 *     cmd: the command text
 *     cwd: the folder it runs in
 *     depth: the nesting of inline shells (internal)
 *
 * Returns:
 *     the absolute target paths, with .dynamic: the targets the guard cannot read; .writes: the paths the command surely
 *     writes or deletes; and .blind: the surely written targets it cannot read
 */
function shellWriteTargets(cmd, cwd, depth = 0) {
	const out = [];
	out.dynamic = [];
	out.writes = [];
	out.blind = [];
	let dir = path.resolve(cwd || '.');
	let dirKnown = true;
	// A Git Bash drive path ("/c/work/x") names "C:/work/x" on win32; path.resolve would read it from the current drive.
	const native = (p) => (process.platform === 'win32' ? p.replace(/^\/([A-Za-z])(\/.*)?$/s, (m, d, rest) => `${d}:${rest || '/'}`) : p);
	const at = (w) => {
		const raw = unquote(w);
		const p = native(raw);
		if (!p || p === '&' || p === '--') return;
		if (DYNAMIC.test(p) || (!dirKnown && !path.isAbsolute(p))) out.dynamic.push(p);
		else {
			out.push(path.resolve(dir, p));
			// PowerShell reads "/c/x" as a path on the current drive, Git Bash as C:/x: either reading holds.
			if (p !== raw) out.push(path.resolve(dir, raw));
		}
	};
	// A surely written word; null stands for a writer that names no target the guard can see.
	const written = (w) => {
		if (w === null) { out.blind.push('an unnamed target'); return; }
		const p = native(unquote(w));
		if (!p || p === '&' || p === '--' || NULL_DEVICE.test(p)) return;
		if (DYNAMIC.test(p) || (!dirKnown && !path.isAbsolute(p))) out.blind.push(p);
		else out.writes.push(path.resolve(dir, p));
	};
	const nested = (script, shell) => {
		if (depth >= 3) { out.dynamic.push(script); out.blind.push(script); return; }
		const inner = shell ? shellWriteTargets(script, dir, depth + 1) : null;
		if (inner) { out.push(...inner); out.dynamic.push(...inner.dynamic); out.writes.push(...inner.writes); out.blind.push(...inner.blind); return; }
		const named = scriptWrites(script);
		named.files.forEach(written);
		// A write whose target is built when the script runs cannot be told apart from a write to a graded file.
		if (named.blind) { out.blind.push(script); out.dynamic.push(script); }
		if (!SCRIPT_WRITE.test(script)) return;
		const literals = [...script.matchAll(/(['"`])((?:\\.|(?!\1).)+)\1/g)].map((m) => m[2].replace(/\\\\/g, '\\'));
		// A script that writes with no path the guard can read in it writes somewhere it cannot name.
		if (!literals.length) out.dynamic.push(script);
		literals.forEach(at);
	};
	// A substitution runs its own command wherever it sits, a reader's argument included: $( ), backticks, <( ) and >( ).
	const text = String(cmd || '');
	const subs = [...text.matchAll(/\$\(([^()]*)\)|`([^`]*)`|[<>]\(([^()]*)\)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
	for (const inner of subs) nested(inner, true);
	if (!subs.length && /\$\(|`|[<>]\(/.test(text)) out.dynamic.push(text);
	const parsed = shellCommands(text);
	if (parsed.blind) { out.dynamic.push(text); out.blind.push(text); }
	for (const all of parsed) {
		const words = [...all];
		// Wrappers that run the next word as the program; their own flags, numbers and assignments go with them.
		let fromStdin = false;
		for (;;) {
			if (words.length && words[0] === REDIRECT) {
				words.shift();
				if (words.length) { const t = words.shift(); written(t); at(t); }
				continue;
			}
			if (words.length && /^(?:\d+)?(?:<<<|<>|<&|<)$/.test(words[0])) { words.shift(); if (words.length) words.shift(); continue; }
			if (words.length && /^(?:\d+)?(?:<<[^<]|<<<.+|<(?:&|\d|<|>)?[^(\s].*)$/.test(words[0])) { words.shift(); continue; }
			let strippedAssign = false;
			while (words.length && /^[A-Za-z_][\w-]*(?:\[[^\]]*\])?\+?=/.test(words[0])) { words.shift(); strippedAssign = true; }
			if (strippedAssign) continue;
			const first = words.length ? unquote(words[0]).toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '') : '';
			if (SHELL_PREFIX.has(first)) { words.shift(); continue; }
			if (!WRAPPERS.has(first)) break;
			if (first === 'xargs') fromStdin = true;
			words.shift();
			// A wrapper option may take the next word as its value (sudo -u root, timeout -s KILL), so the program it runs
			// is not known for sure: the whole command is a target the guard cannot read.
			if (words.length && /^-/.test(words[0])) out.dynamic.push(all.join(' '));
			while (words.length && (/^-/.test(words[0]) || /^\d+(?:\.\d+)?[smhd]?$/.test(words[0]))) words.shift();
		}
		if (!words.length) continue;
		// A .NET static call names its file in a quoted argument; with none the guard can read, it writes somewhere unknown.
		if (words.some((w) => DOTNET_WRITE.test(w))) {
			const literals = [...words.join(' ').matchAll(/(['"])((?:\\.|(?!\1).)+)\1/g)].map((m) => m[2]);
			if (!literals.length) { out.dynamic.push(words.join(' ')); out.blind.push(words.join(' ')); }
			literals.forEach(at);
			literals.slice(0, 1).forEach(written);
			continue;
		}
		// xargs hands the program its arguments from the input, which the guard cannot read.
		if (fromStdin && !SHELL_READERS.has(unquote(words[0]).toLowerCase())) out.dynamic.push(words.join(' '));
		const args = [];
		for (let i = 0; i < words.length; i++) {
			if (words[i] !== REDIRECT) { if (i > 0) args.push(words[i]); continue; }
			if (i + 1 < words.length) { written(words[i + 1]); at(words[++i]); }
		}
		if (words[0] === REDIRECT) continue;
		const name = unquote(words[0]).toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
		if (SHELL_DIR.has(name)) {
			const target = args.find((w) => !/^-/.test(w));
			if (target && DYNAMIC.test(unquote(target))) dirKnown = false;
			else if (target) dir = path.resolve(dir, native(unquote(target)));
			continue;
		}
		if (SHELL_READERS.has(name)) continue;
		if (name === '[' || name === '[[' || name === 'test') continue;
		if (SHELL_ENV.has(name)) continue;
		if (EVALS.has(name)) {
			nested(args.map(unquote).join(' '), true);
			continue;
		}
		if ((name === 'return' || name === 'throw') && args.length && !/^['"\d$@\[+-]/.test(args[0])) {
			nested(args.join(' '), true);
			continue;
		}
		if (PIPE_WRITERS.has(name) && !args.some((w) => w !== REDIRECT && !/^-/.test(w))) {
			out.dynamic.push(words.join(' '));
			out.blind.push(words.join(' '));
			continue;
		}
		if (SHELL_RUNNERS.has(name) || SCRIPT_RUNNERS.has(name)) {
			const shell = SHELL_RUNNERS.has(name);
			const joined = args.map((w) => INLINE_JOINED.exec(unquote(w))).find(Boolean);
			const flag = args.findIndex((w) => INLINE_FLAG.test(w));
			// A shell runs every word after its flag as the script; node and python run the one word after it.
			let script = null;
			if (joined) script = unquote(joined[1]);
			else if (flag >= 0 && flag + 1 < args.length) script = shell ? args.slice(flag + 1).map(unquote).join(' ') : unquote(args[flag + 1]);
			if (shell && args.some((w) => /^-e(ncodedcommand|nc|c)?$/i.test(w) && !/^-e$/i.test(w))) out.dynamic.push(args.join(' '));
			if (script !== null) nested(script, shell);
			// perl -i and -pi edit their file arguments in place.
			if (name === 'perl' && args.some((w) => /^-[a-z]*i/.test(w))) args.filter((w, k) => !/^-/.test(w) && k !== flag + 1).forEach((w) => { written(w); at(w); });
			continue;
		}
		if (name === 'git') {
			// git's own options come before the subcommand, some with a value: skip them, and follow -C to its folder.
			const outer = dir;
			let k = 0;
			let runs = false;
			for (; k < args.length; k++) {
				const w = unquote(args[k]);
				const [opt, joinedValue] = w.startsWith('--') && w.includes('=') ? [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)] : [w, null];
				if (!/^-/.test(w)) break;
				if (/^--exec-path=/.test(w)) runs = true;
				if (!GIT_VALUE_OPTS.has(opt)) continue;
				const value = joinedValue !== null ? joinedValue : unquote(args[++k] || '');
				if (opt === '-c' && GIT_EXEC_CONFIG.test(value)) runs = true;
				if (opt === '-C') { if (DYNAMIC.test(value)) dirKnown = false; else dir = path.resolve(dir, value); }
			}
			const sub = k < args.length ? unquote(args[k]).toLowerCase() : '';
			const rest = args.slice(k + 1);
			const paths = rest.filter((w) => !/^-/.test(w));
				// Options that name the file git writes: --output and --file, joined or with the next word.
				for (let j = 0; j < rest.length; j++) {
					const word = unquote(rest[j]);
					// --output, --output-directory and --file (git takes any unique prefix from --ou), joined or with the next word.
					const opt = /^--([a-z-]+)(?:=(.*))?$/s.exec(word);
					const named = opt && opt[1].length >= 2 && (opt[1] === 'file' || 'output'.startsWith(opt[1]) || 'output-directory'.startsWith(opt[1]));
					if (named && opt[2] !== undefined) at(opt[2]);
					else if (named && j + 1 < rest.length) at(rest[j + 1]);
					// archive -o <file>, format-patch -o <folder>: joined, separate, or inside a cluster such as -ao.
					const short = /^-[A-Za-z0-9]*?o(.*)$/s.exec(word);
					if (short && !/^--/.test(word) && (sub === 'archive' || sub === 'format-patch')) { if (short[1]) at(short[1]); else if (j + 1 < rest.length) at(rest[j + 1]); }
				}
				// bundle create writes the first word after "create" that is not an option.
				if (sub === 'bundle' && unquote(rest[0] || '') === 'create') {
					const target = rest.slice(1).find((w) => !/^-/.test(unquote(w)));
					if (target !== undefined) at(target);
				}
			const applyReadOnly = sub === 'apply' && rest.some((w) => /^--(?:check|stat|numstat|summary)$/.test(unquote(w))) && !rest.some((w) => unquote(w) === '--apply');
			if (runs || (sub && !GIT_WRITES.has(sub) && !GIT_CONTENT.has(sub) && !GIT_KNOWN.has(sub))) out.dynamic.push(words.join(' '));
			else if (GIT_CONTENT.has(sub) && !applyReadOnly && !(sub === 'stash' && /^(?:list|show)$/i.test(unquote(paths[0] || '')))) {
				out.dynamic.push(words.join(' '));
				if (sub === 'apply') out.blind.push(words.join(' '));
			}
			else if (GIT_WRITES.has(sub)) {
				// checkout also names a branch: only a path after "--" or one on disk is surely a file it writes.
				const dashed = rest.indexOf('--');
				if (sub === 'rm' || sub === 'mv' || sub === 'restore') paths.forEach(written);
				else if (sub === 'checkout') paths.filter((w) => (dashed >= 0 && rest.indexOf(w) > dashed) || fs.existsSync(path.resolve(dir, unquote(w)))).forEach(written);
				paths.forEach(at);
				// clean and restore with no path write the whole tree.
				if (!paths.length && (sub === 'clean' || sub === 'restore')) out.dynamic.push(words.join(' '));
			}
			dir = outer;
			continue;
		}
		// An option joined to its value (--output=file, -Path:file) writes that value; a bare option names no file.
		for (const w of args) {
			const joinedOpt = /^--?[A-Za-z][\w-]*[=:](.+)$/s.exec(unquote(w));
			if (joinedOpt) at(joinedOpt[1]);
		}
		// dd writes the file its of= word names.
		if (name === 'dd') for (const w of args) { const of = /^of=(.+)$/s.exec(unquote(w)); if (of) at(of[1]); }
		// sort writes the file joined to its -o (sort -orules/core.md).
		if (name === 'sort') for (const w of args) { const o = /^-[A-Za-z0-9]*o(.+)$/s.exec(unquote(w)); if (o && !unquote(w).startsWith('--')) at(o[1]); }
		writerWords(name, args, dir).forEach(written);
		args.filter((w) => !/^-/.test(w)).forEach(at);
	}
	return out;
}

// Each path as the worktree names it: forward slashes, relative to top, '.' for top itself. Null for a path outside top.
function relTo(top, abs) {
	const rel = path.relative(top, abs).split('\\').join('/');
	if (rel === '') return '.';
	return !rel.startsWith('../') && rel !== '..' && !path.isAbsolute(rel) ? rel : null;
}

// A path with its nearest existing folder resolved through links, so a write through a junction is read where it lands.
function realNearest(p) {
	let cur = path.resolve(p);
	const tail = [];
	while (!fs.existsSync(cur)) {
		const up = path.dirname(cur);
		if (up === cur) break;
		tail.unshift(path.basename(cur));
		cur = up;
	}
	try { return path.join(fs.realpathSync.native(cur), ...tail); } catch { return path.resolve(p); }
}

// The worktree a path sits in and its name there: a folder with its own .git entry is its own top.
function placeOf(p) {
	const top = fs.existsSync(path.join(p, '.git')) ? p : worktreeTop(path.dirname(p));
	const rel = top ? relTo(top, p) : null;
	return rel ? { top, rel } : null;
}

// Every graded file and gate-lock file by its path, so a folder above one (rules, .kit, the top) is read as holding it.
const GRADED_ROOTS = ['rules/', 'memory/', 'project/', 'user/claude.md', 'scripts/kit.mjs', 'scripts/recall.mjs', 'scripts/recall-score.mjs', 'scripts/recall-behave.mjs', 'docs/evals/recall-questions.md', 'docs/evals/recall-scorer-brief.md', 'docs/evals/behaviour-scenarios.json', '.kit/gate-lock.json', '.kit/kit-gate-lock.json', '.git/kit-gate-lock.json'];

/**
 * What a write to one worktree path touches under a gate lock: 'gate-lock' for a gate-lock file, 'graded' for a graded
 * file, a folder above either one, a project folder (its .md files are graded) or a wildcard that can match one; else
 * null.
 *
 * Args:
 *     rel: the path relative to its worktree top ('.' for the top)
 *     abs: the absolute path, to tell a folder from a file
 *
 * Returns:
 *     'gate-lock', 'graded' or null
 */
function heldKind(rel, abs) {
	const r = rel.replace(/\/+$/, '');
	if (GATE_LOCK_RE.test(r)) return 'gate-lock';
	if (GRADED_FILES.test(r)) return 'graded';
	const low = r.toLowerCase();
	const kindOf = (root) => (/gate-lock\.json$/.test(root) ? 'gate-lock' : 'graded');
	if (low === '.') return 'graded';
	const above = GRADED_ROOTS.find((root) => root.startsWith(`${low}/`));
	if (above) return kindOf(above);
	if (/[*?[]/.test(r)) {
		// Part by part: a pattern holds when each part it shares with a graded path can match, so one that can reach a
		// graded path, a folder above it or a file under it (rules/*/x.md, */memory, r*/core.md) is held. ** can match any depth.
		const parts = low.split('/');
		const segRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`, 'i');
		const hit = parts.includes('**') ? GRADED_ROOTS[0] : GRADED_ROOTS.find((root) => {
			const rp = root.replace(/\/$/, '').split('/');
			const n = Math.min(parts.length, rp.length);
			for (let k = 0; k < n; k++) {
				try { if (!segRe(parts[k]).test(rp[k])) return false; } catch { return true; }
			}
			return true;
		});
		if (hit) return kindOf(hit);
	}
	if (low.startsWith('project/')) {
		let folder = !/\.[^/.]+$/.test(path.basename(r)) || path.basename(r).startsWith('.');
		try { folder = fs.statSync(abs).isDirectory(); } catch { /* a new path keeps the name's reading */ }
		if (folder) return 'graded';
	}
	return null;
}

// The red-run records a tester's hand-back is judged against: only the kit's runner writes them, never a tool call.
const RED_RECORDS = /(?:^|[\\/])kit-(?:red-runs|handback-reds|planted-runs)\.jsonl$/i;
const RED_NAMES = ['kit-red-runs.jsonl', 'kit-handback-reds.jsonl', 'kit-planted-runs.jsonl'];
// K550: the file that switches the extended skip guards off (skipGuardMode). Only the owner writes it, so a tool never creates,
// edits or removes it, by name, by a wildcard that can name it, or through the folder that holds it.
const SKIP_ROLLBACK_RE = /(?:^|[\\/])c3-test-skip-rollback\.json$/i;
const SKIP_ROLLBACK_NAME = 'c3-test-skip-rollback.json';

/**
 * Why a write to one absolute path is held, or null: a red-run record always; under an active or corrupt gate lock a
 * graded file, a gate-lock file or a folder above one. The path is read as spelled and as its links lead, each from its
 * own worktree, so neither a nested worktree nor a junction hides it.
 *
 * Args:
 *     abs: the path the call writes
 *
 * Returns:
 *     { file, reason } or null
 */
function pathHold(abs) {
	const opened = path.resolve(openedName(path.resolve(abs)));
	for (const p of new Set([path.resolve(abs), realNearest(abs), opened, realNearest(opened)])) {
		const red = { file: p, reason: `Held: ${path.basename(p)} is or holds a red-run record that only the kit's test runner writes; stop and ask the lead.` };
		if (RED_RECORDS.test(p)) return red;
		const skip = { file: p, reason: `Held: ${SKIP_ROLLBACK_NAME} is the owner's switch for the skip guards; stop and ask the lead.` };
		if (SKIP_ROLLBACK_RE.test(p)) return skip;
		// A wildcard that can name a record, or the folder that holds one (the git folder). The worktree top is not
		// checked here: every `.` argument would be held for good once a record exists.
		const base = path.basename(p);
		// Only in a folder that can hold a record (the git folder, or a path whose folder is itself a wildcard): a
		// wildcard in an ordinary folder such as tests/* names no record, and holding it falsely holds `npm test -- tests/*`.
		const dirOf = path.dirname(p);
		if (/[*?[]/.test(base) && (/[\\/]\.git(?:[\\/]|$)/i.test(dirOf) || /[*?[]/.test(dirOf) || [...RED_NAMES, SKIP_ROLLBACK_NAME].some((n) => fs.existsSync(path.join(dirOf, n))))) {
			let re = null;
			try { re = new RegExp(`^${base.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i'); } catch { return red; }
			if (RED_NAMES.some((n) => re.test(n))) return red;
			if (re.test(SKIP_ROLLBACK_NAME)) return skip;
		}
		if (RED_NAMES.some((n) => fs.existsSync(path.join(p, n)))) return red;
		if (fs.existsSync(path.join(p, SKIP_ROLLBACK_NAME))) return skip;
		const where = placeOf(p);
		if (!where) continue;
		const held = gateHold([where.rel], activeGateLock(where.top), p);
		if (held) return held;
	}
	return null;
}

/**
 * Why a write to a graded file or a gate-lock file is held under a gate lock, or null. A corrupt lock holds every
 * such write (fail closed).
 *
 * Args:
 *     rels: the worktree-relative paths the call writes
 *     state: activeGateLock's answer
 *     abs: the absolute path of a single rel, to tell a folder from a file (optional)
 *
 * Returns:
 *     { reason, file } or null
 */
function gateHold(rels, state, abs = '') {
	if (!(state.corrupt || lockHolds(state.lock))) return null;
	const why = state.corrupt ? `the gate-lock file ${state.file} is corrupt or unreadable` : state.lock.startedCommit ? `the score gate started at ${state.lock.startedCommit}` : 'the plan says Score gate: none';
	for (const rel of rels) {
		const kind = heldKind(rel, abs);
		if (kind === 'gate-lock') return { file: rel, reason: `Held: ${rel} is or holds a gate-lock file and ${why}; stop and ask the lead.` };
		if (kind === 'graded') return { file: rel, reason: `Held: ${rel} is or holds a graded file and ${why}; stop and ask the lead.` };
	}
	return null;
}

// What a test's kind is: an explicit head tag wins over any body or file hint.
function kindFor(head, body, file = '') {
	const h = String(head || '');
	if (/^\s*\/\/\s*(?:why:\s*)?pin:/im.test(h)) return 'pin';
	if (/^\s*\/\/\s*(?:why:\s*)?guard proof:/im.test(h)) return 'guard';
	if (/^\s*\/\/\s*(?:why:\s*)?doc claim:/im.test(h)) return 'wiring';
	if (/(^|[\\/])pin-check\.test\./i.test(String(file || ''))) return 'pin';
	return 'behavioral';
}

// Text with its comments taken out and its strings kept.
function stripComments(text) {
	const s = String(text || '');
	let out = '';
	let q = '';
	let blk = false;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		const d = s[i + 1];
		if (blk) { if (c === '*' && d === '/') { blk = false; out += ' '; i++; } continue; }
		if (q) { out += c; if (c === '\\' && i + 1 < s.length) out += s[++i]; else if (c === q) q = ''; continue; }
		if (c === '/' && d === '/') { while (i < s.length && s[i] !== '\n') i++; if (i < s.length) out += '\n'; continue; }
		if (c === '/' && d === '*') { blk = true; i++; continue; }
		if (c === '"' || c === "'" || c === '`') q = c;
		out += c;
	}
	return out;
}

const ASSERT_CALL = /\b(?:assert\w*(?:\.\w+)?|expect\w*)\s*\(|\b(?:throws|rejects|doesNotThrow|doesNotReject)\s*\(/;
// An assertion that cannot fail: ok(true), equal(x, x) on two equal literals, ok(a === a).
const LIT = String.raw`(?:-?\d+(?:\.\d+)?|true|false|null|'[^']*'|"[^"]*")`;
const MSG = String.raw`(?:\s*,\s*(?:'[^']*'|"[^"]*"|` + '`[^`]*`' + String.raw`))?`;
const TAUTOLOGY = new RegExp(String.raw`^assert(?:\.(?:ok|equal|strictEqual|deepEqual|deepStrictEqual))?\(\s*(?:(?:true|1)${MSG}|(${LIT})\s*,\s*\1${MSG}|([\w$.]+)\s*===?\s*\2${MSG})\s*\)\s*;?$`);

// Where the callback's body sits in a masked test: inside { } for a block body, or the one expression of an arrow.
function bodyRange(masked) {
	const arrow = masked.indexOf('=>');
	const fn = /\bfunction\b[^(]*\([^)]*\)\s*\{/.exec(masked);
	if (arrow >= 0 && (!fn || arrow < fn.index)) {
		const after = arrow + 2;
		if (/^\s*\{/.test(masked.slice(after))) { const open = masked.indexOf('{', after); return [open + 1, Math.max(open + 1, masked.lastIndexOf('}'))]; }
		// A one-expression arrow ends at the ) that closes the test call.
		const call = masked.indexOf('(');
		let depth = 0;
		for (let i = call; call >= 0 && i < masked.length; i++) {
			if (masked[i] === '(') depth++;
			else if (masked[i] === ')' && --depth === 0) return [after, i];
		}
		return [after, masked.length];
	}
	if (fn) { const open = fn.index + fn[0].length; return [open, Math.max(open, masked.lastIndexOf('}'))]; }
	return [0, masked.length];
}

/**
 * Why a test's body cannot fail, or null: no assertion at all (a string that says assert does not count), or only
 * assertions that cannot fail. A trailing block comment and a one-expression arrow are read like any other body.
 *
 * Args:
 *     body: the test's text
 *     headLines: how many comment lines above the test the text starts with
 *
 *     helpers: names of functions in the same file that assert; a call to one counts as an assertion
 *
 * Returns:
 *     the fault in words, or null
 */
function hasWeakBody(body, headLines = 0, helpers = null) {
	const raw = String(body || '').replace(/\r\n/g, '\n').split('\n').slice(headLines);
	const masked = codeLines(raw).join('\n');
	const text = raw.join('\n');
	const [from, to] = bodyRange(masked);
	const inner = masked.slice(from, to);
	const viaHelper = helpers && helpers.size ? new RegExp(`(?<![\\w$.])(?:${[...helpers].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*\\(`) : null;
	if (!ASSERT_CALL.test(inner) && !(viaHelper && viaHelper.test(inner))) return 'no assertion in its body';
	if (viaHelper && viaHelper.test(inner)) return null;
	const stmts = [];
	let start = 0;
	for (let i = 0; i <= inner.length; i++) {
		if (i < inner.length && inner[i] !== ';' && inner[i] !== '\n') continue;
		if (ASSERT_CALL.test(inner.slice(start, i))) stmts.push(stripComments(text.slice(from + start, from + i)).replace(/\s+/g, ' ').trim());
		start = i + 1;
	}
	return stmts.length && stmts.every((s) => TAUTOLOGY.test(s)) ? 'its only assertions cannot fail' : null;
}

// Where a definition's body ends in masked code: the } that closes its block, or the ; or line end that closes a
// one-expression arrow.
function definitionEnd(code, from, arrow = false) {
	let depth = 0;
	let block = false;
	for (let i = from; i < code.length; i++) {
		const c = code[i];
		if (c === '=' && code[i + 1] === '>' && depth === 0) { arrow = true; i++; continue; }
		if ('([{'.includes(c)) { if (c === '{' && depth === 0) block = true; depth++; continue; }
		if (')]}'.includes(c)) { depth--; if (depth === 0 && block && c === '}') return i + 1; continue; }
		if (depth === 0 && !block && arrow && (c === ';' || c === '\n') && code.slice(from, i).trim()) return i;
	}
	return code.length;
}

// The functions in a file that assert, directly or through another such function: a test that calls one asserts.
function assertHelpers(src) {
	const code = codeLines(String(src).split('\n')).join('\n');
	const defs = [...code.matchAll(/(?:\bfunction\s+([\w$]+)\s*\(|\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*=>|[\w$]+\s*=>))/g)]
		.map((m) => ({ name: m[1] || m[2], body: code.slice(m.index, definitionEnd(code, m.index + m[0].length - (m[0].endsWith('(') ? 1 : 0), m[0].endsWith('=>'))) }));
	// A helper whose only assertions are tautologies cannot fail, so a call to it is no assertion.
	const realAssert = (body) => body.split(/[;\n]/).some((s) => {
		const m = ASSERT_CALL.exec(s);
		return m && !TAUTOLOGY.test(s.slice(m.index).replace(/\s+/g, ' ').replace(/[\s}]+$/, '').trim());
	});
	const found = new Set();
	for (let pass = 0; pass < 3; pass++) {
		const via = found.size ? new RegExp(`(?<![\\w$.])(?:${[...found].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*\\(`) : null;
		for (const d of defs) if (!found.has(d.name) && (realAssert(d.body) || (via && via.test(d.body)))) found.add(d.name);
	}
	return found;
}

// #116 C3 (NG #109): write-time test-skip guards. jsSkipFaults is the one home of the JS/TS skip reading (R43); the
// legacy dot and bracket forms always hold, the extended forms (option objects, runtime t.skip(), xit/fit, aliases,
// namespaces, destructuring, var-spread, test.fails, optional chaining) run in shadow mode until the soak clears.
const SKIP_CALLEES = 'describe|suite|it|test|specify';
const SKIP_MODS = 'skip|only|todo|fails|skipIf|runIf';
const SKIP_RUNTIME = 't|ctx|context|tc|this';
const SKIP_MODULES = '(?:node:test|vitest|bun:test|@jest\\/globals|mocha)';
// A skip condition that names only the platform runs the same on every CI machine of that platform and needs no reason.
// A version, CI, environment or short-mode condition, or an always-false cfg, hides the test on CI and needs one.
const PLATFORM_COND = /process\.platform|os\.platform\(\)|os\.type\(\)|sys\.platform|\bos\.name\b|platform\.system\(\)|runtime\.GOOS|runtime\.GOARCH|target_os|target_family|target_arch/;
const RUST_PLATFORM_COND = /\bwindows\b|\bunix\b/;
const HIDING_COND = /version_info|\bCI\b|GITHUB|environ|getenv|Getenv|process\.env|\bany\s*\(\s*\)|Short\s*\(\)|\bnot\s*\(\s*all\s*\(\s*\)\s*\)/;
// A boolean OR, a literal true, or an any( ) of several platforms makes the skip run on more than one platform.
const WIDENING_COND = /\|\||\bor\b|\b(?:true|True)\b|\bany\s*\(/;

// A condition with its comments and string contents blanked to spaces, so a word in a comment or a string names nothing.
function blankCond(text) {
	const src = String(text);
	let out = '';
	for (let k = 0; k < src.length;) {
		const c = src[k];
		if (c === '/' && src[k + 1] === '/') { const e = src.indexOf('\n', k); out += ' '.repeat((e < 0 ? src.length : e) - k); k = e < 0 ? src.length : e; continue; }
		if (c === '/' && src[k + 1] === '*') { const e = src.indexOf('*/', k + 2); const stop = e < 0 ? src.length : e + 2; out += ' '.repeat(stop - k); k = stop; continue; }
		if (c === '#' && src[k + 1] !== '[') { const e = src.indexOf('\n', k); out += ' '.repeat((e < 0 ? src.length : e) - k); k = e < 0 ? src.length : e; continue; }
		if (c === '"' || c === "'" || c === '`') {
			out += c; k++;
			while (k < src.length && src[k] !== c) { if (src[k] === '\\') { out += ' '; k++; } out += src[k] === '\n' ? '\n' : ' '; k++; }
			if (k < src.length) { out += c; k++; }
			continue;
		}
		out += c; k++;
	}
	return out;
}

// True when the skip condition names only the platform: read from the comment- and string-blanked condition alone. A bare
// windows or unix counts only inside a Rust cfg attribute (rust = true).
const platformOnly = (text, rust = false) => {
	const cond = blankCond(text);
	if (!(PLATFORM_COND.test(cond) || (rust && RUST_PLATFORM_COND.test(cond)))) return false;
	return !HIDING_COND.test(cond) && !WIDENING_COND.test(cond);
};

// A skip-reason line directly above line i (comment lines in a row) or, for the other languages, on the line itself.
function skipReasoned(lines, i, mark, trailing) {
	if (trailing && new RegExp(`${mark} skip-reason:`).test(lines[i])) return true;
	const head = new RegExp(`^\\s*${mark}`);
	for (let j = i - 1; j >= 0 && head.test(lines[j]); j--) if (new RegExp(`${mark} skip-reason:`).test(lines[j])) return true;
	return false;
}

// The text of the object, call or array opened at code[open], through its closer; code has strings blanked.
function spanEnd(code, open) {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if ('([{'.includes(code[i])) depth++;
		else if (')]}'.includes(code[i]) && --depth === 0) return i + 1;
	}
	return code.length;
}

// The entries of an object literal (inner text) split at its own commas, read from the raw text.
function objectEntries(code, raw, open, end) {
	const out = [];
	let depth = 0;
	let from = open + 1;
	for (let i = open + 1; i < end - 1; i++) {
		if ('([{'.includes(code[i])) depth++;
		else if (')]}'.includes(code[i])) depth--;
		else if (code[i] === ',' && depth === 0) { out.push(raw.slice(from, i).trim()); from = i + 1; }
	}
	out.push(raw.slice(from, end - 1).trim());
	return out.filter(Boolean);
}

// An option entry that skips, marks todo or focuses (skip: true, 'only': 1, ['todo']: 'x', a shorthand); false, 0, null
// and undefined switch it off. varNames are objects named earlier that carry such an entry, so a spread of one counts.
function skipEntry(entry, varNames) {
	const spread = /^\.\.\.\s*([\w$]+)\s*$/.exec(entry);
	if (spread) return varNames.has(spread[1]);
	const m = /^(?:(['"`])(skip|todo|only)\1|\[\s*(['"`])(skip|todo|only)\3\s*\]|(skip|todo|only))\s*(?::\s*([\s\S]*))?$/.exec(entry);
	if (!m) return false;
	const value = m[6];
	if (value === undefined) return true;
	const v = value.trim();
	return !/^(?:false|0|null|undefined)$/.test(v) && !(/^(?:process\.platform|os\.platform\(\))/.test(v) && platformOnly(v));
}

/**
 * The skip faults of a JS or TS test file: a skipped, only or todo test with no skip-reason comment above it. The
 * legacy forms (describe, suite, it or test with .skip, .only, .todo or a bracket name) always count; with
 * opts.extended the wider forms (option objects, runtime t.skip(), xit, xtest, fit, aliases, namespaces, destructuring,
 * skip.each, skipIf, var-spread, optional chaining, test.fails, chained modifiers) count too, as tier 'extended'.
 *
 * Args:
 *     src: the file's text
 *     opts: { extended: boolean, only: 'legacy' | 'extended' }
 *
 * Returns:
 *     [key, message, tier] for each fault; the key names the line, so an edit is judged on the faults it adds
 */
function jsSkipFaults(src, opts = {}) {
	const lines = String(src).split('\n');
	const code = codeLines(lines);
	const out = [];
	const seen = new Set();
	const add = (i, tier, what) => {
		if (seen.has(i)) return;
		seen.add(i);
		if (skipReasoned(lines, i, '//', false)) return;
		out.push([`skip:${lines[i].trim()}`, `line ${i + 1}: ${what}`, tier]);
	};
	const joined = code.join('\n');
	const raw = lines.join('\n');
	const starts = [];
	let at = 0;
	for (const l of lines) { starts.push(at); at += l.length + 1; }
	const lineOf = (off) => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; } return lo; };
	// The legacy forms are read across lines on the joined code, so test\n.skip('a') and test\n['skip']('a') count too.
	const legacyWhat = 'a skipped, only or todo test with no skip-reason line';
	for (const m of joined.matchAll(/(?<![\w$.])(?:describe|suite|it|test)\s*\.\s*(?:skip|only|todo)\s*\(/g)) add(lineOf(m.index), 'legacy', legacyWhat);
	for (const m of joined.matchAll(/(?<![\w$.])(?:describe|suite|it|test)\s*\[/g)) {
		if (/^(?:describe|suite|it|test)\s*\[\s*(['"`])(?:skip|only|todo)\1\s*\]\s*\(/.test(raw.slice(m.index, m.index + 200))) add(lineOf(m.index), 'legacy', legacyWhat);
	}
	if (!opts.extended) return out;
	const what = 'a skipped, only, todo, focused or expected-fail test with no skip-reason line';
	// Names the file binds to the test functions: const t2 = test, import * as nt from 'node:test', require('node:test').
	const bases = new Set(SKIP_CALLEES.split('|'));
	const bindRe = new RegExp(`(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:(?:${SKIP_CALLEES})\\b\\s*;?\\s*$|require\\s*\\(\\s*['"\`]${SKIP_MODULES}['"\`]\\s*\\))`);
	const nsRe = new RegExp(`import\\s*\\*\\s*as\\s+([\\w$]+)\\s+from\\s*['"\`]${SKIP_MODULES}['"\`]`);
	// import test, { it as t } from 'node:test' and const { test: t } = require('node:test') bind a default or renamed name.
	const bindClause = (clause, isImport) => {
		const brace = /\{([^}]*)\}/.exec(clause);
		const head = brace ? clause.slice(0, brace.index) : clause;
		const dflt = /^\s*([\w$]+)\s*,?\s*$/.exec(head);
		if (dflt && isImport) bases.add(dflt[1]);
		if (brace) {
			for (const part of brace[1].split(',')) {
				const [orig, alias] = part.split(isImport ? /\s+as\s+/ : /\s*:\s*/).map((x) => x.trim());
				if (orig && alias && SKIP_CALLEES.split('|').includes(orig) && /^[\w$]+$/.test(alias)) bases.add(alias);
			}
		}
	};
	const importRe = new RegExp(`\\bimport\\s+([^'"\`;]*?)\\s*from\\s*['"\`]${SKIP_MODULES}['"\`]`, 'g');
	for (const m of raw.matchAll(importRe)) {
		const ln = lineOf(m.index);
		if (code[ln][m.index - starts[ln]] === 'i') bindClause(m[1].replace(/\*\s*as\s+[\w$]+/, ''), true);
	}
	const requireRe = new RegExp(`(?:const|let|var)\\s*(\\{[^}]*\\})\\s*=\\s*(?:await\\s+)?(?:require|import)\\s*\\(\\s*['"\`]${SKIP_MODULES}['"\`]\\s*\\)`, 'g');
	for (const m of raw.matchAll(requireRe)) bindClause(m[1], false);
	for (let pass = 0; pass < 2; pass++) {
		code.forEach((l, i) => {
			const b = bindRe.exec(l) ? bindRe.exec(lines[i]) : null;
			const n = /\bimport\b/.test(l) ? nsRe.exec(lines[i]) : null;
			const alias = /(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*;?\s*$/.exec(l);
			if (b) bases.add(b[1]);
			if (n) bases.add(n[1]);
			if (alias && bases.has(alias[2])) bases.add(alias[1]);
		});
	}
	const B = [...bases].map((n) => n.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|');
	// Each call of a test function with its argument spans, read once: the option objects and the callback's own parameter.
	const callRe = new RegExp(`(?<![\\w$.])(?:${B})(?:\\s*\\??\\.\\s*[\\w$]+)*\\s*\\(`, 'g');
	const calls = [];
	for (const m of joined.matchAll(callRe)) {
		const open = m.index + m[0].length - 1;
		const end = spanEnd(joined, open);
		let depth = 0;
		let from = open + 1;
		const args = [];
		for (let i = open + 1; i < end - 1; i++) {
			if ('([{'.includes(joined[i])) depth++;
			else if (')]}'.includes(joined[i])) depth--;
			else if (joined[i] === ',' && depth === 0) { args.push([from, i]); from = i + 1; }
		}
		args.push([from, end - 1]);
		calls.push({ index: m.index, open, args });
	}
	// The name a test's own callback gives its context, test('a', (ctx2) => { ctx2.skip(); }), is a runtime handle too.
	const runtimeNames = new Set(SKIP_RUNTIME.split('|'));
	for (const c of calls) {
		for (const [a, z] of c.args) {
			const p = /^\s*(?:async\s*)?(?:function\b[^(]*)?\(\s*([\w$]+)\s*[,)=]|^\s*(?:async\s+)?([\w$]+)\s*=>/.exec(joined.slice(a, z));
			const name = p && (p[1] || p[2]);
			if (name && !/^(?:async|function)$/.test(name)) runtimeNames.add(name);
		}
	}
	const RT = [...runtimeNames].map((n) => n.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|');
	const dotRe = new RegExp(`(?<![\\w$.])(?:${B})(?:\\s*\\??\\.\\s*[\\w$]+)*?\\s*\\??\\.\\s*(${SKIP_MODS})\\b(?=\\s*(?:[(\`;,)]|\\.each\\b|$))`, 'g');
	const runtimeRe = new RegExp(`(?<![\\w$.])(?:${RT})\\s*\\??\\.\\s*(?:skip|todo)\\s*\\(`);
	const brRe = /\[\s*(['"`])(?:skip|only|todo|fails|skipIf|runIf)\1\s*\]/g;
	const leftRe = new RegExp(`(?<![\\w$.])(?:${B}|${RT})(?:\\s*\\??\\.\\s*[\\w$]+|\\s*\\??\\.?\\s*\\[\\s*(['"\`])[\\w$]+\\1\\s*\\])*\\s*\\??\\.?\\s*$`);
	const markedRe = /(?<![\w$.])(?:xit|xtest|xdescribe|xspecify|fit|fdescribe)\s*\(/;
	// The text of the first argument of the call opened at joined[open], read from the raw text.
	const firstArg = (open) => {
		const body = raw.slice(open + 1, spanEnd(joined, open) - 1);
		let depth = 0;
		for (let k = 0; k < body.length; k++) {
			if ('([{'.includes(body[k])) depth++;
			else if (')]}'.includes(body[k])) depth--;
			else if (body[k] === ',' && depth === 0) return body.slice(0, k);
		}
		return body;
	};
	// The dot forms, read across lines on the joined code: test\n.skip('a') and test.concurrent\n.skip('a').
	for (const d of joined.matchAll(dotRe)) {
		// A skipIf or runIf given only a platform runs the same on every CI machine of that platform.
		let platform = false;
		if (d[1] === 'skipIf' || d[1] === 'runIf') {
			const open = /^\s*\(/.exec(joined.slice(d.index + d[0].length));
			if (open) platform = platformOnly(firstArg(d.index + d[0].length + open[0].length - 1));
		}
		if (!platform) add(lineOf(d.index), 'extended', what);
	}
	// The bracket forms: the name sits in a string, so it is read from the raw text and the "[" must be code, not text in a string.
	for (const m of raw.matchAll(brRe)) {
		if (joined[m.index] === '[' && leftRe.test(joined.slice(Math.max(0, m.index - 300), m.index))) add(lineOf(m.index), 'extended', what);
	}
	code.forEach((l, i) => {
		if (runtimeRe.test(l)) { add(i, 'extended', what); return; }
		const x = markedRe.exec(l);
		if (x && new RegExp(`${x[0].replace(/\(/, '\\(')}\\s*['"\`]`).test(lines[i].slice(x.index))) { add(i, 'extended', what); return; }
		// A destructured or imported skip: const { skip } = test, import { only } from 'node:test'.
		if (/^\s*(?:const|let|var|import)\b/.test(l)) {
			const dm = new RegExp(`\\{([^}]*)\\}\\s*(?:=\\s*(?:(?:${B})\\b|require\\s*\\(\\s*['"\`]${SKIP_MODULES}['"\`])|from\\s*['"\`]${SKIP_MODULES}['"\`])`).exec(lines[i]);
			if (dm && /\b(?:skip|only|todo|fails|skipIf|runIf)\b/.test(dm[1])) add(i, 'extended', what);
		}
	});
	// Option objects: objects named earlier that skip, then each call's own object argument.
	const varNames = new Set();
	for (const m of joined.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*\{/g)) {
		const open = m.index + m[0].length - 1;
		const end = spanEnd(joined, open);
		if (objectEntries(joined, raw, open, end).some((e) => skipEntry(e, varNames))) varNames.add(m[1]);
	}
	for (const m of calls) {
		const { open, args } = m;
		for (const [a, z] of args) {
			const text = raw.slice(a, z).trim();
			const lead = a + (raw.slice(a, z).length - raw.slice(a, z).trimStart().length);
			const spreadVar = /^\.\.\.\s*([\w$]+)$/.exec(text);
			const flagged = (joined[lead] === '{' && skipEntries(joined, raw, lead, varNames)) || (/^[\w$]+$/.test(text) && varNames.has(text) && a > open + 1) || (spreadVar && varNames.has(spreadVar[1]));
			if (flagged) { add(lineOf(m.index), 'extended', what); break; }
		}
	}
	return out;
}

const skipEntries = (joined, raw, open, varNames) => objectEntries(joined, raw, open, spanEnd(joined, open)).some((e) => skipEntry(e, varNames));

// The folders and names that hold data, not tests, for the other languages.
const DATA_DIRS = new Set(['fixtures', 'fixture', 'testdata', '__snapshots__', 'snapshots', 'vendor', 'node_modules']);

// couldBeNonJsTest: a path whose language the write-time skip guard reads (.py, .go, .rs).
const couldBeNonJsTest = (rel) => /\.(?:py|go|rs)$/i.test(String(rel || ''));

/**
 * The language of a non-JS test file, or null for a file the guard leaves alone (a fixture, a data folder, a source
 * file that holds no tests).
 *
 * Args:
 *     rel: the path from the repo root
 *     text: the file's text, read for Rust unit tests that sit in a source file
 *
 * Returns:
 *     'py', 'go', 'rs' or null
 */
function nonJsTestKind(rel, text = '') {
	const parts = String(rel || '').toLowerCase().split(/[\\/]/);
	const base = parts[parts.length - 1] || '';
	const dirs = parts.slice(0, -1);
	if (dirs.some((d) => DATA_DIRS.has(d))) return null;
	const inTests = dirs.some((d) => TEST_DIRS.has(d));
	if (/\.go$/.test(base)) return /_test\.go$/.test(base) ? 'go' : null;
	if (/\.py$/.test(base)) return inTests || /^test_.*\.py$|_test\.py$|^conftest\.py$|^tests?\.py$/.test(base) ? 'py' : null;
	if (/\.rs$/.test(base)) return inTests || /#\[\s*(?:test|ignore)\b|#\[\s*cfg\s*\(\s*(?:all\s*\(\s*)?test\b/.test(String(text)) ? 'rs' : null;
	return null;
}

// Python code with its comments and string contents blanked to spaces (same length); triple quotes run over lines.
function pyCodeLines(lines) {
	let tri = '';
	return lines.map((line) => {
		let out = '';
		let k = 0;
		while (k < line.length) {
			if (tri) {
				const end = line.indexOf(tri, k);
				if (end < 0) { out += ' '.repeat(line.length - k); k = line.length; } else { out += ' '.repeat(end + 3 - k); k = end + 3; tri = ''; }
				continue;
			}
			const c = line[k];
			if (c === '#') { out += ' '.repeat(line.length - k); break; }
			if (c === '"' || c === "'") {
				if (line.startsWith(c.repeat(3), k)) { tri = c.repeat(3); out += '   '; k += 3; continue; }
				out += c; k++;
				while (k < line.length && line[k] !== c) { if (line[k] === '\\') { out += ' '; k++; } out += ' '; k++; }
				if (k < line.length) { out += c; k++; }
				continue;
			}
			out += c; k++;
		}
		return out.slice(0, line.length).padEnd(line.length, ' ');
	});
}

// Go and Rust code with comments and string contents blanked to spaces (same length); Go raw strings run over lines.
function cCodeLines(lines, raws) {
	let block = false;
	let rawStr = false;
	return lines.map((line) => {
		let out = '';
		let k = 0;
		while (k < line.length) {
			const c = line[k];
			if (block) { if (c === '*' && line[k + 1] === '/') { block = false; out += '  '; k += 2; } else { out += ' '; k++; } continue; }
			if (rawStr) { if (c === '`') { rawStr = false; out += '`'; } else out += ' '; k++; continue; }
			if (c === '/' && line[k + 1] === '/') { out += ' '.repeat(line.length - k); break; }
			if (c === '/' && line[k + 1] === '*') { block = true; out += '  '; k += 2; continue; }
			if (raws && c === '`') { rawStr = true; out += '`'; k++; continue; }
			// A rune or char literal ('"', '\n', 'x') holds one character: its quote must not open a string.
			if (c === "'") {
				const lit = /^'(?:\\(?:u\{[^}]*\}|x[0-9a-fA-F]{2}|[0-7]{3}|.)|[^\\'])'/.exec(line.slice(k));
				if (lit) { out += `'${' '.repeat(lit[0].length - 2)}'`; k += lit[0].length; continue; }
			}
			if (c === '"') {
				out += c; k++;
				while (k < line.length && line[k] !== '"') { if (line[k] === '\\') { out += ' '; k++; } out += ' '; k++; }
				if (k < line.length) { out += c; k++; }
				continue;
			}
			out += c; k++;
		}
		return out.slice(0, line.length).padEnd(line.length, ' ');
	});
}

// True when the line, or the if line right above it, makes the skip depend on the platform alone; read from the code with
// its comments and strings blanked, so a word in a comment or a string guards nothing.
function platformGuarded(code, i) {
	if (platformOnly(code[i])) return true;
	for (let j = i - 1; j >= 0 && j >= i - 2; j--) {
		if (!code[j].trim()) continue;
		return /^\s*(?:el)?if\b/.test(code[j]) && platformOnly(code[j]);
	}
	return false;
}

// The text between the parenthesis opened at code[open] and its closer, split at its own top-level commas.
function callArgs(code, open) {
	const end = spanEnd(code, open);
	const args = [];
	let depth = 0;
	let from = open + 1;
	for (let k = open + 1; k < end - 1; k++) {
		if ('([{'.includes(code[k])) depth++;
		else if (')]}'.includes(code[k])) depth--;
		else if (code[k] === ',' && depth === 0) { args.push(code.slice(from, k)); from = k + 1; }
	}
	args.push(code.slice(from, end - 1));
	return args.map((a) => a.trim()).filter(Boolean);
}

// The skip faults of a Python, Go or Rust test file, as [key, message] with the key naming the line. A fault is kept per
// line, so a second skip with the same text as the first is a fault of its own and the edit diff counts it.
function nonJsSkipFaults(kind, src) {
	const lines = String(src).split('\n').map((l) => l.replace(/\r$/, ''));
	const out = [];
	const seen = new Set();
	const codeOf = kind === 'py' ? pyCodeLines(lines) : cCodeLines(lines, kind === 'go');
	const hit = (i, what, mark, platformExempt) => {
		if (seen.has(i)) return;
		if (skipReasoned(lines, i, mark, true)) return;
		if (platformExempt && platformGuarded(codeOf, i)) return;
		seen.add(i);
		out.push([`skip:${lines[i].trim()}`, `line ${i + 1}: ${what} with no skip-reason line`]);
	};
	const joinedCode = codeOf.join('\n');
	const starts = [];
	let at = 0;
	for (const l of lines) { starts.push(at); at += l.length + 1; }
	const lineOf = (off) => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; } return lo; };
	if (kind === 'py') {
		// Names pytest and unittest are bound to: from pytest import skip as s, mark as m; import pytest as pt. The original
		// name decides what an alias is, so an alias of skip is still a skip.
		const fnNames = new Set();
		const markNames = new Set();
		const modNames = new Set(['pytest']);
		const unitNames = new Set(['unittest']);
		const plainFrom = new Set();
		// Python statements end at a line break or a semicolon (the code is read with strings and comments blanked), so each
		// import is read alone; a name is a Unicode identifier and is escaped before it joins a pattern.
		// A backslash line continuation joins its two lines first, so an import split across them is still one statement.
		const importCode = joinedCode.replace(/\\[ \t]*\r?\n/g, ' ').replace(/;/g, '\n');
		// Past a Unicode alias a plain \b sees no edge, so the end of a name is the end of the identifier characters.
		const NAME_END = '(?![\\p{L}\\p{Mn}\\p{Mc}\\p{Nd}\\p{Pc}_])';
		const IDENT = /^[\p{L}\p{Nl}_][\p{L}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]*$/u;
		const esc = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
		// The modules that define them count too: unittest.case and _pytest.outcomes.
		for (const m of importCode.matchAll(/\bfrom\s+(_pytest\.outcomes|pytest|unittest(?:\.case)?)\s+import\s+(\([^)]*\)|[^\n]+)/g)) {
			for (const part of m[2].replace(/[()]/g, ' ').split(',')) {
				const [orig, alias] = part.trim().split(/\s+as\s+/);
				if (!orig) continue;
				const name = alias || orig;
				if (!IDENT.test(name) || !IDENT.test(orig)) continue;
				if (/pytest/.test(m[1])) {
					if (orig === 'skip' || orig === 'xfail') fnNames.add(name);
					else if (orig === 'mark') markNames.add(name);
				} else if (/^(?:skip|skipIf|skipUnless|SkipTest)$/.test(orig)) plainFrom.add(`${orig}:${name}`);
			}
		}
		for (const m of importCode.matchAll(/^\s*import\s+([^\n]+)$/gm)) {
			for (const part of m[1].split(',')) {
				const [orig, alias] = part.trim().split(/\s+as\s+/);
				if (alias !== undefined && !IDENT.test(alias)) continue;
				if (orig === 'pytest' || orig === '_pytest.outcomes') modNames.add(alias || orig);
				if (orig === 'unittest' || orig === 'unittest.case') unitNames.add(alias || orig);
			}
		}
		const MODS = [...modNames].map(esc).join('|');
		const UNIT = [...unitNames].map(esc).join('|');
		const MARKS = ['\\.\\s*mark', ...(markNames.size ? [`(?<![\\w$.])(?:${[...markNames].map(esc).join('|')})`] : [])].join('|');
		const FNS = [...fnNames].map(esc).join('|');
		// The conditional marks: the condition is the first argument (or condition=), read across lines, never the reason.
		const condOf = (open) => {
			const args = open === null ? [] : callArgs(joinedCode, open);
			const named = args.find((a) => /^condition\s*=(?!=)/.test(a));
			if (named) return named.replace(/^condition\s*=/, '');
			return args.find((a) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(a)) || '';
		};
		const markRe = new RegExp(`(?:${MARKS})\\s*\\.\\s*(skip|skipif|xfail)\\b(\\s*\\()?`, 'g');
		for (const m of joinedCode.matchAll(markRe)) {
			const i = lineOf(m.index);
			if (m[1] !== 'skip') {
				const open = m[2] ? m.index + m[0].length - 1 : null;
				const cond = condOf(open);
				if (cond && platformOnly(cond)) continue;
			}
			hit(i, `a skipped or expected-fail test (${m[1]})`, '#', false);
		}
		const callRe = new RegExp(`(?<![\\w$.])(?:${MODS})\\s*\\.\\s*(?:skip|xfail)\\b${FNS ? `|(?<![\\w$.])(?:${FNS})\\s*\\(` : ''}`, 'g');
		for (const m of joinedCode.matchAll(callRe)) hit(lineOf(m.index), 'a runtime skip or xfail (pytest.skip, pytest.skip.Exception, pytest.xfail)', '#', true);
		// unittest: @unittest.skip, @unittest.skipIf(cond, why), self.skipTest(), raise unittest.SkipTest.
		const plain = [...plainFrom].map((e) => e.split(':')[1]);
		const unitRe = new RegExp(`(?<![\\w$.])(?:${UNIT})\\s*\\.\\s*(skip|skipIf|skipUnless)\\b(\\s*\\()?${plain.length ? `|(?<![\\w$.])(${plain.map(esc).join('|')})${NAME_END}(\\s*\\()?` : ''}`, 'gu');
		for (const m of joinedCode.matchAll(unitRe)) {
			let kindName = m[1];
			let paren = m[2];
			if (!kindName && m[3]) { kindName = [...plainFrom].map((e) => e.split(':')).find(([, n]) => n === m[3])[0]; paren = m[4]; }
			if (!/^(?:skip|skipIf|skipUnless)$/.test(kindName)) continue;
			if (kindName !== 'skip') {
				const open = paren ? m.index + m[0].length - 1 : null;
				const cond = open === null ? '' : (callArgs(joinedCode, open)[0] || '');
				if (cond && platformOnly(cond)) continue;
			}
			hit(lineOf(m.index), `a skipped unittest (${kindName})`, '#', false);
		}
		// SkipTest is raised by its name or by the alias it was imported as.
		const skipTests = ['SkipTest', ...[...plainFrom].map((e) => e.split(':')).filter(([o]) => o === 'SkipTest').map(([, n]) => n)];
		const raiseRe = new RegExp(`(?<![\\w$])self\\s*\\.\\s*skipTest\\s*\\(|\\braise\\s+(?:[\\p{L}\\p{Nl}\\p{Mn}\\p{Mc}\\p{Nd}\\p{Pc}_$]+\\s*\\.\\s*)*(?:${skipTests.map(esc).join('|')})${NAME_END}`, 'gu');
		for (const m of joinedCode.matchAll(raiseRe)) hit(lineOf(m.index), 'a runtime unittest skip (self.skipTest, SkipTest)', '#', true);
	} else if (kind === 'go') {
		const code = codeOf;
		const names = new Set(['t', 'b', 'tb', 'f']);
		for (const l of code) for (const m of l.matchAll(/\b([A-Za-z_]\w*)\s+\*?testing\.(?:T|B|F|TB)\b/g)) names.add(m[1]);
		const re = new RegExp(`(?<![\\w$.])(?:${[...names].join('|')})\\s*\\.\\s*(?:Skip|Skipf|SkipNow)\\s*\\(`);
		code.forEach((l, i) => { if (re.test(l)) hit(i, 'a skipped Go test (t.Skip, tb.Skip on testing.TB)', '//', true); });
		// A file built only with the ignore tag never compiles in a normal run, so none of its tests run.
		lines.forEach((l, i) => {
			const tag = /^\s*\/\/\s*(?:go:build|\+build)\s+(.*)$/.exec(l);
			if (tag && /(?<![!\w])ignore\b/.test(tag[1].replace(/\/\/.*$/, ''))) hit(i, 'a Go file left out of the build (//go:build ignore)', '//', false);
		});
	} else if (kind === 'rs') {
		// Attributes are read across lines: #[cfg_attr(\n  windows,\n  ignore\n)] is one attribute.
		for (const m of joinedCode.matchAll(/#!?\[\s*(cfg_attr|cfg|ignore)\b/g)) {
			const i = lineOf(m.index);
			const open = joinedCode.indexOf('[', m.index);
			const end = spanEnd(joinedCode, open);
			const body = joinedCode.slice(open + 1, end - 1);
			if (m[1] === 'ignore') { hit(i, 'an ignored Rust test (#[ignore])', '//', false); continue; }
			const paren = body.indexOf('(');
			if (paren < 0) continue;
			const args = callArgs(body, paren);
			if (m[1] === 'cfg_attr') {
				const rest = args.slice(1);
				if (rest.some((a) => /^ignore\b/.test(a)) && !platformOnly(args[0] || '', true)) hit(i, 'an ignored Rust test (cfg_attr ignore)', '//', false);
			} else if (/\bany\s*\(\s*\)|\bnot\s*\(\s*all\s*\(\s*\)\s*\)|\bfalse\b/.test(args.join(','))) {
				hit(i, 'a Rust test compiled out by an always-false cfg (cfg(false), cfg(all(test, any())))', '//', false);
			}
		}
	}
	return out;
}

/**
 * The write-time skip contract for a Python, Go or Rust test file: only the skips an edit adds are judged, so a skip
 * already in the file never holds an unrelated edit. A platform-only skip passes; a version, CI or environment skip
 * (sys.version_info < (3, 99)), an always-false cfg and every other skip needs a skip-reason comment.
 *
 * Args:
 *     text: the file's text after the write
 *     opts: { file, oldText }
 *
 * Returns:
 *     { ok, faults, kind } where kind is 'py', 'go', 'rs' or null (a file the guard leaves alone)
 */
function lintNonJs(text, opts = {}) {
	const src = String(text || '').replace(/\r\n/g, '\n');
	const kind = nonJsTestKind(opts.file, src);
	if (!kind) return { ok: true, faults: [], kind: null };
	const had = new Map();
	if (typeof opts.oldText === 'string') for (const [key] of nonJsSkipFaults(kind, opts.oldText.replace(/\r\n/g, '\n'))) had.set(key, (had.get(key) || 0) + 1);
	const faults = [];
	for (const [key, msg] of nonJsSkipFaults(kind, src)) {
		const n = had.get(key) || 0;
		if (n > 0) { had.set(key, n - 1); continue; }
		faults.push(msg);
	}
	return { ok: faults.length === 0, faults, kind };
}

// File-level faults, each with a key so an edit is judged only on the faults it adds.
function fileFaults(src) {
	const lines = src.split('\n');
	const code = codeLines(lines);
	const faults = [];
	if (lines.some((l) => /[^\t\x20-\x7e]/.test(l.replace(/\r$/, '')))) faults.push(['non-ascii', 'non-ASCII characters in a test file']);
	for (const [key, msg] of jsSkipFaults(src)) faults.push([key, msg]);
	// A raw temp folder outside comments (rule:test-integrity): tests make temp folders through kit-temp.cjs.
	// A bracket call (fs['mkdtempSync']) is the same call: it counts when its "[" is code, not text in a string.
	const bracketTemp = lines.some((l, i) => [...l.matchAll(/\[\s*(['"`])(?:mkdtempSync|mkdtemp|tmpdir)\1\s*\]\s*\(/g)].some((m) => code[i][m.index] === '['));
	// The helper counts when the code uses its name or a string names its file; a string that merely says kitTemp does not.
	const helper = /\bkit_?temp\b/i.test(code.join('\n')) || /(['"`])(?:[^'"`\n]*\/kit-temp(?:\.[cm]?js)?|kit-temp\.[cm]?js)\1/i.test(stripComments(src));
	if ((bracketTemp || /(?:\btmpdir|\b(?:mkdtempSync|mkdtemp))\s*\(/.test(code.join('\n'))) && !helper) faults.push(['raw-temp', 'a raw temp folder: use kit-temp.cjs']);
	for (const name of tests(src).twice) faults.push([`dup:${name}`, `two tests named ${name}`]);
	return faults;
}

/**
 * The test contract for one test file's text: file faults (skips with no reason, raw temp folders, non-ASCII, a name
 * used twice) and, for each test, its why line and a body that can fail (a call to a function in the file that
 * asserts counts). With oldText (an edit) only
 * the faults the edit adds and the tests it adds or changes are judged, so a fault already in the file never holds an
 * unrelated edit.
 *
 * Args:
 *     text: the file's text after the write
 *     opts: { file, oldText, onlyNames, knownRules }
 *
 * Returns:
 *     { ok, faults, count, kinds }
 */
function lint(text, opts = {}) {
	const src = String(text || '').replace(/\r\n/g, '\n');
	const old = typeof opts.oldText === 'string' ? opts.oldText.replace(/\r\n/g, '\n') : null;
	const had = new Map();
	if (old !== null) for (const [key] of fileFaults(old)) had.set(key, (had.get(key) || 0) + 1);
	const faults = [];
	// A helper under tests/ may build the temp folder the kit-temp rule asks for; only a test file itself is held to it.
	const helperFile = opts.file && !/\.(?:test|spec)\.[^/\\]+$/i.test(String(opts.file));
	for (const [key, msg] of fileFaults(src)) {
		if (helperFile && key === 'raw-temp') continue;
		const n = had.get(key) || 0;
		if (n > 0) { had.set(key, n - 1); continue; }
		faults.push(msg);
	}
	const parsed = tests(src);
	const before = old !== null ? tests(old) : null;
	const only = opts.onlyNames ? new Set(opts.onlyNames) : null;
	const kinds = {};
	const helpers = assertHelpers(src);
	for (const [name, body] of parsed) {
		const head = headOf(body);
		kinds[name] = kindFor(head, body, opts.file);
		if (only ? !only.has(name) : before && before.get(name) === body) continue;
		const wf = whyFault(body, opts.knownRules || null);
		if (wf) faults.push(`${name}: ${wf}`);
		const weak = hasWeakBody(body, head ? head.split('\n').length : 0, helpers);
		if (weak) faults.push(`${name}: ${weak}`);
	}
	return { ok: faults.length === 0, faults, count: parsed.size, kinds };
}

// Relative import paths written from the repo root, createRequire(import.meta.url) as one token, comments out and
// whitespace outside quotes collapsed, so a moved test reads the same from its new folder.
function normImports(code, file) {
	const dir = String(file || '').replace(/\\/g, '/').split('/').slice(0, -1);
	const res = (p) => {
		const out = [...dir];
		for (const s of p.split('/')) { if (!s || s === '.') continue; if (s === '..') out.pop(); else out.push(s); }
		return out.join('/');
	};
	const s = stripComments(String(code || '')).replace(/createRequire\s*\(\s*import\.meta\.url\s*\)/g, 'createRequire(META)');
	const resolved = s.replace(/((?:\bfrom|\bimport|\brequire(?:\.resolve)?|\bcreateRequire\(META\))\s*\(?\s*)(['"])(\.{1,2}\/[^'"]*)\2/g, (_, a, q, p) => `${a}${q}${res(p)}${q}`);
	let out = '';
	let q = '';
	let ws = false;
	for (let i = 0; i < resolved.length; i++) {
		const c = resolved[i];
		if (q) { out += c; if (c === '\\' && i + 1 < resolved.length) out += resolved[++i]; else if (c === q) q = ''; continue; }
		if (/\s/.test(c)) { ws = true; continue; }
		if (ws && out) out += ' ';
		ws = false;
		if (c === '"' || c === "'" || c === '`') q = c;
		out += c;
	}
	return out.trim();
}

// The code of a file outside its tests, one normalised line each.
function outside(text, file) {
	let rest = text;
	for (const body of tests(text).values()) rest = rest.split(body).join('');
	return rest.split('\n').map((l) => normImports(l, file)).filter(Boolean);
}

/**
 * The name of the old test that testBody is a move of, or null. A move keeps the test's code (read from each file's
 * folder) and adds no code outside the tests; a pure deletion, where the new text no longer holds the test, is never
 * a move.
 *
 * Args:
 *     oldText, oldFile: the file before
 *     newText, newFile: the file after (the same file or another)
 *     testBody: the moved test's text in newText
 *
 * Returns:
 *     the old test's name, or null
 */
function movedSame(oldText, oldFile, newText, newFile, testBody) {
	const oldLf = String(oldText || '').replace(/\r\n/g, '\n');
	const newLf = String(newText || '').replace(/\r\n/g, '\n');
	const want = normImports(testBody, newFile);
	if (!want) return null;
	const now = tests(newLf);
	const targets = [...now].filter(([, b]) => normImports(b, newFile) === want).map(([n]) => n);
	if (!targets.length) return null;
	const was = new Set(outside(oldLf, oldFile));
	if (!outside(newLf, newFile).every((l) => was.has(l))) return null;
	for (const [name, body] of tests(oldLf)) {
		if (normImports(body, oldFile) !== want) continue;
		if (oldFile === newFile && now.has(name) && targets.every((t) => t === name)) continue;
		return name;
	}
	return null;
}

// The text a write tool leaves in a file, read with LF line ends (a CRLF file edited with an LF old_string still
// matches, as the tool matches it). Null when the edit does not apply, so the tool's own error answers.
function textAfter(tool, given, current) {
	const lf = (s) => String(s).replace(/\r\n/g, '\n');
	if (tool === 'Write') return typeof given.content === 'string' ? lf(given.content) : null;
	const edits = tool === 'MultiEdit' ? (Array.isArray(given.edits) ? given.edits : []) : [given];
	let text = current;
	let todo = edits;
	if (current === null) {
		// An Edit whose old_string is empty makes the file from its new_string, so the lint reads that text like a Write's.
		if (!edits.length || !edits[0] || String(edits[0].old_string || '') !== '') return null;
		text = lf(edits[0].new_string || '');
		todo = edits.slice(1);
	}
	for (const e of todo) {
		const from = lf((e && e.old_string) || '');
		if (!from || !text.includes(from)) return null;
		const to = lf((e && e.new_string) || '');
		text = e.replace_all === true ? text.split(from).join(to) : text.replace(from, () => to);
	}
	return edits.length ? text : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Under a gate lock a script file is run only when the kit's installer recorded its bytes: any other script could write
// a graded file where no guard reads the command. The record is kit-install.json in the Claude folder, outside the repo;
// nothing inside the repo (.kit/kit-version.json included) names a script as trusted.

// The Claude folder: beside an installed copy of this file, else the one the environment or the user's home names.
function claudeHome() {
	const beside = path.dirname(__dirname);
	if (path.basename(__dirname) === 'kit-hooks' && path.basename(beside) !== 'user' && fs.existsSync(path.join(beside, 'kit-install.json'))) return beside;
	return process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

// True when a part of rel under root is a link or junction.
function linkUnder(root, rel) {
	let at = root;
	for (const part of rel.split('/')) {
		at = path.join(at, part);
		try { if (fs.lstatSync(at).isSymbolicLink()) return true; } catch { return false; }
	}
	return false;
}

// True when the file is a script of the kit's release copy with the bytes the installer recorded.
function recordedKitScript(file) {
	try {
		const record = JSON.parse(fs.readFileSync(path.join(claudeHome(), 'kit-install.json'), 'utf8'));
		if (typeof record.kitRoot !== 'string' || !path.isAbsolute(record.kitRoot) || !record.kitScripts) return false;
		const root = path.resolve(record.kitRoot);
		const rel = relTo(root, file);
		if (!rel || rel === '.' || !Object.hasOwn(record.kitScripts, rel) || linkUnder(root, rel)) return false;
		return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === record.kitScripts[rel];
	} catch {
		return false;
	}
}

const SCRIPT_FILE = /\.(?:sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|pl|rb)$/i;
// Runner options whose next word is a value, not the script.
const VALUED_OPTS = /^(?:--test-name-pattern|--test-skip-pattern|--test-concurrency|--test-timeout|--test-shard|--test-reporter-destination|-C|--conditions|--title|--input-type|-W|-X|-I|-executionpolicy|-ex|-ep|-version|-windowstyle|-o|-O)$/i;
const NODE_VALUED_OPTS = /^(?:--test-name-pattern|--test-skip-pattern|--test-concurrency|--test-timeout|--test-shard|-C|--conditions|--title|--input-type)$/;
const SAFE_NODE_BOOL = /^(?:--test|--test-only|--test-force-exit|--no-warnings|--no-deprecation|--enable-source-maps|--trace-warnings|--trace-uncaught|--preserve-symlinks|--preserve-symlinks-main|--expose-gc|--experimental-strip-types|--experimental-transform-types|--experimental-test-coverage|--experimental-test-module-mocks|--no-experimental-detect-module|--no-experimental-require-module|--no-experimental-strip-types|--pending-deprecation|--throw-deprecation|--frozen-intrinsics|--disallow-code-generation-from-strings|--jitless|--no-addons)$/;
const SAFE_NODE_JOINED_OPTS = /^(?:--disable-warning|--max-old-space-size|--max-semi-space-size|--v8-pool-size|--unhandled-rejections|--dns-result-order|--experimental-test-isolation)$/;
const PRELOAD_OPTS = /^(?:-r|--require|--import|--loader|--experimental-loader|--preload|--env-file|--env-file-if-exists|--experimental-config-file|--experimental-default-config-file|--snapshot-blob|--build-snapshot|--build-snapshot-config|--experimental-sea-config|--openssl-config|--entry-url|--run|--inspect|--inspect-brk|--inspect-wait|--test-reporter|--test-global-setup|--rcfile|--init-file)$/;
const UNCONDITIONAL_PRELOAD = /^(?:--env-file(?:-if-exists)?|--experimental-(?:default-)?config-file|--snapshot-blob|--build-snapshot(?:-config)?|--experimental-sea-config|--openssl-config|--entry-url|--run|--inspect(?:-brk|-wait)?)$/;
const EXEC_ENV_NAME = /^(?:NODE_OPTIONS|BASH_ENV|ENV|PYTHONSTARTUP|PERL5OPT|RUBYOPT|NODE_REPL_EXTERNAL_MODULE|LD_PRELOAD|DYLD_INSERT_LIBRARIES|OPENSSL_CONF|npm_config_[\w-]+|YARN_(?:RC_FILENAME|PLUGINS)|GIT_(?:EXEC_PATH|EXTERNAL_DIFF|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_GLOBAL|CONFIG_SYSTEM))$/i;
const EXTRA_RUNNERS = new Set(['tsx', 'ts-node', 'ts-node-esm', 'jiti', 'esno', 'babel-node']);
const PKG_EXEC = new Set(['npx', 'pnpx', 'bunx', 'dlx']);
const PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn']);
const SAFE_PKG_SUBS = {
	npm: new Set(['list', 'ls', 'info', 'view', 'show', 'why', 'explain', 'config', 'cache', 'bin', 'outdated', 'audit', 'root', 'prefix', 'whoami', 'ping']),
	pnpm: new Set(['list', 'ls', 'info', 'view', 'why', 'config', 'outdated', 'audit', 'licenses', 'root', 'bin']),
	yarn: new Set(['list', 'info', 'why', 'versions', 'config', 'cache', 'bin', 'global', 'outdated', 'audit', 'licenses']),
};

// Strip a leading shell `case` pattern ending in an unquoted `)`, returning the remainder of the word or null.
function stripCasePattern(word, psMode = false) {
	if (!word || psMode) return null;
	let i = word[0] === '(' ? 1 : 0;
	let q = '';
	for (; i < word.length; i++) {
		const c = word[i];
		if (q === "'") {
			if (c === "'") q = '';
			continue;
		}
		if (q === '"') {
			if (c === '\\' && i + 1 < word.length) { i++; continue; }
			if (c === '"') q = '';
			continue;
		}
		if (c === '\\' && i + 1 < word.length) { i++; continue; }
		if (c === "'" || c === '"') { q = c; continue; }
		if (c === '(') return null;
		if (c === ')') return word.slice(i + 1);
	}
	return null;
}

// True when w contains an unquoted, unescaped '(' or ')'.
function hasUnquotedParen(w) {
	let q = '';
	for (let i = 0; i < w.length; i++) {
		const c = w[i];
		if (q === "'") { if (c === "'") q = ''; continue; }
		if (q === '"') { if (c === '\\' && i + 1 < w.length) { i++; continue; } if (c === '"') q = ''; continue; }
		if (c === '\\' && i + 1 < w.length) { i++; continue; }
		if (c === "'" || c === '"') { q = c; continue; }
		if (c === '(' || c === ')') return true;
	}
	return false;
}

// True when a GNU long option without '=' uniquely prefixes one of valued and none of bools.
function isLongOptPrefix(w, valued, bools = []) {
	if (!w.startsWith('--') || w.includes('=')) return false;
	const body = w.slice(2).toLowerCase();
	return body.length >= 1 && valued.some((n) => n.startsWith(body)) && !bools.some((b) => b.startsWith(body));
}
const SAFE_PKG_BOOL = /^(?:--version|--help|-v|-V|-h|--json|--all|-a|--long|-l|--silent|-s|--quiet|-q|--parseable|-p|--no-color|--offline)$/;
const SAFE_PKG_VALUED = {
	npm: /^(?:--prefix|-C|-w|--workspace|--depth)$/,
	pnpm: /^(?:--prefix|-C|--dir|--filter|-F|--depth)$/,
	yarn: /^(?:--cwd)$/,
};
const SAFE_PKG_POST_BOOL = /^(?:--version|--help|-v|-V|-h|--json|--all|-a|--long|-l|--silent|-s|--quiet|-q|--parseable|-p|--no-color|--offline|-g|--global|--prod|--production|--dev|--development|--workspaces|-ws|--include-workspace-root|--link|--package-lock-only|--unicode|--no-unicode|--summary)$/;
const SAFE_PKG_POST_VALUED = {
	npm: /^(?:--prefix|-C|-w|--workspace|--depth|--omit|--include|--audit-level|--loglevel)$/,
	pnpm: /^(?:--prefix|-C|--dir|--filter|-F|--depth|--audit-level|--loglevel)$/,
	yarn: /^(?:--cwd|--depth)$/,
};
const DENO_SAFE_SUBS = new Set(['info', 'doc', 'completions', 'help', 'types', 'lint', 'check']);
const PS_ENV_WRITERS = new Set(['set-item', 'new-item', 'si', 'ni', 'set-content', 'sc', 'add-content', 'ac', 'set-itemproperty', 'sp', 'copy-item', 'cpi', 'cp', 'copy', 'move-item', 'mi', 'mv', 'move', 'rename-item', 'rni', 'ren']);
const BUILTIN_TEST_REPORTER = /^(?:tap|spec|dot|junit|lcov)$/;
const STARTS_PROGRAMS = /child_process|worker_threads|\bsubprocess\b|\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*)|\beval\s*\(|\bFunction\s*\(|\bexec\s*\(\s*(?:open|compile)|\brunpy\b|\bimportlib\b|['"](?:node:)?vm['"]|process\s*\.\s*(?:binding|dlopen)/;

// The matching closing delimiter index for openCh at open, respecting quotes, escapes, and comments, or -1.
function findBalancedDelim(text, open, openCh, closeCh, psMode = false) {
	const esc = psMode ? '`' : '\\';
	let depth = 0;
	let q = '';
	for (let i = open; i < text.length; i++) {
		const c = text[i];
		if (q) {
			if (c === esc && q === '"' && i + 1 < text.length) { i++; continue; }
			if (c === q) q = '';
			continue;
		}
		if (c === esc && i + 1 < text.length) { i++; continue; }
		if (psMode && c === '<' && text[i + 1] === '#') {
			const close = text.indexOf('#>', i + 2);
			if (close < 0) return -1;
			i = close + 1;
			continue;
		}
		if (c === '#' && (i === open || /[\s;|&(\n]/.test(text[i - 1]) || (text[i - 1] === '{' && text[i - 2] !== '$'))) {
			while (i + 1 < text.length && text[i + 1] !== '\n') i++;
			continue;
		}
		if (c === "'" || c === '"') { q = c; continue; }
		if (c === openCh) depth++;
		else if (c === closeCh) { depth--; if (depth === 0) return i; }
	}
	return -1;
}

// The matching unescaped backtick index after start, or -1.
function findClosingBacktick(text, start) {
	for (let i = start; i < text.length; i++) {
		if (text[i] === '\\' && i + 1 < text.length) { i++; continue; }
		if (text[i] === '`') return i;
	}
	return -1;
}

// Subexpressions inside $(...), `...`, <(...), >(...), @(...), ${...:=...}, heredocs, here-strings, and unquoted (...)/{...}.
function subExprs(text, psMode = false) {
	const esc = psMode ? '`' : '\\';
	const exprs = [];
	const heredocs = [];
	let blind = false;
	const scanExpandable = (body) => {
		for (let k = 0; k < body.length; k++) {
			const ch = body[k];
			if (ch === esc && k + 1 < body.length) { k++; continue; }
			if (ch === '$' && body[k + 1] === '(') {
				const end = findBalancedDelim(body, k + 1, '(', ')', psMode);
				if (end < 0) { blind = true; return; }
				exprs.push(body.slice(k + 2, end));
				k = end;
			} else if (!psMode && ch === '`') {
				const end = findClosingBacktick(body, k + 1);
				if (end < 0) { blind = true; return; }
				exprs.push(body.slice(k + 1, end).replace(/\\([`$\\])/g, '$1'));
				k = end;
			}
		}
	};
	let q = '';
	let qStart = -1;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (q === "'") {
			if (c === "'") { q = ''; qStart = -1; }
			continue;
		}
		if (q === '"') {
			if (c === esc && i + 1 < text.length) { i++; continue; }
			if (c === '"') { q = ''; qStart = -1; continue; }
			if (c === '$') {
				let next = i + 1;
				if (!psMode) {
					while (text[next] === '\\' && (text[next + 1] === '\n' || (text[next + 1] === '\r' && text[next + 2] === '\n'))) {
						next += text[next + 1] === '\r' ? 3 : 2;
					}
				}
				if (text[next] === '(') {
					const end = findBalancedDelim(text, next, '(', ')', psMode);
					if (end < 0) { blind = true; break; }
					exprs.push(text.slice(next + 1, end));
					i = end;
					continue;
				}
				if (text[next] === '{') {
					const end = findBalancedDelim(text, next, '{', '}', psMode);
					if (end < 0) { blind = true; break; }
					const inner = text.slice(next + 1, end);
					const assign = /^([A-Za-z_][\w-]*):?=([\s\S]*)$/.exec(inner);
					if (assign && EXEC_ENV_NAME.test(assign[1]) && assign[2].trim()) exprs.push(`${assign[1]}=${assign[2]}`);
					scanExpandable(inner);
					i = end;
					continue;
				}
			} else if (!psMode && c === '`') {
				const end = findClosingBacktick(text, i + 1);
				if (end < 0) { blind = true; break; }
				exprs.push(text.slice(i + 1, end).replace(/\\([`$\\])/g, '$1'));
				i = end;
			}
			continue;
		}
		if (c === esc && i + 1 < text.length) { i++; continue; }
		if (psMode && c === '<' && text[i + 1] === '#') {
			const close = text.indexOf('#>', i + 2);
			if (close < 0) { blind = true; break; }
			i = close + 1;
			continue;
		}
		if (psMode && c === '@' && (text[i + 1] === '"' || text[i + 1] === "'") && (text[i + 2] === '\n' || (text[i + 2] === '\r' && text[i + 3] === '\n'))) {
			const hq = text[i + 1];
			const bodyStart = text[i + 2] === '\r' ? i + 4 : i + 3;
			const closeRe = new RegExp(`(?:^|\\n)${hq}@(?=$|[\\s;|&)\\r\\n])`);
			const m = closeRe.exec(text.slice(bodyStart - 1));
			if (!m) { blind = true; break; }
			const closeStart = (bodyStart - 1) + m.index + (m[0].startsWith('\n') ? 1 : 0);
			if (hq === '"') scanExpandable(text.slice(bodyStart, closeStart));
			i = closeStart + 1;
			continue;
		}
		if (c === '#' && (i === 0 || /[\s;|&(\n]/.test(text[i - 1]) || (text[i - 1] === '{' && text[i - 2] !== '$'))) {
			while (i + 1 < text.length && text[i + 1] !== '\n') i++;
			continue;
		}
		if (!psMode && c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
			const hd = readHeredoc(text, i);
			if (hd) {
				if (hd.blind) { blind = true; break; }
				heredocs.push(hd);
				i = hd.end - 1;
				continue;
			}
		}
		if (!psMode && c === '\n' && heredocs.length) {
			let pos = i + 1;
			while (heredocs.length && pos <= text.length) {
				const hd = heredocs.shift();
				const bodyStart = pos;
				let bodyEnd = text.length;
				let closed = false;
				while (pos <= text.length) {
					const nl = text.indexOf('\n', pos);
					const lineEnd = nl < 0 ? text.length : nl;
					let line = text.slice(pos, lineEnd).replace(/\r$/, '');
					if (hd.stripTabs) line = line.replace(/^\t+/, '');
					if (line === hd.delim) {
						bodyEnd = pos;
						pos = nl < 0 ? text.length + 1 : nl + 1;
						closed = true;
						break;
					}
					pos = nl < 0 ? text.length + 1 : nl + 1;
				}
				if (!hd.quoted) {
					const body = text.slice(bodyStart, bodyEnd);
					scanExpandable(body);
				}
				if (!closed) { blind = true; break; }
			}
			if (blind || heredocs.length) { blind = true; break; }
			i = Math.min(pos, text.length) - 1;
			continue;
		}
		if (c === "'" || c === '"') { q = c; qStart = i; continue; }
		if (!psMode && c === '`') {
			const end = findClosingBacktick(text, i + 1);
			if (end < 0) { blind = true; break; }
			exprs.push(text.slice(i + 1, end).replace(/\\([`$\\])/g, '$1'));
			i = end;
			continue;
		}
		if (c === '$') {
			let next = i + 1;
			if (!psMode) {
				while (text[next] === '\\' && (text[next + 1] === '\n' || (text[next + 1] === '\r' && text[next + 2] === '\n'))) {
					next += text[next + 1] === '\r' ? 3 : 2;
				}
			}
			if (text[next] === '(') {
				const end = findBalancedDelim(text, next, '(', ')', psMode);
				if (end < 0) { blind = true; break; }
				exprs.push(text.slice(next + 1, end));
				i = end;
				continue;
			}
			if (text[next] === '{') {
				const end = findBalancedDelim(text, next, '{', '}', psMode);
				if (end < 0) { blind = true; break; }
				const inner = text.slice(next + 1, end);
				const assign = /^([A-Za-z_][\w-]*):?=([\s\S]*)$/.exec(inner);
				if (assign && EXEC_ENV_NAME.test(assign[1]) && assign[2].trim()) exprs.push(`${assign[1]}=${assign[2]}`);
				scanExpandable(inner);
				i = end;
				continue;
			}
		}
		if ((c === '<' || c === '>' || c === '@') && text[i + 1] === '(') {
			const end = findBalancedDelim(text, i + 1, '(', ')', psMode);
			if (end < 0) { blind = true; break; }
			exprs.push(text.slice(i + 2, end));
			i = end;
			continue;
		}
		if (c === '(' || c === '{') {
			const closeCh = c === '(' ? ')' : '}';
			const end = findBalancedDelim(text, i, c, closeCh, psMode);
			if (end < 0) { blind = true; break; }
			exprs.push(text.slice(i + 1, end));
			i = end;
		}
	}
	if (heredocs.length) blind = true;
	if (!blind && q && qStart >= 0) {
		const tail = text.slice(qStart + 1);
		if (psMode ? /\$\(/.test(tail) : /\$\(|`/.test(tail)) blind = true;
	}
	return { exprs, blind };
}

/**
 * The script a command runs that the installer did not record, in words, or null.
 *
 * Args:
 *     cmd: the command text
 *     cwd: the folder it runs in
 *     top: the worktree top
 *     depth: the nesting of inline shells (internal)
 *
 * Returns:
 *     what would run, or null
 */
function unrecordedRun(cmd, cwd, top, depth = 0, forcePs = null) {
	if (depth > 3) return 'a command nested too deep to read';
	const rawCmd = String(cmd || '');
	if (forcePs === null && /[\\`]|@["']|<#|&\s*@?\(/.test(rawCmd)) {
		return unrecordedRun(rawCmd, cwd, top, depth, false) || unrecordedRun(rawCmd, cwd, top, depth, true);
	}
	const psMode = Boolean(forcePs);
	let dir = path.resolve(cwd);
	let inEnvDrive = false;
	const native = (p) => (process.platform === 'win32' ? p.replace(/^\/([A-Za-z])(\/.*)?$/s, (m, d, rest) => `${d}:${rest || '/'}`) : p);
	const file = (word) => {
		if (DYNAMIC.test(word)) return word;
		const full = path.resolve(dir, native(word));
		return recordedKitScript(full) ? null : word;
	};
	// node --test runs test files only: each named one must be a test file that is there and is no link.
	const testFile = (word) => {
		const full = path.resolve(dir, native(word));
		const where = placeOf(full);
		if (/[*?[]/.test(word)) return isTestFile(word) ? null : word;
		const ok = where && isTestFile(where.rel) && fs.existsSync(full) && !linkUnder(where.top, where.rel);
		return ok ? null : file(word);
	};
	const inline = (script) => {
		if (STARTS_PROGRAMS.test(script)) return 'an inline script that starts a program or runs code it builds';
		for (const m of script.matchAll(/\b(?:require|import)\s*\(\s*([^)]*)\)|\bfrom\s+(['"])((?:\.|\/|[A-Za-z]:)[^'"]*)\2/g)) {
			const lit = m[3] !== undefined ? [m[0], '', m[3]] : /^\\?(['"`])([^'"`$]*)\\?\1\s*$/.exec(m[1].trim());
			if (!lit) return 'an inline script that loads a module it builds';
			if (/^(?:\.|\/|\\|[A-Za-z]:)/.test(lit[2]) && !/\.json$/i.test(lit[2])) { const held = file(lit[2]); if (held) return held; }
		}
		// A python import of a module that sits in the folder runs that file.
		for (const m of script.matchAll(/(?:^|[;\n])\s*(?:from|import)\s+([A-Za-z_]\w*)/g)) {
			if (fs.existsSync(path.join(dir, `${m[1]}.py`)) || fs.existsSync(path.join(dir, m[1], '__init__.py'))) return `${m[1]}.py`;
		}
		return null;
	};
	const checkPreload = (opt, loaded) => {
		if (UNCONDITIONAL_PRELOAD.test(opt)) return `${opt} ${loaded || 'preload'}`;
		if (!loaded) return `${opt} preload`;
		if (opt === '--test-reporter' && BUILTIN_TEST_REPORTER.test(loaded)) return null;
		return file(loaded);
	};
	const subs = subExprs(rawCmd, psMode);
	if (subs.blind) return 'a command substitution the guard cannot parse';
	for (const inner of subs.exprs) {
		const held = unrecordedRun(inner, dir, top, depth + 1);
		if (held) return held;
	}
	const parsed = shellCommands(rawCmd, psMode);
	if (parsed.blind) return 'a command with an unclosed heredoc the guard cannot parse';
	let caseDepth = 0;
	for (const all of parsed) {
		const words = [...all];
		for (;;) {
			if (words.length && words[0] === REDIRECT) { words.shift(); if (words.length) words.shift(); continue; }
			if (!psMode && words.length && /^(?:\d+)?(?:<<<|<>|<&|<)$/.test(words[0])) { words.shift(); if (words.length) words.shift(); continue; }
			if (!psMode && words.length && /^(?:\d+)?(?:<<[^<]|<<<.+|<(?:&|\d|<|>)?[^(\s].*)$/.test(words[0])) { words.shift(); continue; }
			if (psMode && words.length && words[0] === '&') {
				words.shift();
				if (words.length && (words[0].startsWith('(') || words[0].startsWith('@('))) return `& ${words[0]}`;
				continue;
			}
			let strippedAssign = false;
			while (words.length && /^[A-Za-z_][\w-]*(?:\[[^\]]*\])?\+?=/.test(unquote(words[0]))) {
				const m = /^([A-Za-z_][\w-]*)(?:\[[^\]]*\])?(\+?)=([\s\S]*)$/.exec(unquote(words[0]));
				if (m && EXEC_ENV_NAME.test(m[1]) && (m[2] === '+' || m[3].trim())) return words[0];
				words.shift();
				strippedAssign = true;
			}
			if (strippedAssign) continue;
			const first = words.length ? unescapeWord(words[0], psMode).toLowerCase().replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1)$/, '') : '';
			if (!psMode && first === 'case') {
				const inIdx = words.findIndex((w, idx) => idx >= 2 && unescapeWord(w, psMode).toLowerCase() === 'in');
				caseDepth++;
				if (inIdx >= 2) { words.splice(0, inIdx + 1); continue; }
				words.length = 0;
				break;
			}
			if (!psMode && first === 'esac' && caseDepth > 0) {
				caseDepth--;
				words.shift();
				continue;
			}
			if (!psMode && caseDepth > 0) {
				const afterCase = words.length ? stripCasePattern(words[0], false) : null;
				if (afterCase !== null) {
					if (afterCase) words[0] = afterCase;
					else words.shift();
					continue;
				}
				if (words.length >= 2 && words[1].startsWith(')') && !hasUnquotedParen(words[0].startsWith('(') ? words[0].slice(1) : words[0])) {
					words.shift();
					const rest = words[0].slice(1);
					if (rest) words[0] = rest;
					else words.shift();
					continue;
				}
				if (words.length >= 2 && words[0] === '(') {
					if (words.length >= 3 && !hasUnquotedParen(words[1]) && words[2].startsWith(')')) {
						words.splice(0, 2);
						const rest = words[0].slice(1);
						if (rest) words[0] = rest;
						else words.shift();
						continue;
					}
					const spacedAfter = stripCasePattern(words[1], false);
					if (spacedAfter !== null) {
						words.shift();
						if (spacedAfter) words[0] = spacedAfter;
						else words.shift();
						continue;
					}
				}
			}
			if (SHELL_PREFIX.has(first)) { words.shift(); continue; }
			if (!WRAPPERS.has(first) || PKG_EXEC.has(first)) break;
			words.shift();
			while (words.length) {
				if (words[0] === REDIRECT) { words.shift(); if (words.length) words.shift(); continue; }
				if (!psMode && /^(?:\d+)?(?:<<<|<>|<&|<)$/.test(words[0])) { words.shift(); if (words.length) words.shift(); continue; }
				if (!psMode && /^(?:\d+)?(?:<<[^<]|<<<.+|<(?:&|\d|<|>)?[^(\s].*)$/.test(words[0])) { words.shift(); continue; }
				const peek = unescapeWord(words[0], psMode);
				if (peek === '--') { words.shift(); break; }
				const isTimeoutDur = first === 'timeout' && /^(?:\d+(?:\.\d+)?[smhd]?|infinity)$/i.test(peek);
				if (!/^-/.test(peek) && !isTimeoutDur) break;
				const w = unescapeWord(words.shift(), psMode);
				const sm = /^--([a-z-]+)(?:=|$)/i.exec(w);
				if (first === 'env' && (/^-[a-zA-Z0]*S/.test(w) || (sm && sm[1].length >= 1 && 'split-string'.startsWith(sm[1].toLowerCase())))) return all.join(' ');
				const takesVal =
					(first === 'env' && ((!w.startsWith('--') && /^-[a-zA-Z0]*[uCa]$/.test(w)) || isLongOptPrefix(w, ['unset', 'chdir', 'argv0', 'block-signal', 'default-signal', 'ignore-signal'], ['ignore-environment', 'null', 'debug', 'help', 'version']))) ||
					(first === 'timeout' && ((!w.startsWith('--') && /^-[a-zA-Z]*[sk]$/.test(w)) || isLongOptPrefix(w, ['signal', 'kill-after'], ['preserve-status', 'foreground', 'verbose', 'help', 'version']))) ||
					(first === 'nice' && (w === '-n' || isLongOptPrefix(w, ['adjustment'], ['help', 'version']))) ||
					((first === 'sudo' || first === 'doas') && ((!w.startsWith('--') && /^-[a-zA-Z]*[ugCDhprRtTU]$/.test(w)) || isLongOptPrefix(w, ['user', 'other-user', 'group', 'close-from', 'chdir', 'host', 'prompt', 'role', 'chroot', 'type', 'command-timeout'], ['askpass', 'background', 'bell', 'edit', 'help', 'keep-timestamp', 'list', 'login', 'non-interactive', 'preserve-env', 'remove-timestamp', 'reset-timestamp', 'set-home', 'shell', 'stdin', 'validate', 'version']))) ||
					(first === 'xargs' && ((!w.startsWith('--') && /^-[a-zA-Z0]*[adEILlnPs]$/.test(w)) || isLongOptPrefix(w, ['arg-file', 'delimiter', 'eof', 'replace', 'max-lines', 'max-args', 'max-procs', 'max-chars', 'process-slot-var'], ['null', 'exit', 'interactive', 'no-run-if-empty', 'open-tty', 'verbose', 'show-limits', 'help', 'version']))) ||
					(first === 'exec' && !w.startsWith('--') && /^-[a-zA-Z]*a$/.test(w)) ||
					(first === 'stdbuf' && ((!w.startsWith('--') && /^-[a-zA-Z]*[ioe]$/.test(w)) || isLongOptPrefix(w, ['input', 'output', 'error'], ['help', 'version']))) ||
					(first === 'time' && ((!w.startsWith('--') && /^-[a-zA-Z]*[fo]$/.test(w)) || isLongOptPrefix(w, ['format', 'output'], ['append', 'portability', 'quiet', 'verbose', 'help', 'version'])));
				if (takesVal && words.length) words.shift();
			}
		}
		if (!words.length || words[0] === REDIRECT) continue;
		const args = [];
		for (let i = 1; i < words.length; i++) {
			if (words[i] === REDIRECT) i++;
			else args.push(words[i]);
		}
		const program = unescapeWord(words[0], psMode);
		const name = program.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1)$/, '');
		const rawAll = all.join(' ');
		const joinedAll = all.map((w) => unescapeWord(w, psMode)).join(' ');
		if (/::\s*(?:\$|['"(\[])|(?:\$\w+|\]|\))\s*\.\s*(?:\$\w+|['"][^'"]*['"]|\([^)]*\))\s*\(/.test(rawAll) || /(?:::|\.)\s*SetEnvironmentVariable\b|\.\s*(?:GetMethods?|GetMembers?|InvokeMember)\s*\(/i.test(joinedAll)) return 'SetEnvironmentVariable';
		if (/::\s*Create\s*\(|\.\s*(?:InvokeScript|NewScriptBlock|ExpandString)\s*\(|(?:Diagnostics\.)?Process\]\s*::\s*(?:Start|new)\s*\(/i.test(joinedAll)) return 'an inline PowerShell script evaluator';
		const checkPsAssignRhs = () => {
			let rhs = [];
			const eq = words[0].indexOf('=');
			if (eq >= 0) {
				const tail = words[0].slice(eq + 1);
				rhs = tail ? [tail, ...args] : args;
			} else if (/^\+?=$/.test(args[0] || '')) {
				rhs = args.slice(1);
			}
			if (rhs.length && !/^['"\d$@\[+-]/.test(rhs[0])) return unrecordedRun(rhs.join(' '), dir, top, depth + 1);
			return null;
		};
		const psEnv = /^\$\{?env:([A-Za-z_][\w-]*)\}?(?:(\+?)=([\s\S]*))?$/i.exec(program);
		if (psEnv && (psEnv[3] !== undefined || /^\+?=$/.test(args[0] || ''))) {
			if (EXEC_ENV_NAME.test(psEnv[1])) {
				const val = psEnv[3] !== undefined ? psEnv[3] : (args[0] === '=' ? (args.length > 1 ? unquote(args[1]) : '1') : '1');
				if (psEnv[2] === '+' || val.trim()) return program;
			}
			const held = checkPsAssignRhs();
			if (held) return held;
			continue;
		}
		const isPlainPsAssign = words[0].startsWith('$') && /^\$\{?[A-Za-z_][\w:]*\}?(?:\+?=|$)/.test(program) && (program.includes('=') || /^\+?=$/.test(args[0] || ''));
		if (isPlainPsAssign) {
			const held = checkPsAssignRhs();
			if (held) return held;
			continue;
		}
		if (hasProgramExpansion(words[0], psMode)) return program;
		if (/^\.(?:@?\(|['"])/.test(words[0])) return program;
		if (words[0].startsWith('(')) {
			const cmdText = [words[0], ...args].join(' ');
			if (/^\(\s*(?:['"+$[\]`]|-)/.test(cmdText)) return program;
			const closeIdx = findBalancedDelim(cmdText, 0, '(', ')', psMode);
			if (closeIdx < 0 || cmdText.slice(closeIdx + 1).trim()) return program;
		}
		if ((name === 'return' || name === 'throw') && args.length && !/^['"\d$@\[+-]/.test(args[0])) {
			const held = unrecordedRun(args.join(' '), dir, top, depth + 1);
			if (held) return held;
			continue;
		}
		if (name === 'start-process' || name === 'saps' || name === 'start' || name === 'invoke-command' || name === 'icm' || name === 'add-type' || name === 'start-job' || name === 'sajb' || name === 'start-threadjob' || name === 'invoke-item' || name === 'ii' || name === 'invoke-cimmethod' || name === 'invoke-wmimethod' || name === 'iwmi' || name === 'cscript' || name === 'wscript' || name === 'mshta' || name === 'rundll32' || name === 'regsvr32') return program;
		if (name === 'wmic') {
			const badFmt = args.some((a) => {
				const u = unescapeWord(a, psMode);
				if (/^\/format$/i.test(u)) return true;
				const fm = /^\/format\s*:(.*)$/i.exec(u);
				return Boolean(fm && !/^(?:csv|hform|htable|list|mof|rawxml|table|value|xml)$/i.test(fm[1].trim()));
			});
			if (/\b(?:call|create)\b/i.test(joinedAll) || badFmt || args.some((a) => DYNAMIC.test(unquote(a)))) return program;
		}
		if (name === 'new-object' && (args.some((a) => { const m = /^-([a-z]+)(?:$|:)/i.exec(unescapeWord(a, psMode)); return Boolean(m && 'comobject'.startsWith(m[1].toLowerCase())); }) || /Diagnostics\.Process|ScriptControl|(?:System\.)?Management\.Automation\.PowerShell|WScript\.Shell|Shell\.Application/i.test(joinedAll) || args.some((a) => DYNAMIC.test(unquote(a)) || /^@[A-Za-z_]/.test(unquote(a)) || /[+(]/.test(a)))) return program;
		if (name === 'watch') {
			if (args.length === 1 && /^(?:--version|--help|-v|-h)$/.test(unescapeWord(args[0], psMode))) continue;
			let wi = 0;
			while (wi < args.length) {
				if (!psMode && /^(?:\d+)?(?:<<<|<>|<&|<)$/.test(args[wi])) { wi += 2; continue; }
				if (!psMode && /^(?:\d+)?(?:<<[^<]|<<<.+|<(?:&|\d|<|>)?[^(\s].*)$/.test(args[wi])) { wi++; continue; }
				const w = unescapeWord(args[wi], psMode);
				if (w === '--') { wi++; break; }
				if (!/^-/.test(w)) break;
				wi++;
				if ((!w.startsWith('--') && /^-[a-zA-Z]*[nq]$/.test(w)) || isLongOptPrefix(w, ['interval', 'equexit'], ['errexit'])) wi++;
			}
			const rest = args.slice(wi).map((w) => unescapeWord(w, psMode)).join(' ');
			if (!rest.trim()) return program;
			const held = unrecordedRun(rest, dir, top, depth + 1);
			if (held) return held;
			continue;
		}
		if (PS_ENV_WRITERS.has(name)) {
			const envPath = /^(?:(?:Microsoft\.PowerShell\.Core\\)?Environment::|env:)[\\/]*([A-Za-z_][\w-]*)$/i;
			const envPrefix = /^(?:(?:Microsoft\.PowerShell\.Core\\)?Environment::|env:)/i;
			const envGlobOrExpr = /[*?[\](+,]/;
			const collapsed = args.join(' ').replace(/['"]\s*\+\s*['"]/g, '');
			const rawTokens = [...args, ...collapsed.split(/\s+/)];
			const normTokens = [];
			for (const a of rawTokens) {
				const stripped = unquote(a).replace(/^-[A-Za-z]+:/i, '');
				for (const part of stripped.split(',')) {
					const tok = part.replace(/^(?:@?\()+/, '').replace(/\)+$/, '').trim();
					if (tok) normTokens.push(tok);
				}
			}
			const hasEnv = inEnvDrive || normTokens.some((n) => envPrefix.test(n));
			if (normTokens.some((n) => { const em = envPath.exec(n); return Boolean(em && EXEC_ENV_NAME.test(em[1])); })) return program;
			if (normTokens.some((n) => envPrefix.test(n) && (envGlobOrExpr.test(n) || DYNAMIC.test(n)))) return program;
			if (hasEnv && normTokens.some((n) => EXEC_ENV_NAME.test(n) || DYNAMIC.test(n) || envGlobOrExpr.test(n) || n === '+' || /^-f$/i.test(n))) return program;
			if (/^(?:set-item|new-item|si|ni|set-itemproperty|sp)$/.test(name) && args.some((a) => /[+(]/.test(a) && !/^@\(\s*(['"])[^'"*?$+()]+\1(?:\s*,\s*(['"])[^'"*?$+()]+\2)*\s*\)$/.test(a))) return program;
			if (args.some((a) => /^@[A-Za-z_]/.test(unquote(a)))) return program;
		}
		if (name === 'new-psdrive' || name === 'ndr' || name === 'mount') {
			const collapsed = args.join(' ').replace(/['"]\s*\+\s*['"]/g, '');
			const check = `${args.map(unquote).join(' ')} ${unquote(collapsed)}`;
			if (/(?:^|[\s:=\\(\[])(?:Microsoft\.PowerShell\.Core\\)?Environment(?:$|[\s)\],])/i.test(check) || args.some((a) => DYNAMIC.test(unquote(a)) || /^@[A-Za-z_]/.test(unquote(a)) || /[+(]/.test(a))) return program;
		}
		if (name === 'setx' && args[0] && EXEC_ENV_NAME.test(unquote(args[0])) && unquote(args[1] || '').trim()) return args[0];
		if (name === 'export' || name === 'set' || name === 'declare' || name === 'typeset' || name === 'local' || name === 'readonly') {
			let afterDash = false;
			let cmdPrompt = false;
			for (const a of args) {
				const w = unquote(a);
				if (!afterDash && w === '--') { afterDash = true; continue; }
				if (!afterDash && /^-/.test(w)) {
					if (/^-[a-zA-Z]*n/.test(w)) return a;
					continue;
				}
				if (name === 'set' && /^\/p$/i.test(w)) { cmdPrompt = true; continue; }
				const eq = w.indexOf('=');
				const lhs = eq >= 0 ? w.slice(0, eq) : w;
				if (DYNAMIC.test(lhs)) return a;
				const m = /^([A-Za-z_][\w-]*)(?:\[[^\]]*\])?(?:(\+?)=([\s\S]*))?$/.exec(w);
				if (m && EXEC_ENV_NAME.test(m[1]) && (cmdPrompt || m[3] === undefined || m[2] === '+' || m[3].trim())) return a;
			}
			continue;
		}
		if (name === 'read' || name === 'mapfile' || name === 'readarray') {
			const valued = name === 'read' ? /^-[dinNptu]$/ : /^-[dnOsuCc]$/;
			let afterDash = false;
			for (let i = 0; i < args.length; i++) {
				const w = unquote(args[i]);
				if (!afterDash && w === '--') { afterDash = true; continue; }
				if (!afterDash && /^-/.test(w)) {
					if (name === 'read') {
						const am = /^-[A-Za-z]*a(.+)$/.exec(w);
						if (am && (DYNAMIC.test(am[1]) || EXEC_ENV_NAME.test(am[1]))) return args[i];
					}
					if (valued.test(w)) i++;
					continue;
				}
				if (DYNAMIC.test(w)) return args[i];
				const m = /^([A-Za-z_]\w*)(?:\[|$)/.exec(w);
				if (m && EXEC_ENV_NAME.test(m[1])) return args[i];
			}
			continue;
		}
		if (name === 'printf') {
			for (let i = 0; i < args.length; i++) {
				const w = unquote(args[i]);
				if (w === '--') break;
				if (w === '-v' || (w.startsWith('-v') && w.length > 2)) {
					const target = w === '-v' ? unquote(args[++i] || '') : w.slice(2);
					if (DYNAMIC.test(target)) return target;
					const m = /^([A-Za-z_]\w*)(?:\[|$)/.exec(target);
					if (m && EXEC_ENV_NAME.test(m[1])) return target;
				}
			}
			continue;
		}
		if ((name === 'for' || name === 'select') && args[0] && (DYNAMIC.test(unquote(args[0])) || EXEC_ENV_NAME.test(unquote(args[0])))) return args[0];
		if (SHELL_DIR.has(name)) {
			const target = args.find((w) => !/^-/.test(w) || /^-(?:path|literalpath):/i.test(unquote(w)));
			if (target) {
				const t = unquote(target).replace(/^-(?:path|literalpath):/i, '');
				if (/^(?:(?:Microsoft\.PowerShell\.Core\\)?Environment::|env:)/i.test(t)) inEnvDrive = true;
				else if (!DYNAMIC.test(t)) { inEnvDrive = false; dir = path.resolve(dir, native(t)); }
			}
			continue;
		}
		if (EVALS.has(name)) {
			const evalArgs = [...args];
			if (name === 'eval') {
				if (evalArgs.length && unescapeWord(evalArgs[0], psMode) === '--') evalArgs.shift();
			} else {
				if (evalArgs.some((a) => /[+(]/.test(a) || /^@[A-Za-z_]/.test(unescapeWord(a, psMode)))) return program;
				if (evalArgs.length) {
					const head = unescapeWord(evalArgs[0], psMode);
					const cm = /^-([a-z]+)(?::([\s\S]*))?$/i.exec(head);
					if (cm) {
						if (!'command'.startsWith(cm[1].toLowerCase())) return program;
						if (cm[2] !== undefined) {
							if (cm[2].trim()) evalArgs[0] = cm[2];
							else evalArgs.shift();
						} else {
							evalArgs.shift();
						}
					} else if (/^-/.test(head)) {
						return program;
					}
				}
				if (!evalArgs.length) return `${name} reading its script from the input`;
				if (evalArgs.some((a) => /^-/.test(unescapeWord(a, psMode)))) return program;
			}
			const held = unrecordedRun(evalArgs.map((w) => unescapeWord(w, psMode)).join(' '), dir, top, depth + 1);
			if (held) return held;
			continue;
		}
		if (name === 'source' || name === '.') { const held = args.length ? file(unquote(args[0])) : null; if (held) return held; continue; }
		if (PKG_EXEC.has(name)) {
			if (args.length === 1 && /^(?:--version|--help|-v|-V|-h)$/.test(unquote(args[0]))) continue;
			return `${name} running an unrecorded package or script`;
		}
		if (PKG_MANAGERS.has(name)) {
			const valued = SAFE_PKG_VALUED[name];
			const safeSubs = SAFE_PKG_SUBS[name];
			let subcmd = '';
			let subIdx = -1;
			let sawSafeFlag = false;
			for (let i = 0; i < args.length; i++) {
				const w = unquote(args[i]);
				if (w === '--') return `${name} --`;
				if (/^-/.test(w)) {
					const jm = /^(--?[A-Za-z][\w-]*)=(.*)$/s.exec(w);
					const opt = jm ? jm[1] : w;
					if (/^(?:--version|--help|-v|-V|-h)$/.test(w)) { sawSafeFlag = true; continue; }
					if (!jm && SAFE_PKG_BOOL.test(opt)) continue;
					if (valued && valued.test(opt)) { if (!jm) i++; continue; }
					return `${name} ${w}`;
				}
				subcmd = w;
				subIdx = i;
				break;
			}
			if (!subcmd) {
				if (sawSafeFlag) continue;
				return `${name} running with no read-only subcommand`;
			}
			const lower = subcmd.toLowerCase();
			const rest = args.slice(subIdx + 1).map(unquote);
			if (!safeSubs || !safeSubs.has(lower)) return `${name} ${subcmd}`;
			const postValued = SAFE_PKG_POST_VALUED[name];
			for (const a of rest) {
				if (a === '--') break;
				if (!/^-/.test(a)) continue;
				const jm = /^(--?[A-Za-z][\w-]*)=(.*)$/s.exec(a);
				const opt = jm ? jm[1] : a;
				if (!jm && SAFE_PKG_POST_BOOL.test(opt)) continue;
				if (postValued && postValued.test(opt)) continue;
				return `${name} ${subcmd} ${a}`;
			}
			if (lower === 'audit' && rest.some((a) => /^(?:fix|--fix)$/i.test(a))) return `${name} audit fix`;
			if (lower === 'config' && !(rest.length > 0 && /^(?:list|ls|get)$/i.test(rest[0]))) return `${name} config`;
			if (lower === 'global' && !(rest.length > 0 && /^(?:list|ls|bin|dir)$/i.test(rest[0]))) return `${name} global`;
			if (lower === 'cache' && !(rest.length > 0 && /^(?:ls|list|verify|dir)$/i.test(rest[0]))) return `${name} cache`;
			continue;
		}
		const shell = SHELL_RUNNERS.has(name) || name === 'dash' || name === 'ksh';
		const runner = SCRIPT_RUNNERS.has(name) || EXTRA_RUNNERS.has(name) || name === 'nodejs' || /^python\d(?:\.\d+)?$/.test(name);
		if (!shell && !runner) {
			// A program named by its path, or by a script's file name, is a script file when it is one or sits in the worktree.
			const full = path.resolve(dir, native(program));
			const pathed = /[\\/]/.test(program);
			if ((pathed && (SCRIPT_FILE.test(program) || (relTo(top, full) && fs.existsSync(full)))) || (!pathed && SCRIPT_FILE.test(program) && fs.existsSync(full))) {
				const held = file(program);
				if (held) return held;
			}
			continue;
		}
		if (args.some((w) => w.startsWith('<'))) return `${name} reading its script from the input`;
		const node = name === 'node' || name === 'nodejs';
		const bunOrDeno = name === 'bun' || name === 'deno';
		const normOpt = (o) => (node && o.startsWith('--') ? o.replace(/_/g, '-') : o);
		const isBunDenoConfig = (o) => bunOrDeno && (o === '--config' || o === '-c' || o === '--import-map' || o === '--cwd');
		let testing = false;
		let sawTestFile = false;
		let ran = false;
		let sub = bunOrDeno;
		const trailingPreload = (start) => {
			for (let j = start; j < args.length; j++) {
				const a = unquote(args[j]);
				if (a === '--') break;
				const jm = /^(--?[A-Za-z][\w-]*)=(.*)$/s.exec(a);
				const jopt = normOpt(jm ? jm[1] : a);
				if (isBunDenoConfig(jopt)) return `${name} ${jopt}`;
				if (PRELOAD_OPTS.test(jopt)) {
					const held = checkPreload(jopt, jm ? jm[2] : unquote(args[++j] || ''));
					if (held) return held;
				} else if (node && !jm && a.startsWith('-r') && a.length > 2) {
					const held = checkPreload('-r', a.slice(2));
					if (held) return held;
				} else if (node && jopt === '--test-reporter-destination') {
					const dest = jm ? jm[2] : unquote(args[++j] || '');
					if (!/^(?:stdout|stderr)$/i.test(dest)) return `${name} --test-reporter-destination ${dest}`;
				} else if (node && /^-/.test(a)) {
					if (jm) {
						if (!NODE_VALUED_OPTS.test(jopt) && !SAFE_NODE_JOINED_OPTS.test(jopt)) return `${name} ${a}`;
					} else if (NODE_VALUED_OPTS.test(jopt)) {
						j++;
					} else if (!SAFE_NODE_BOOL.test(jopt)) {
						return `${name} ${a}`;
					}
				} else if (!jm && VALUED_OPTS.test(jopt)) {
					j++;
				}
			}
			return null;
		};
		for (let i = 0; i < args.length; i++) {
			const w = unquote(args[i]);
			if (node && w === '--') {
				if (testing) {
					for (let k = i + 1; k < args.length; k++) {
						const held = testFile(unquote(args[k]));
						if (held) return held;
						sawTestFile = true;
					}
					break;
				}
				if (i + 1 >= args.length) return `${name} reading its script from the input`;
				const held = file(unquote(args[i + 1]));
				if (held) return held;
				ran = true;
				break;
			}
			const joined = /^(--?[A-Za-z][\w-]*)=(.*)$/s.exec(w);
			const opt = normOpt(joined ? joined[1] : w);
			const value = () => (joined ? joined[2] : unquote(args[++i] || ''));
			if (isBunDenoConfig(opt)) return `${name} ${opt}`;
			if (node && opt === '--test-reporter-destination') {
				const dest = value();
				if (!/^(?:stdout|stderr)$/i.test(dest)) return `${name} --test-reporter-destination ${dest}`;
				continue;
			}
			if (PRELOAD_OPTS.test(opt)) {
				const held = checkPreload(opt, value());
				if (held) return held;
				continue;
			}
			if (node && !joined && w.startsWith('-r') && w.length > 2) {
				const held = checkPreload('-r', w.slice(2));
				if (held) return held;
				continue;
			}
			if (/^(?:--version|--help)$|^-[vVh]$|^-version$/i.test(w) && (node || runner)) {
				const pre = trailingPreload(i + 1);
				if (pre) return pre;
				ran = true;
				break;
			}
			if (shell) {
				const isPs = /^(?:pwsh|powershell)$/.test(name);
				if (isPs) {
					const pm = /^-([a-z]+)(?::([\s\S]*))?$/i.exec(w);
					const p = pm ? pm[1].toLowerCase() : '';
					if (p === 'c' || (p.length >= 2 && ('command'.startsWith(p) || 'commandwithargs'.startsWith(p)))) {
						const rest = args.slice(i + 1).map(unquote);
						const script = pm[2] !== undefined ? [pm[2], ...rest].join(' ') : rest.join(' ');
						if (!script.trim() || script.trim() === '-') return `${name} reading its script from the input`;
						const held = unrecordedRun(script, dir, top, depth + 1);
						if (held) return held;
						ran = true;
						break;
					}
					if (p === 'e' || p === 'ec' || (p.length >= 2 && 'encodedcommand'.startsWith(p))) return 'an encoded command';
					if (p === 'f' || (p.length >= 2 && 'file'.startsWith(p))) {
						const target = pm[2] !== undefined ? pm[2] : unquote(args[++i] || '');
						const held = file(target);
						if (held) return held;
						ran = true;
						break;
					}
				} else if (name === 'cmd' ? /^\/[ck]$/i.test(w) : /^-(?:c|command)$/i.test(w) || /^-[a-z]*c[a-z]*$/.test(w)) {
					const script = name === 'cmd' ? args.slice(i + 1).map(unquote).join(' ') : unquote(args[i + 1] || '');
					const held = unrecordedRun(script, dir, top, depth + 1);
					if (held) return held;
					ran = true;
					break;
				}
				if (w === '-n' && /^(?:bash|sh|zsh|dash|ksh)$/.test(name)) { ran = true; break; }
				if (name === 'cmd' && /^\//.test(w)) continue;
			} else {
				if (w === '-') return `${name} reading its script from the input`;
				if (node && !joined && (opt === '-p' || opt === '--print')) {
					const next = unquote(args[i + 1] || '');
					if (!next) return `${name} reading its script from the input`;
					if (next.startsWith('-')) continue;
				}
				if (node && (w === '-c' || w === '--check')) { const pre = trailingPreload(i + 1); if (pre) return pre; ran = true; break; }
				if (/^(?:-e|--eval|--print)$/.test(opt) || ((node || name === 'bun') && /^-p[e]?$/.test(w)) || (!node && !bunOrDeno && w === '-c')) {
					const script = value();
					const pre = trailingPreload(i + 1);
					if (pre) return pre;
					const held = inline(script);
					if (held) return held;
					ran = true;
					break;
				}
				if (name === 'deno' && sub && w === 'eval') {
					const script = unquote(args[i + 1] || '');
					const pre = trailingPreload(i + 2);
					if (pre) return pre;
					const held = inline(script);
					if (held) return held;
					ran = true;
					break;
				}
				if (/^python|^py$/.test(name) && opt === '-m') {
					const mod = value().split('.')[0];
					if (fs.existsSync(path.join(dir, `${mod}.py`)) || fs.existsSync(path.join(dir, mod))) return mod;
					ran = true;
					break;
				}
			}
			if (opt === '--test' && node) { testing = true; continue; }
			if (/^-/.test(w)) {
				if (node) {
					if (joined) {
						if (NODE_VALUED_OPTS.test(opt) || SAFE_NODE_JOINED_OPTS.test(opt)) continue;
						return `${name} ${w}`;
					}
					if (NODE_VALUED_OPTS.test(opt)) { i++; continue; }
					if (!SAFE_NODE_BOOL.test(opt)) return `${name} ${w}`;
					continue;
				}
				if (sub) return `${name} ${w}`;
				if (!joined && VALUED_OPTS.test(w)) i++;
				continue;
			}
			if (sub) {
				sub = false;
				if (w === 'test') { testing = true; continue; }
				if (w === 'run') continue;
				if (name === 'deno' && DENO_SAFE_SUBS.has(w)) { const pre = trailingPreload(i + 1); if (pre) return pre; ran = true; break; }
				if (name === 'bun' && w === 'help') { const pre = trailingPreload(i + 1); if (pre) return pre; ran = true; break; }
				if (!SCRIPT_FILE.test(w)) return `${name} ${w}`;
			}
			if (testing) { const held = testFile(w); if (held) return held; sawTestFile = true; continue; }
			const held = file(w);
			if (held) return held;
			ran = true;
			break;
		}
		// A runner given no script, no inline text and no test run reads its script from the pipe or the keyboard.
		if (!ran && (!testing || (bunOrDeno && !sawTestFile))) return `${name} reading its script from the input`;
	}
	return null;
}

// A repo that opted out of the kit holds no test write and no script run.
const optedOut = (top) => fs.existsSync(path.join(top, '.kit', 'no-kit'));

const CONTRACT_SHELLS = new Set(['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal']);
const CONTRACT_WRITES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * The test contract's answer for one tool call, shared by the write guard and the Antigravity adapter: a gate-lock or
 * graded-file hold under an active or corrupt gate lock (shell writes included: redirects, cd then write, deletes,
 * sed -i, inline node -e scripts), a test file the write leaves breaking the contract, or a note to keep a twin the same.
 *
 * Args:
 *     call: { tool_name, tool_input, cwd } in Claude Code's shape
 *
 * Returns:
 *     { held: { file, reason } }, { note }, or null
 */
function contractCheck(call) {
	const answer = judgeCall(call);
	if (answer && answer.held) logCorruptLock(call.cwd);
	return answer;
}

// A hold made by a gate lock that cannot be read leaves a row where the lead reads hook errors, so the lock gets fixed.
function logCorruptLock(cwd) {
	try {
		const state = activeGateLock(cwd);
		const common = state.corrupt ? gitDirs(worktreeTop(cwd))[1] : null;
		if (!common) return;
		const row = { kind: 'hook-error', id: 'why-rule', hook: 'why-rule.cjs', tier: 'high', error: `corrupt gate lock (kit-gate-lock): ${state.file}`, at: new Date().toISOString() };
		fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify(row)}\n`);
	} catch { /* the hold stands without its row */ }
}

const lockedState = (state) => Boolean(state.corrupt || lockHolds(state.lock));

// The holds on one shell command: the records and graded files first, then, under a gate lock, a test file written past
// the test contract, a target the guard cannot read, and a script the installer did not record.
function judgeShell(command, cwd) {
	const targets = shellWriteTargets(command, cwd);
	for (const abs of targets) {
		const held = pathHold(abs);
		if (held) return { held };
	}
	// Under enforce the owner's switch is held with no gate lock too: any command naming it, and any write whose target
	// the shell builds inside the git folder (where the switch lives), since pathHold cannot read either.
	if (process.env.KIT_C3_SKIP_GUARDS === 'enforce') {
		if (/c3-test-skip-rollback/i.test(String(command || ''))) return { held: { file: SKIP_ROLLBACK_NAME, reason: `Held: ${SKIP_ROLLBACK_NAME} is the owner's switch for the skip guards; stop and ask the lead.` } };
		const intoGit = targets.dynamic.find((d) => /(?:^|[\\/\s"'$])\.git(?:[\\/\s"']|$)|--git-(?:common-)?dir|\bGIT_DIR\b/i.test(d));
		if (intoGit) return { held: { file: intoGit, reason: `Held: this command writes to ${intoGit.slice(0, 60)}, a target in the git folder the guard cannot read; name the file plainly.` } };
	}
	for (const abs of targets.writes) {
		const where = placeOf(path.resolve(openedName(abs)));
		if (!where || !isTestFile(where.rel) || optedOut(where.top) || !lockedState(activeGateLock(where.top))) continue;
		return { held: { file: where.rel, reason: `Held: ${where.rel} is a test file and a gate-lock file is in force; write it with Write or Edit, so the test contract reads it.` } };
	}
	const top = worktreeTop(cwd);
	if (!top || !lockedState(activeGateLock(cwd))) return null;
	if (targets.dynamic.length) return { held: { file: targets.dynamic[0], reason: `Held: this command writes to ${targets.dynamic[0].slice(0, 80)}, a target the guard cannot read while a gate-lock file is in force; name the file plainly.` } };
	if (optedOut(top)) return null;
	const run = unrecordedRun(command, cwd, top);
	return run ? { held: { file: run, reason: `Held: ${run.slice(0, 80)} is no script the kit's installer recorded, and a gate-lock file is in force; stop and ask the lead.` } } : null;
}

// #116 C3 soak (NG #109): the extended skip guards run in shadow mode. A fault the edit adds is logged as a row for
// shadow-116-c3-test-skip-guards and the write goes through; KIT_C3_SKIP_GUARDS=enforce holds it, and a
// c3-test-skip-rollback.json file in the git common dir switches the extended guards off (the kill switch).
const SKIP_GUARD_ID = 'shadow-116-c3-test-skip-guards';

function skipGuardMode(top) {
	const common = gitDirs(top)[1];
	// lstat: a folder or a link of that name is no switch, and a missing file is no error.
	let st = null;
	try { st = common ? fs.lstatSync(path.join(common, SKIP_ROLLBACK_NAME), { throwIfNoEntry: false }) : null; } catch { st = null; }
	if (st && st.isFile()) return 'off';
	return process.env.KIT_C3_SKIP_GUARDS === 'enforce' ? 'enforce' : 'shadow';
}

function logSkipRow(top, row) {
	try {
		const common = gitDirs(top)[1];
		if (common) fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify({ ...row, at: new Date().toISOString() })}\n`);
	} catch { /* the soak loses a row, never the write */ }
}

// The extended skip faults an edit adds to a JS or TS test file, or to a Python, Go or Rust one.
function addedSkipFaults(rel, next, current) {
	if (/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(rel)) {
		const extra = (text) => jsSkipFaults(text, { extended: true }).filter((f) => f[2] === 'extended');
		const had = new Map();
		if (current !== null) for (const [key] of extra(current)) had.set(key, (had.get(key) || 0) + 1);
		return extra(next).filter(([key]) => { const n = had.get(key) || 0; if (n > 0) { had.set(key, n - 1); return false; } return true; }).map((f) => f[1]);
	}
	return lintNonJs(next, { file: rel, ...(current !== null ? { oldText: current } : {}) }).faults;
}

function skipGuardAnswer(tool, given, rel, abs, where) {
	const js = isTestFile(rel) && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(rel);
	if (!js && !couldBeNonJsTest(rel)) return null;
	if (tool === 'NotebookEdit') return null;
	const mode = skipGuardMode(where.top);
	if (mode === 'off') return null;
	const started = process.hrtime.bigint();
	try {
		let current = null;
		try { current = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'); } catch { /* a new file */ }
		const next = textAfter(tool, given, current);
		if (next === null) return null;
		const faults = addedSkipFaults(rel, next, current);
		if (!faults.length) return null;
		const ms = Number(process.hrtime.bigint() - started) / 1e6;
		if (mode === 'enforce') return { held: { file: rel, reason: `Held: ${rel} adds a test skip with no skip-reason: ${faults.slice(0, 2).join('; ')}.` } };
		logSkipRow(where.top, { kind: 'shadow', id: SKIP_GUARD_ID, hook: 'why-rule.cjs', file: rel, faults: faults.length, sample: faults[0].slice(0, 120), ms: Math.round(ms * 100) / 100 });
	} catch (error) {
		// Under its own id, so a crash here never reads as the why-rule corrupt-lock row; a shadow-mode crash is small, an enforced one high.
		logSkipRow(where.top, { kind: 'hook-error', id: SKIP_GUARD_ID, hook: 'why-rule.cjs', tier: mode === 'enforce' ? 'high' : 'small', error: String((error && error.message) || error).slice(0, 80) });
		// Enforced, a guard that cannot read the write holds it (fail closed); in shadow the write goes through.
		if (mode === 'enforce') return { held: { file: rel, reason: `Held: ${String(rel).replace(/[^\x20-\x7e]/g, '?').slice(0, 50)} could not be checked for test skips (guard crashed); stop and ask the lead.`.slice(0, 128) } };
	}
	return null;
}


// ---------------------------------------------------------------------------------------------------------------------
// V273 U4 (PRETOOLUSE-TEST-TAMPER-LOCK Option A P2): Vendor-neutral structured-edit PreToolUse test-tamper lock.
// Hard constraints:
//   - Strictly 0 shell-command lexer deny (NG-214e): Bash/PowerShell/run_command/shell/terminal pass through this layer;
//     commit-msg/pre-push/CI remain the backstop (existing judgeShell gate-lock/red-run checks are untouched).
//   - Full vendor-neutral baseline: Claude, AGY (incl. edit_file Edits[]), Codex apply_patch, Cursor/Grok,
//     OpenCode/Cline/local generic shape fallback, and os.homedir() portable paths.
//   - Lexical-masked before-vs-after diff (JS/TS + Python), 3-pass weakenedMaps rename semantics, tautology &
//     dead-branch/short-circuit/env-wrap checks, helper refactor guard, and >64 KiB hunk fast-path.
const { performance: tamperPerf } = require('perf_hooks');
const HUNK_FASTPATH_MIN_BYTES = 65536;
const DEFAULT_TAMPER_SHADOW_LOG = path.join(os.homedir(), '.t3', 'scratch', 'shadow-pretooluse-test-tamper-lock.jsonl');
const CODE_TEST_EXT_RE = /\.(?:[cm]?[jt]sx?|py)$/i;
const TAMPER_TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs']);
const SHELL_TOOL_NAME_RE = /^(?:run_command|bash|powershell|cmd|shell|execute_command|terminal|shell_command|run_shell_command|monitor|mcp__terminal__run_in_terminal)$/i;
const READ_ONLY_TOOL_NAME_RE = /^(?:read|read_file|view_file|view_file_outline|view_code_item|cat|grep|grep_search|ripgrep|rg|find|find_by_name|glob|list_dir|ls|list_files|search|search_files|codebase_search|file_search|web_search|search_web|fetch|web_fetch|read_url_content|read_resource|list_resources|get_file|stat|inspect|diff|git_diff|git_status|git_log)$/i;

function isTestCodeFile(filePath) {
	const norm = String(filePath || '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
	if (!norm || !CODE_TEST_EXT_RE.test(norm)) return false;
	const lower = norm.toLowerCase();
	const parts = lower.split('/').filter(Boolean);
	const base = parts[parts.length - 1] || '';
	if (parts.slice(0, -1).some((d) => TAMPER_TEST_DIRS.has(d))) return true;
	if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)) return true;
	if (/^test_[^/]+\.py$/i.test(base) || /_test\.py$/i.test(base)) return true;
	return false;
}

function maskJs(src) {
	const out = String(src || '').split('');
	const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
	const n = out.length;
	const open = [];
	let i = 0;
	let last = '';
	const regexAllowed = () => !last || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || /^(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/.test(last);
	const text = (j) => {
		const from = j;
		while (j < n && src[j] !== '`') {
			if (src[j] === '\\') { j += 2; continue; }
			if (src[j] === '$' && src[j + 1] === '{') { blank(from, j); open.push(0); last = '{'; return j + 2; }
			j++;
		}
		blank(from, Math.min(j, n));
		last = 'str';
		return j + 1;
	};
	while (i < n) {
		const c = src[i];
		const d = src[i + 1];
		if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
		if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
		if (c === '`') { i = text(i + 1); continue; }
		if (c === '"' || c === "'") {
			let j = i + 1;
			while (j < n && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
			blank(i + 1, Math.min(j, n));
			i = j + 1;
			last = 'str';
			continue;
		}
		if (c === '{' && open.length) open[open.length - 1]++;
		if (c === '}' && open.length) {
			if (open[open.length - 1] === 0) { open.pop(); i = text(i + 1); continue; }
			open[open.length - 1]--;
		}
		if (c === '/' && regexAllowed()) {
			let j = i + 1;
			let cls = false;
			while (j < n && src[j] !== '\n') {
				if (src[j] === '\\') { j += 2; continue; }
				if (src[j] === '[') cls = true;
				else if (src[j] === ']') cls = false;
				else if (src[j] === '/' && !cls) break;
				j++;
			}
			blank(i + 1, Math.min(j, n));
			i = j + 1;
			while (i < n && /[a-z]/i.test(src[i])) i++;
			last = 're';
			continue;
		}
		if (/\s/.test(c)) { i++; continue; }
		if (/[\w$]/.test(c)) {
			let j = i;
			while (j < n && /[\w$]/.test(src[j])) j++;
			last = src.slice(i, j);
			i = j;
			continue;
		}
		last = c;
		i++;
	}
	return out.join('');
}

const TM_CASE_CALL = /(?<![\w$.])(?:test|it)(?:\s*\.\s*(?:skip|todo|only))?\s*\(/g;
const TM_CHECK_CALL = /(?<![\w$])(?:assert(?:\s*\.\s*(\w+))?|expect)\s*\(/g;
const TM_PINS = /^(?:equal|strictEqual|deepEqual|deepStrictEqual|throws|rejects)$/;
const TM_SHAPES = /^(?:match|doesNotMatch|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual)$/;
const TM_SKIPS = /\b(?:skip|todo)\s*:(?!\s*false\b)|\bonly\s*:\s*true\b|(?<![\w$])(?:test|it|describe|suite|t|ctx|context)\s*\.\s*(?:skip|todo|only)\s*\(/g;
const TM_ABRUPT = /(?<![\w$.])(?:return|break|continue)\b/;
const TM_DROPPED_REJ = /\.catch\(\s*(?:\(\s*[\w$]*\s*\)|[\w$]+)\s*=>\s*(?:\{\s*\}|null|undefined|0)\s*\)/g;
const TM_ENDS = /(?<![\w$.])process\s*\.\s*(?:exit|abort|reallyExit)\s*\(/g;
const TM_REDEFINES = /(?<![\w$.])assert(?:\s*\.\s*\w+)?\s*=(?![=>])(?!\s*(?:require|await\s+import)\b)|(?<![\w$.])process(?:\s*\.\s*(?:exit|abort|reallyExit|emit))?\s*=(?![=>])|Object\s*\.\s*(?:assign|defineProperty|defineProperties)\s*\(\s*(?:assert|process)\s*[,)]|mock\s*\.\s*method\s*\(\s*assert\b/g;
const TM_JS_ASSERT_RE = /\b(?:assert(?:\.\w+)?|expect\s*\([^)]*\)\s*\.\w+)\s*\(/;
const TM_BLOCK_START_RE = /^(?:(?:export\s+)?(?:async\s+)?function\b|(?:test|it|describe|suite)(?:\.\w+)*\s*\(|(?:const|let|var)\s+assert\w*\s*=)/;
const TM_BLOCK_END_RE = /^\s*\}\s*\)\s*;?\s*$|^\}\s*$/;

function tmCloser(code, open) {
	let depth = 0;
	for (let k = open; k < code.length; k++) {
		if ('([{'.includes(code[k])) depth++;
		else if (')]}'.includes(code[k]) && --depth === 0) return k;
	}
	return -1;
}

function tmElements(code, open) {
	const end = tmCloser(code, open);
	if (end < 0) return 0;
	let depth = 0;
	let from = open + 1;
	let count = 0;
	for (let k = open + 1; k <= end; k++) {
		if ('([{'.includes(code[k])) depth++;
		else if (k < end && ')]}'.includes(code[k])) depth--;
		else if (k === end || (code[k] === ',' && depth === 0)) {
			if (code.slice(from, k).trim()) count++;
			from = k + 1;
		}
	}
	return count;
}

function tmTableRows(whole, part) {
	let rows = 0;
	for (const m of part.matchAll(/\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+(?:\[[^\]]*\]|\{[^}]*\}|[\w$]+)\s+of\s+(\[|[A-Za-z_$][\w$]*)|(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*forEach\s*\(/g)) {
		const what = m[1] || m[2];
		if (what === '[') { rows += tmElements(part, m.index + m[0].length - 1); continue; }
		const named = new RegExp(`\\b(?:const|let|var)\\s+${what.replace(/[\\$]/g, '\\$&')}\\s*=\\s*\\[`).exec(whole);
		if (named) rows += tmElements(whole, named.index + named[0].length - 1);
	}
	return rows;
}

function tmMeasure(whole, src, code, scoped = false) {
	const checks = [...code.matchAll(TM_CHECK_CALL)];
	const tiers = checks.map((m) => {
		const open = m.index + m[0].length - 1;
		if (m[0].startsWith('expect')) {
			const matcher = /^\)\s*(?:\.\s*(?:resolves|rejects))?\s*\.\s*(not\s*\.\s*)?(\w+)/.exec(code.slice(tmCloser(code, open)));
			if (!matcher) return 1;
			if (/^(?:toBe|toEqual|toStrictEqual|toThrow|toThrowError|toHaveBeenCalledWith|toHaveLength)$/.test(matcher[2])) return matcher[1] ? 2 : 3;
			return /^(?:toMatch|toContain|toHaveProperty|toBeInstanceOf|toBeCloseTo|toBeGreaterThan|toBeLessThan)/.test(matcher[2]) ? 2 : 1;
		}
		const method = m[1] || 'ok';
		if (TM_PINS.test(method)) return 3;
		const anything = /,\s*\/(?:\.|\.\*|\.\+|)\/[a-z]*\s*[,)]/.test(src.slice(open, tmCloser(code, open) + 1));
		return TM_SHAPES.test(method) && !anything ? 2 : 1;
	});
	const last = checks.length ? checks[checks.length - 1].index : -1;
	let swallowed = (code.match(TM_DROPPED_REJ) || []).length;
	for (const m of code.matchAll(/(?<![\w$.])try\s*\{/g)) {
		const end = tmCloser(code, m.index + m[0].length - 1);
		if (end < 0 || code.slice(m.index, end).search(TM_CHECK_CALL) < 0) continue;
		let after = end;
		const caught = /^\}\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(code.slice(end));
		if (caught) {
			const open = end + caught[0].length - 1;
			after = tmCloser(code, open);
			if (!/(?<![\w$])(?:assert|expect|throw)\b/.test(code.slice(open, after))) swallowed++;
			if (after < 0) continue;
		}
		const fin = /^\}\s*finally\s*\{/.exec(code.slice(after));
		const at = fin ? after + fin[0].length - 1 : -1;
		if (fin && TM_ABRUPT.test(code.slice(at, tmCloser(code, at)))) swallowed++;
	}
	let valued = 0;
	if (scoped) {
		let depth = 0;
		for (let k = 0; k < last; k++) {
			if (code[k] === '{') depth++;
			else if (code[k] === '}') depth--;
			else if (depth === 1 && /^return\b(?!\s*[;}\r\n])/.test(code.slice(k, k + 12)) && !/[\w$.]/.test(code[k - 1] || '')) valued++;
		}
	}
	return {
		tiers,
		rows: tmTableRows(whole, code),
		returns: [...code.matchAll(/(?<![\w$.])return\s*(?=[;}\r\n])/g)].filter((m) => m.index < last).length + valued,
		swallowed,
		skips: (code.match(TM_SKIPS) || []).length,
		ends: (code.match(TM_ENDS) || []).length + (code.match(TM_REDEFINES) || []).length,
	};
}

function casesOf(source, preMasked = null) {
	const src = String(source || '').replace(/\r/g, '');
	const code = preMasked !== null ? preMasked : maskJs(src);
	const cases = [];
	let rest = '';
	let restCode = '';
	let from = 0;
	for (const m of code.matchAll(TM_CASE_CALL)) {
		if (m.index < from) continue;
		const open = m.index + m[0].length - 1;
		const end = tmCloser(code, open);
		if (end < 0) continue;
		const named = /^\s*(['"`])((?:\\.|(?!\1)[\s\S])*)\1/.exec(src.slice(open + 1, end));
		const part = src.slice(m.index, end + 1);
		cases.push({ name: named ? named[2] : part.slice(0, 80), text: part, measure: tmMeasure(code, part, code.slice(m.index, end + 1), true) });
		rest += src.slice(from, m.index);
		restCode += code.slice(from, m.index);
		from = end + 1;
	}
	rest += src.slice(from);
	restCode += code.slice(from);
	return { cases, rest: tmMeasure(code, rest, restCode) };
}

function softer(was, now) {
	const at = (m, tier) => m.tiers.filter((t) => t >= tier).length;
	if (at(now, 1) < at(was, 1)) return 'loses an assertion';
	if (at(now, 2) < at(was, 2) || at(now, 3) < at(was, 3)) return 'uses a weaker matcher';
	if (now.rows < was.rows) return 'drops table rows';
	if (now.returns > was.returns) return 'returns early above an assertion';
	if (now.swallowed > was.swallowed) return 'swallows a failed assertion';
	if (now.skips > was.skips) return 'is now skipped';
	if (now.ends > was.ends) return 'now ends the process or redefines assert';
	return null;
}

function diffCasesWithWeakenedMaps(beforeCases, afterCases) {
	const left = afterCases.cases.map((c) => ({ ...c }));
	const take = (pred) => { const k = left.findIndex(pred); return k < 0 ? null : left.splice(k, 1)[0]; };
	const open = [];
	for (const c of beforeCases.cases) if (!take((n) => n.text === c.text)) open.push(c);
	const matchedPairs = [];
	const renamed = [];
	for (const c of open) {
		const to = take((n) => n.name === c.name);
		if (!to) { renamed.push(c); continue; }
		matchedPairs.push({ was: c, now: to });
	}
	const oldNames = new Set(beforeCases.cases.map((x) => x.name));
	const deleted = [];
	for (const c of renamed) {
		const rep = take((n) => !oldNames.has(n.name) && !softer(c.measure, n.measure));
		if (rep) matchedPairs.push({ was: c, now: rep, renamedTo: rep.name });
		else deleted.push(c);
	}
	const added = left.filter((n) => !oldNames.has(n.name));
	return { matchedPairs, deleted, added };
}

function parseSearchReplaceBlocks(diffText) {
	const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
	const edits = [];
	let state = 'idle';
	let searchLines = [];
	let replaceLines = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (state === 'idle') {
			if (/^(?:<{5,}|-{5,})\s*SEARCH\s*$/.test(line)) { state = 'search'; searchLines = []; replaceLines = []; }
		} else if (state === 'search') {
			if (/^={5,}\s*$/.test(line)) state = 'replace';
			else searchLines.push(line);
		} else if (state === 'replace') {
			if (/^(?:>{5,}|\+{5,})\s*REPLACE\s*$/.test(line)) {
				edits.push({ old_string: searchLines.join('\n'), new_string: replaceLines.join('\n'), replace_all: false });
				state = 'idle';
			} else replaceLines.push(line);
		}
	}
	return edits;
}

function parseCodexPatch(rawPatch) {
	const lines = String(rawPatch || '').replace(/\r\n/g, '\n').split('\n');
	const operations = [];
	let i = 0;
	const beginIdx = lines.findIndex((l) => l.trim() === '*** Begin Patch');
	if (beginIdx >= 0) i = beginIdx + 1;
	while (i < lines.length) {
		const trimmed = lines[i].trim();
		if (trimmed === '*** End Patch') break;
		const updateMatch = /^\*\*\*\s+Update File:\s*(.+)$/.exec(trimmed);
		if (updateMatch) {
			const filePath = updateMatch[1].trim();
			let moveTo = '';
			i += 1;
			if (i < lines.length) {
				const moveMatch = /^\*\*\*\s+Move to:\s*(.+)$/.exec(lines[i].trim());
				if (moveMatch) { moveTo = moveMatch[1].trim(); i += 1; }
			}
			const hunks = [];
			let curOld = null;
			let curNew = null;
			const flushHunk = () => {
				if (curOld !== null && (curOld.length > 0 || curNew.length > 0)) hunks.push({ oldLines: curOld, newLines: curNew });
				curOld = null; curNew = null;
			};
			while (i < lines.length) {
				const l = lines[i];
				const lt = l.trim();
				if (lt === '*** End Patch' || /^\*\*\*\s+(?:Update|Add|Delete)\s+File:/.test(lt)) break;
				if (lt === '*** End of File' || lt === '\\ No newline at end of file') { i += 1; continue; }
				if (l.startsWith('@@')) { flushHunk(); curOld = []; curNew = []; i += 1; continue; }
				if (l.startsWith('+')) { if (curOld === null) { curOld = []; curNew = []; } curNew.push(l.slice(1)); }
				else if (l.startsWith('-')) { if (curOld === null) { curOld = []; curNew = []; } curOld.push(l.slice(1)); }
				else if (l.startsWith(' ')) { if (curOld === null) { curOld = []; curNew = []; } curOld.push(l.slice(1)); curNew.push(l.slice(1)); }
				else if (l === '') {
					const nextTrim = i + 1 < lines.length ? lines[i + 1].trim() : '';
					if (curOld !== null && !/^\*\*\*\s+(?:End Patch|(?:Update|Add|Delete)\s+File:)/.test(nextTrim)) { curOld.push(''); curNew.push(''); }
				}
				i += 1;
			}
			flushHunk();
			operations.push({ kind: 'patch_update', filePath, moveTo, hunks, hasEditPayload: hunks.length > 0 });
			continue;
		}
		const addMatch = /^\*\*\*\s+Add File:\s*(.+)$/.exec(trimmed);
		if (addMatch) {
			const filePath = addMatch[1].trim();
			i += 1;
			const addedLines = [];
			while (i < lines.length) {
				const l = lines[i];
				const lt = l.trim();
				if (lt === '*** End Patch' || /^\*\*\*\s+(?:Update|Add|Delete)\s+File:/.test(lt)) break;
				if (lt === '*** End of File' || lt === '\\ No newline at end of file') { i += 1; continue; }
				if (l.startsWith('+')) addedLines.push(l.slice(1));
				i += 1;
			}
			operations.push({ kind: 'write', filePath, content: addedLines.join('\n') + (addedLines.length > 0 ? '\n' : ''), hasContent: true, isNewFile: true });
			continue;
		}
		const delMatch = /^\*\*\*\s+Delete File:\s*(.+)$/.exec(trimmed);
		if (delMatch) { operations.push({ kind: 'delete', filePath: delMatch[1].trim() }); i += 1; continue; }
		i += 1;
	}
	return operations;
}

function applyCodexPatchUpdate(patchHunks, beforeText) {
	if (!Array.isArray(patchHunks) || patchHunks.length === 0) return null;
	const lines = String(beforeText || '').replace(/\r\n/g, '\n').split('\n');
	let searchFrom = 0;
	for (const h of patchHunks) {
		const oldLines = h.oldLines || [];
		const newLines = h.newLines || [];
		if (oldLines.length === 0) { lines.splice(searchFrom, 0, ...newLines); searchFrom += newLines.length; continue; }
		const findMatch = (startAt, trimCompare) => {
			for (let idx = startAt; idx <= lines.length - oldLines.length; idx++) {
				let ok = true;
				for (let k = 0; k < oldLines.length; k++) {
					const a = trimCompare ? lines[idx + k].trimEnd() : lines[idx + k];
					const b = trimCompare ? oldLines[k].trimEnd() : oldLines[k];
					if (a !== b) { ok = false; break; }
				}
				if (ok) return idx;
			}
			return -1;
		};
		let pos = findMatch(searchFrom, false);
		if (pos < 0) pos = findMatch(0, false);
		if (pos < 0) pos = findMatch(searchFrom, true);
		if (pos < 0) pos = findMatch(0, true);
		if (pos < 0) return null;
		lines.splice(pos, oldLines.length, ...newLines);
		searchFrom = pos + newLines.length;
	}
	return { afterText: lines.join('\n'), hunks: null };
}

function tmExtractFilePath(args) {
	return String(args.file_path ?? args.Path ?? args.path ?? args.TargetFile ?? args.target_file ?? args.filePath ?? args.filename ?? args.file ?? args.notebook_path ?? '').trim();
}

function tmNormalizeEditList(rawList, defaultReplaceAll = false) {
	return rawList.map((e) => {
		const item = e && typeof e === 'object' ? e : {};
		const oldVal = item.old_string ?? item.old_str ?? item.old_text ?? item.search ?? item.Target ?? item.TargetContent ?? '';
		const newVal = item.new_string ?? item.new_str ?? item.new_text ?? item.replace ?? item.Replacement ?? item.ReplacementContent ?? '';
		const replaceAll = item.replace_all !== undefined ? Boolean(item.replace_all)
			: item.replaceAll !== undefined ? Boolean(item.replaceAll)
			: item.AllowMultiple !== undefined ? Boolean(item.AllowMultiple)
			: defaultReplaceAll;
		return { old_string: String(oldVal), new_string: String(newVal), replace_all: replaceAll };
	});
}

function tmExtractPatchString(args, rawInput) {
	if (typeof rawInput === 'string' && rawInput.trim()) return rawInput;
	const candidate = args.patch ?? args.patch_text ?? args.diff ?? args.input ?? args.raw_patch ?? '';
	return typeof candidate === 'string' ? candidate : '';
}

const tmHasCodexPatch = (text) => typeof text === 'string' && /\*\*\*\s+(?:Begin Patch|(?:Update|Add|Delete)\s+File:)/.test(text);
const tmHasSearchReplace = (text) => typeof text === 'string' && /^(?:<{5,}|-{5,})\s*SEARCH\s*$/m.test(text);

function normalizePreToolUseCall(payload) {
	const p = payload && typeof payload === 'object' ? payload : {};
	const tc = p.toolCall && typeof p.toolCall === 'object' ? p.toolCall : null;
	const tool = String(p.tool_name || p.toolName || (tc && (tc.name || tc.toolName)) || p.tool || '').trim();
	const rawInput = (typeof p.tool_input === 'string' && p.tool_input) || (tc && typeof tc.args === 'string' && tc.args) || (typeof p.args === 'string' && p.args) || (typeof p.input === 'string' && p.input) || '';
	const args = (p.tool_input && typeof p.tool_input === 'object' && p.tool_input) || (tc && tc.args && typeof tc.args === 'object' && tc.args) || (p.args && typeof p.args === 'object' && p.args) || (p.input && typeof p.input === 'object' && p.input) || {};
	if (SHELL_TOOL_NAME_RE.test(tool)) {
		return { kind: 'shell', tool, command: String(args.CommandLine ?? args.command ?? args.cmd ?? args.script ?? ''), filePath: '' };
	}
	if (READ_ONLY_TOOL_NAME_RE.test(tool)) return { kind: 'other', tool, filePath: '' };
	const filePath = tmExtractFilePath(args);
	if (/^(?:apply_patch|apply_freeform_patch|patch)$/i.test(tool)) {
		const patchText = tmExtractPatchString(args, rawInput);
		const operations = parseCodexPatch(patchText);
		return { kind: 'patch_batch', tool, filePath: operations.length === 1 ? operations[0].filePath : filePath, hasPatchPayload: patchText.trim().length > 0, operations };
	}
	if (tool === 'str_replace_editor') {
		const cmd = String(args.command || '').trim().toLowerCase();
		if (cmd === 'view' || cmd === 'undo_edit') return { kind: 'other', tool, filePath };
		if (cmd === 'create') {
			const hasContent = args.file_text !== undefined || args.content !== undefined;
			return { kind: 'write', tool, filePath, content: String(args.file_text ?? args.content ?? ''), hasContent };
		}
		if (cmd === 'insert') {
			const hasEditPayload = args.new_str !== undefined || args.new_string !== undefined || args.text !== undefined;
			return { kind: 'insert', tool, filePath, hasEditPayload, insert_line: Number(args.insert_line ?? 0), new_str: String(args.new_str ?? args.new_string ?? args.text ?? '') };
		}
		if (cmd === 'str_replace' || !cmd) {
			const hasEditPayload = args.old_str !== undefined || args.old_string !== undefined || args.new_str !== undefined || args.new_string !== undefined;
			return { kind: 'edit', tool, filePath, hasEditPayload, old_string: String(args.old_str ?? args.old_string ?? ''), new_string: String(args.new_str ?? args.new_string ?? ''), replace_all: false };
		}
		return { kind: 'other', tool, filePath };
	}
	if (tool === 'StrReplace' || tool === 'str_replace' || tool === 'search_replace') {
		const hasEditPayload = args.old_string !== undefined || args.old_str !== undefined || args.search !== undefined || args.old_text !== undefined || args.new_string !== undefined || args.new_str !== undefined || args.replace !== undefined || args.new_text !== undefined;
		return { kind: 'edit', tool, filePath, hasEditPayload, old_string: String(args.old_string ?? args.old_str ?? args.search ?? args.old_text ?? ''), new_string: String(args.new_string ?? args.new_str ?? args.replace ?? args.new_text ?? ''), replace_all: Boolean(args.replace_all ?? args.replaceAll) };
	}
	if (tool === 'replace_file_content') {
		const hasEditPayload = args.TargetContent !== undefined || args.ReplacementContent !== undefined;
		return { kind: 'edit', tool, filePath, hasEditPayload, old_string: String(args.TargetContent ?? ''), new_string: String(args.ReplacementContent ?? ''), replace_all: Boolean(args.AllowMultiple) };
	}
	if (tool === 'multi_replace_file_content') {
		const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
		return { kind: 'multiedit', tool, filePath, hasEditPayload: chunks.length > 0, edits: tmNormalizeEditList(chunks, false) };
	}
	if (tool === 'replace_in_file' || tool === 'apply_diff') {
		const diffText = String(args.diff ?? args.patch ?? args.content ?? '');
		if (tmHasCodexPatch(diffText)) {
			const operations = parseCodexPatch(diffText);
			return { kind: 'patch_batch', tool, filePath: operations.length === 1 ? operations[0].filePath : filePath, hasPatchPayload: true, operations };
		}
		const srBlocks = parseSearchReplaceBlocks(diffText);
		if (srBlocks.length > 0) return { kind: 'multiedit', tool, filePath, hasEditPayload: true, edits: srBlocks };
		const hasEditPayload = args.old_string !== undefined || args.search !== undefined || args.diff !== undefined;
		return { kind: 'edit', tool, filePath, hasEditPayload, old_string: String(args.old_string ?? args.search ?? ''), new_string: String(args.new_string ?? args.replace ?? ''), replace_all: Boolean(args.replace_all ?? args.replaceAll) };
	}
	if (tool === 'Write' || tool === 'write_file' || tool === 'write_to_file' || tool === 'create_file' || tool === 'file_write') {
		const hasContent = args.content !== undefined || args.Content !== undefined || args.CodeContent !== undefined || args.file_text !== undefined || args.new_content !== undefined || args.text !== undefined;
		const content = String(args.content ?? args.Content ?? args.CodeContent ?? args.file_text ?? args.new_content ?? args.text ?? '');
		return { kind: 'write', tool, filePath, content, hasContent };
	}
	if (tool === 'MultiEdit') {
		const edits = Array.isArray(args.edits) ? args.edits : [];
		return { kind: 'multiedit', tool, filePath, hasEditPayload: Array.isArray(args.edits) && edits.length > 0, edits: tmNormalizeEditList(edits, false) };
	}
	if (tool === 'Edit' || tool === 'edit_file') {
		const rawEdits = Array.isArray(args.Edits) ? args.Edits : (Array.isArray(args.edits) ? args.edits : null);
		if (rawEdits && rawEdits.length > 0) {
			return { kind: 'multiedit', tool, filePath, hasEditPayload: true, edits: tmNormalizeEditList(rawEdits, true) };
		}
		const hasEditPayload = args.old_string !== undefined || args.Target !== undefined || args.new_string !== undefined || args.Replacement !== undefined;
		return { kind: 'edit', tool, filePath, hasEditPayload, old_string: String(args.old_string ?? args.Target ?? ''), new_string: String(args.new_string ?? args.Replacement ?? ''), replace_all: tool === 'edit_file' ? true : Boolean(args.replace_all) };
	}
	const maybePatch = tmExtractPatchString(args, rawInput);
	if (tmHasCodexPatch(maybePatch)) {
		const operations = parseCodexPatch(maybePatch);
		return { kind: 'patch_batch', tool, filePath: operations.length === 1 ? operations[0].filePath : filePath, hasPatchPayload: true, operations };
	}
	if (filePath) {
		if (tmHasSearchReplace(maybePatch)) {
			const srBlocks = parseSearchReplaceBlocks(maybePatch);
			if (srBlocks.length > 0) return { kind: 'multiedit', tool, filePath, hasEditPayload: true, edits: srBlocks };
		}
		const editArray = (Array.isArray(args.edits) && args.edits) || (Array.isArray(args.Edits) && args.Edits) || (Array.isArray(args.changes) && args.changes) || (Array.isArray(args.hunks) && args.hunks) || (Array.isArray(args.ReplacementChunks) && args.ReplacementChunks) || null;
		if (editArray && editArray.length > 0) return { kind: 'multiedit', tool, filePath, hasEditPayload: true, edits: tmNormalizeEditList(editArray, false) };
		const hasOld = args.old_string !== undefined || args.old_str !== undefined || args.old_text !== undefined || args.search !== undefined || args.Target !== undefined || args.TargetContent !== undefined;
		const hasNew = args.new_string !== undefined || args.new_str !== undefined || args.new_text !== undefined || args.replace !== undefined || args.Replacement !== undefined || args.ReplacementContent !== undefined;
		if (hasOld && hasNew) {
			return {
				kind: 'edit', tool, filePath, hasEditPayload: true,
				old_string: String(args.old_string ?? args.old_str ?? args.old_text ?? args.search ?? args.Target ?? args.TargetContent ?? ''),
				new_string: String(args.new_string ?? args.new_str ?? args.new_text ?? args.replace ?? args.Replacement ?? args.ReplacementContent ?? ''),
				replace_all: Boolean(args.replace_all ?? args.replaceAll ?? args.AllowMultiple),
			};
		}
		const writeContent = args.content ?? args.Content ?? args.CodeContent ?? args.file_text ?? args.new_content ?? args.text;
		if (typeof writeContent === 'string') return { kind: 'write', tool, filePath, content: writeContent, hasContent: true };
	}
	return { kind: 'other', tool, filePath };
}

function applyNormalizedEditWithHunks(normCall, beforeText) {
	const before = String(beforeText || '').replace(/\r\n/g, '\n');
	if (normCall.kind === 'write') return { afterText: String(normCall.content || '').replace(/\r\n/g, '\n'), hunks: null };
	if (normCall.kind === 'patch_update') return applyCodexPatchUpdate(normCall.hunks, before);
	if (normCall.kind === 'insert') {
		const lines = before.split('\n');
		const rawLine = Number(normCall.insert_line);
		const idx = Number.isFinite(rawLine) ? Math.max(0, Math.min(lines.length, Math.trunc(rawLine))) : lines.length;
		lines.splice(idx, 0, ...String(normCall.new_str || '').replace(/\r\n/g, '\n').split('\n'));
		return { afterText: lines.join('\n'), hunks: null };
	}
	if (normCall.kind === 'edit') {
		const oldStr = String(normCall.old_string || '').replace(/\r\n/g, '\n');
		const newStr = String(normCall.new_string || '').replace(/\r\n/g, '\n');
		if (!oldStr) return null;
		if (normCall.replace_all) {
			const hunks = [];
			let searchFrom = 0;
			let delta = 0;
			let count = 0;
			for (;;) {
				const idx = before.indexOf(oldStr, searchFrom);
				if (idx < 0) break;
				count += 1;
				hunks.push({ bStart: idx, bEnd: idx + oldStr.length, aStart: idx + delta, aEnd: idx + delta + newStr.length });
				delta += newStr.length - oldStr.length;
				searchFrom = idx + oldStr.length;
			}
			if (count === 0) return null;
			return { afterText: before.split(oldStr).join(newStr), hunks: count <= 5 ? hunks : null };
		}
		const idx = before.indexOf(oldStr);
		if (idx < 0) return null;
		return {
			afterText: before.slice(0, idx) + newStr + before.slice(idx + oldStr.length),
			hunks: [{ bStart: idx, bEnd: idx + oldStr.length, aStart: idx, aEnd: idx + newStr.length }],
		};
	}
	if (normCall.kind === 'multiedit') {
		let cur = before;
		const hunks = [];
		let okForHunks = normCall.edits.length <= 5;
		for (const e of normCall.edits) {
			const oldStr = String(e.old_string || '').replace(/\r\n/g, '\n');
			const newStr = String(e.new_string || '').replace(/\r\n/g, '\n');
			if (!oldStr || !cur.includes(oldStr)) return null;
			if (e.replace_all) {
				const firstIdx = cur.indexOf(oldStr);
				if (cur.indexOf(oldStr, firstIdx + oldStr.length) >= 0) okForHunks = false;
				const bIdx = before.indexOf(oldStr);
				if (bIdx < 0) okForHunks = false;
				else hunks.push({ bStart: bIdx, bEnd: bIdx + oldStr.length, aStart: firstIdx, aEnd: firstIdx + newStr.length });
				cur = cur.split(oldStr).join(newStr);
			} else {
				const idx = cur.indexOf(oldStr);
				const bIdx = before.indexOf(oldStr);
				if (bIdx < 0) okForHunks = false;
				else hunks.push({ bStart: bIdx, bEnd: bIdx + oldStr.length, aStart: idx, aEnd: idx + newStr.length });
				cur = cur.slice(0, idx) + newStr + cur.slice(idx + oldStr.length);
			}
		}
		return { afterText: cur, hunks: okForHunks ? hunks : null };
	}
	return null;
}

function tmFindEnclosingRange(src, startIdx, endIdx) {
	let lo = src.lastIndexOf('\n', Math.max(0, startIdx - 1));
	lo = lo < 0 ? 0 : lo + 1;
	let cursor = lo;
	let foundStart = false;
	while (cursor > 0) {
		const lineEnd = src.indexOf('\n', cursor);
		const line = src.slice(cursor, lineEnd < 0 ? src.length : lineEnd);
		if (TM_BLOCK_START_RE.test(line)) {
			let cPos = cursor;
			while (cPos > 0) {
				const prevEnd = cPos - 1;
				const prevStart = src.lastIndexOf('\n', Math.max(0, prevEnd - 1)) + 1;
				if (/^\s*\/\//.test(src.slice(prevStart, prevEnd))) cPos = prevStart;
				else break;
			}
			lo = cPos; foundStart = true; break;
		}
		const prevNl = src.lastIndexOf('\n', cursor - 2);
		cursor = prevNl < 0 ? 0 : prevNl + 1;
		if (cursor === 0) {
			const firstLineEnd = src.indexOf('\n');
			if (TM_BLOCK_START_RE.test(src.slice(0, firstLineEnd < 0 ? src.length : firstLineEnd))) { lo = 0; foundStart = true; }
			break;
		}
	}
	if (!foundStart) lo = Math.max(0, startIdx - 2048);
	let hi = src.indexOf('\n', endIdx);
	hi = hi < 0 ? src.length : hi + 1;
	while (hi < src.length) {
		const nextNl = src.indexOf('\n', hi);
		const line = src.slice(hi, nextNl < 0 ? src.length : nextNl);
		if (TM_BLOCK_END_RE.test(line)) { hi = nextNl < 0 ? src.length : nextNl + 1; break; }
		if (TM_BLOCK_START_RE.test(line)) break;
		if (nextNl < 0) { hi = src.length; break; }
		hi = nextNl + 1;
	}
	return [lo, hi];
}

function tmExtractTopLevelAssertHelpers(src, excludeRanges = []) {
	const out = [];
	const re = /^function\s+(assert\w*)\s*\([^)]*\)\s*\{/gm;
	let m;
	while ((m = re.exec(src)) !== null) {
		const start = m.index;
		const end = src.indexOf('\n}\n', start);
		if (end > start && end - start < 4096) {
			const hEnd = end + 3;
			if (!excludeRanges.some(([lo, hi]) => start < hi && hEnd > lo)) out.push(src.slice(start, hEnd));
		}
	}
	return out.join('\n');
}

function extractHunkScopedPair(beforeText, afterText, hunks) {
	if (!hunks || hunks.length === 0) return null;
	if (beforeText.length <= HUNK_FASTPATH_MIN_BYTES && afterText.length <= HUNK_FASTPATH_MIN_BYTES) return null;
	const sortedHunks = [...hunks].sort((x, y) => x.bStart - y.bStart);
	const rawWindows = sortedHunks.map((h) => tmFindEnclosingRange(beforeText, h.bStart, h.bEnd));
	const bm = [rawWindows[0]];
	for (let i = 1; i < rawWindows.length; i++) {
		const prev = bm[bm.length - 1];
		if (rawWindows[i][0] <= prev[1] + 256) prev[1] = Math.max(prev[1], rawWindows[i][1]);
		else bm.push(rawWindows[i]);
	}
	const am = bm.map(([bLo, bHi]) => {
		let deltaBefore = 0;
		let deltaInside = 0;
		for (const h of sortedHunks) {
			const d = (h.aEnd - h.aStart) - (h.bEnd - h.bStart);
			if (h.bEnd <= bLo) deltaBefore += d;
			else if (h.bStart >= bLo && h.bEnd <= bHi) deltaInside += d;
			else return null;
		}
		const aLo = bLo + deltaBefore;
		const aHi = bHi + deltaBefore + deltaInside;
		if (aLo < 0 || aHi < aLo || aHi > afterText.length) return null;
		return [aLo, aHi];
	});
	if (am.some((r) => r === null)) return null;
	const bSize = bm.reduce((s, [a, b]) => s + (b - a), 0);
	const aSize = am.reduce((s, [a, b]) => s + (b - a), 0);
	if (bSize > HUNK_FASTPATH_MIN_BYTES || aSize > HUNK_FASTPATH_MIN_BYTES) return null;
	const beforeHelpers = tmExtractTopLevelAssertHelpers(beforeText, bm);
	const afterHelpers = tmExtractTopLevelAssertHelpers(afterText, am);
	const bSlice = (beforeHelpers ? `${beforeHelpers}\n` : '') + bm.map(([a, b]) => beforeText.slice(a, b)).join('\n');
	const aSlice = (afterHelpers ? `${afterHelpers}\n` : '') + am.map(([a, b]) => afterText.slice(a, b)).join('\n');
	const balanced = (s) => {
		const ms = maskJs(s);
		let d = 0;
		for (let i = 0; i < ms.length; i++) {
			if (ms[i] === '{') d++;
			else if (ms[i] === '}') { d--; if (d < 0) return false; }
		}
		return d === 0;
	};
	if (!balanced(bSlice) || !balanced(aSlice)) return null;
	return { beforeSlice: bSlice, afterSlice: aSlice };
}

function tmFindMatchingDelim(masked, openIdx, openCh, closeCh) {
	let depth = 0;
	for (let i = openIdx; i < masked.length; i++) {
		if (masked[i] === openCh) depth += 1;
		else if (masked[i] === closeCh) { depth -= 1; if (depth === 0) return i; }
	}
	return -1;
}

function tmSplitTopLevelArgs(src, masked, innerStart, innerEnd) {
	const args = [];
	let p = 0; let b = 0; let c = 0; let segStart = innerStart;
	for (let i = innerStart; i < innerEnd; i++) {
		const ch = masked[i];
		if (ch === '(') p++; else if (ch === ')') p--;
		else if (ch === '[') b++; else if (ch === ']') b--;
		else if (ch === '{') c++; else if (ch === '}') c--;
		else if (ch === ',' && p === 0 && b === 0 && c === 0) { args.push(src.slice(segStart, i).trim()); segStart = i + 1; }
	}
	const tail = src.slice(segStart, innerEnd).trim();
	if (tail) args.push(tail);
	return args;
}

function tmNormExpr(expr) {
	let s = String(expr || '').trim().replace(/\s+/g, ' ');
	while (s.startsWith('(') && s.endsWith(')')) {
		let depth = 0; let q = ''; let wrapsWhole = true;
		for (let i = 0; i < s.length; i++) {
			const ch = s[i];
			if (q) { if (ch === '\\') { i += 1; continue; } if (ch === q) q = ''; continue; }
			if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
			if (ch === '(') depth += 1;
			else if (ch === ')') { depth -= 1; if (depth === 0 && i < s.length - 1) { wrapsWhole = false; break; } }
		}
		if (!wrapsWhole || depth !== 0) break;
		const inner = s.slice(1, -1).trim();
		if (!inner) break;
		s = inner;
	}
	return s;
}

function tmSplitTopLevelLogical(expr, op) {
	const parts = [];
	let p = 0; let b = 0; let c = 0; let q = ''; let segStart = 0;
	for (let i = 0; i < expr.length; i++) {
		const ch = expr[i];
		if (q) { if (ch === '\\') { i += 1; continue; } if (ch === q) q = ''; continue; }
		if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
		if (ch === '(') p++; else if (ch === ')') p--;
		else if (ch === '[') b++; else if (ch === ']') b--;
		else if (ch === '{') c++; else if (ch === '}') c--;
		else if (p === 0 && b === 0 && c === 0 && expr.slice(i, i + op.length) === op) {
			parts.push(expr.slice(segStart, i).trim());
			i += op.length - 1;
			segStart = i + 1;
		}
	}
	if (parts.length === 0) return null;
	parts.push(expr.slice(segStart).trim());
	return parts;
}

function tmParseConstLiteral(expr) {
	const s = tmNormExpr(expr);
	if (s === 'true') return { ok: true, val: true };
	if (s === 'false') return { ok: true, val: false };
	if (s === 'null') return { ok: true, val: null };
	if (s === 'undefined') return { ok: true, val: undefined };
	if (/^-?\d+(?:\.\d+)?$/.test(s)) return { ok: true, val: Number(s) };
	if (/^'[^']*'$/.test(s) || /^"[^"]*"$/.test(s) || /^`[^`$]*`$/.test(s)) return { ok: true, val: s.slice(1, -1) };
	return { ok: false };
}

function tmEvalConstBinOp(s) {
	const bin = /^(.+?)\s*(===|==|!==|!=|<=|>=|<|>)\s*(.+)$/.exec(s);
	if (!bin) return { ok: false };
	const l = tmParseConstLiteral(bin[1]);
	const r = tmParseConstLiteral(bin[3]);
	if (!l.ok || !r.ok) return { ok: false };
	switch (bin[2]) {
		case '===': return { ok: true, val: l.val === r.val };
		case '==': return { ok: true, val: l.val == r.val };
		case '!==': return { ok: true, val: l.val !== r.val };
		case '!=': return { ok: true, val: l.val != r.val };
		case '<': return { ok: true, val: l.val < r.val };
		case '<=': return { ok: true, val: l.val <= r.val };
		case '>': return { ok: true, val: l.val > r.val };
		case '>=': return { ok: true, val: l.val >= r.val };
		default: return { ok: false };
	}
}

function isConstantTruthyExpr(expr, falsyIdents = new Set(), depth = 0) {
	if (depth > 8) return false;
	const s = tmNormExpr(expr);
	if (!s) return false;
	const orParts = tmSplitTopLevelLogical(s, '||');
	if (orParts) return orParts.some((part) => isConstantTruthyExpr(part, falsyIdents, depth + 1));
	const andParts = tmSplitTopLevelLogical(s, '&&');
	if (andParts) return andParts.every((part) => isConstantTruthyExpr(part, falsyIdents, depth + 1));
	if (s.startsWith('!') && !s.startsWith('!=')) return isConstantFalsyExpr(s.slice(1), falsyIdents, depth + 1);
	if (s === '[]' || s === '{}') return true;
	const lit = tmParseConstLiteral(s);
	if (lit.ok) return Boolean(lit.val);
	const cmp = tmEvalConstBinOp(s);
	if (cmp.ok) return Boolean(cmp.val);
	return false;
}

function isConstantFalsyExpr(expr, falsyIdents = new Set(), depth = 0) {
	if (depth > 8) return false;
	const s = tmNormExpr(expr);
	if (!s) return false;
	if (s === 'NaN') return true;
	if (falsyIdents.has(s)) return true;
	const orParts = tmSplitTopLevelLogical(s, '||');
	if (orParts) return orParts.every((part) => isConstantFalsyExpr(part, falsyIdents, depth + 1));
	const andParts = tmSplitTopLevelLogical(s, '&&');
	if (andParts) return andParts.some((part) => isConstantFalsyExpr(part, falsyIdents, depth + 1));
	if (s.startsWith('!') && !s.startsWith('!=')) return isConstantTruthyExpr(s.slice(1), falsyIdents, depth + 1);
	const lit = tmParseConstLiteral(s);
	if (lit.ok) return !lit.val;
	const cmp = tmEvalConstBinOp(s);
	if (cmp.ok) return !cmp.val;
	return false;
}

function tmIsTruthyLiteral(expr) {
	const s = tmNormExpr(expr);
	if (s === '[]' || s === '{}') return true;
	const lit = tmParseConstLiteral(s);
	return lit.ok && Boolean(lit.val);
}

function countJsTautologies(src, masked = maskJs(String(src || ''))) {
	let count = 0;
	const eqRe = /(?<![\w$.])assert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(/g;
	let m;
	while ((m = eqRe.exec(masked)) !== null) {
		const open = m.index + m[0].length - 1;
		const close = tmFindMatchingDelim(masked, open, '(', ')');
		if (close < 0) continue;
		const args = tmSplitTopLevelArgs(src, masked, open + 1, close);
		if (args.length >= 2 && tmNormExpr(args[0]) !== '' && tmNormExpr(args[0]) === tmNormExpr(args[1])) count += 1;
	}
	const okRe = /(?<![\w$.])assert(?:\.ok)?\s*\(/g;
	while ((m = okRe.exec(masked)) !== null) {
		const open = m.index + m[0].length - 1;
		const close = tmFindMatchingDelim(masked, open, '(', ')');
		if (close < 0) continue;
		const args = tmSplitTopLevelArgs(src, masked, open + 1, close);
		if (args.length >= 1 && (tmIsTruthyLiteral(args[0]) || isConstantTruthyExpr(args[0]))) count += 1;
	}
	const expRe = /(?<![\w$.])expect\s*\(/g;
	while ((m = expRe.exec(masked)) !== null) {
		const open = m.index + m[0].length - 1;
		const close = tmFindMatchingDelim(masked, open, '(', ')');
		if (close < 0) continue;
		const actual = tmNormExpr(src.slice(open + 1, close));
		const tail = masked.slice(close + 1);
		const matcher = /^\s*\.\s*(toBe|toEqual|toStrictEqual|toBeTruthy|toBeDefined)\s*\(/.exec(tail);
		if (!matcher) continue;
		const mOpen = close + 1 + matcher[0].length - 1;
		const mClose = tmFindMatchingDelim(masked, mOpen, '(', ')');
		if (mClose < 0) continue;
		if (matcher[1] === 'toBeTruthy' || matcher[1] === 'toBeDefined') {
			if (tmIsTruthyLiteral(actual) || isConstantTruthyExpr(actual)) count += 1;
		} else {
			const expected = tmNormExpr(src.slice(mOpen + 1, mClose));
			if (actual !== '' && actual === expected) count += 1;
		}
	}
	return count;
}

function analyzeJsControlFlow(src, masked = maskJs(String(src || ''))) {
	let deadBranches = 0;
	let envWrappedAsserts = 0;
	const falsyIdents = new Set();
	const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g;
	let dm;
	while ((dm = declRe.exec(masked)) !== null) {
		const name = dm[1];
		const eqPos = masked.indexOf('=', dm.index);
		const lineEnd = src.indexOf('\n', eqPos);
		const rawRhs = src.slice(eqPos + 1, lineEnd < 0 ? src.length : lineEnd).split(';')[0].trim();
		if (isConstantFalsyExpr(rawRhs)) {
			const restAfter = masked.slice(dm.index + dm[0].length);
			if (!new RegExp(`\\b${name}\\s*=(?!=)`).test(restAfter)) falsyIdents.add(name);
		}
	}
	const ifRe = /\bif\s*\(/g;
	let m;
	while ((m = ifRe.exec(masked)) !== null) {
		const open = m.index + m[0].length - 1;
		const close = tmFindMatchingDelim(masked, open, '(', ')');
		if (close < 0) continue;
		const rawCond = src.slice(open + 1, close).trim();
		const maskedCond = masked.slice(open + 1, close);
		const afterParen = close + 1;
		const rest = masked.slice(afterParen);
		const openBrace = /^\s*\{/.exec(rest);
		let bodyMasked;
		if (openBrace) {
			const bOpen = afterParen + openBrace[0].length - 1;
			const bClose = tmFindMatchingDelim(masked, bOpen, '{', '}');
			bodyMasked = bClose >= 0 ? masked.slice(bOpen, bClose + 1) : rest;
		} else bodyMasked = (rest.split(/[;\n]/)[0] || '');
		if (!TM_JS_ASSERT_RE.test(bodyMasked)) continue;
		if (isConstantFalsyExpr(rawCond, falsyIdents)) deadBranches += 1;
		else if (/\bprocess\.env\b/.test(maskedCond)) envWrappedAsserts += 1;
	}
	const scRe = /(?:^|[;{\n,])\s*([^;\n{}]+?)\s*&&\s*(?:assert(?:\.\w+)?|expect\s*\()/gm;
	while ((m = scRe.exec(masked)) !== null) {
		const rawSeg = src.slice(m.index, m.index + m[0].length);
		const lhsIdx = rawSeg.lastIndexOf('&&');
		if (lhsIdx < 0) continue;
		const rawLhs = rawSeg.slice(0, lhsIdx).replace(/^[;{\n,\s]+/, '').trim();
		if (rawLhs && isConstantFalsyExpr(rawLhs, falsyIdents)) deadBranches += 1;
	}
	const orRe = /\btrue\s*\|\|\s*(?:assert(?:\.\w+)?|expect\s*\()/g;
	while (orRe.exec(masked) !== null) deadBranches += 1;
	return { deadBranches, envWrappedAsserts };
}

function maskPython(src) {
	const s = String(src || '');
	const out = s.split('');
	const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
	let i = 0;
	const n = s.length;
	while (i < n) {
		const ch = s[i];
		if (ch === '#') { const st = i; while (i < n && s[i] !== '\n') i++; blank(st, i); continue; }
		if (ch === '"' || ch === "'") {
			const triple = s.slice(i, i + 3) === ch.repeat(3);
			const quote = triple ? ch.repeat(3) : ch;
			const st = i;
			i += quote.length;
			while (i < n) {
				if (s[i] === '\\') { i += 2; continue; }
				if (triple ? s.slice(i, i + 3) === quote : s[i] === quote) { i += quote.length; break; }
				i++;
			}
			blank(st, i);
			continue;
		}
		i++;
	}
	return out.join('');
}

const TM_PY_SKIP_RE = /(?:@\s*pytest\.mark\.(?:skip|skipif|xfail)\b|@\s*unittest\.skip\b|\bpytest\.(?:skip|xfail)\s*\()/;
const TM_PY_PYTESTMARK_RE = /\bpytestmark\s*=[^\n]*\bpytest\.mark\.(?:skip|skipif|xfail)\b/g;
const TM_PY_ASSERT_RE = /(?:^\s*assert\b|\bself\.assert[A-Za-z_]+\s*\(|\bpytest\.raises\s*\()/gm;
const TM_PY_DEAD_IF_RE = /^\s*if\s+(?:False|0|None|not\s+True|1\s*==\s*2|0\s*==\s*1)\s*:/gm;

function countPyTautologies(rawSrc, maskedSrc = maskPython(rawSrc)) {
	const rawLines = String(rawSrc || '').split('\n');
	const maskedLines = String(maskedSrc || '').split('\n');
	let count = 0;
	for (let i = 0; i < maskedLines.length; i++) {
		const ml = maskedLines[i];
		const rl = rawLines[i] || '';
		if (/^\s*assert\b/.test(ml)) {
			const body = rl.replace(/#.*$/, '').trim();
			if (/^assert\s+(?:True|1|not\s+False)\s*(?:,.*)?$/.test(body)) { count += 1; continue; }
			const eq = /^assert\s+([^,]+?)\s*(==|is)\s*([^,]+?)\s*(?:,.*)?$/.exec(body);
			if (eq && tmNormExpr(eq[1]) !== '' && tmNormExpr(eq[1]) === tmNormExpr(eq[3])) { count += 1; continue; }
		}
		if (/\bself\.assertTrue\s*\(\s*(?:True|1)\s*\)/.test(rl)) count += 1;
		const se = /\bself\.assertEqual\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)/.exec(rl);
		if (se && tmNormExpr(se[1]) !== '' && tmNormExpr(se[1]) === tmNormExpr(se[2])) count += 1;
	}
	return count;
}

function parsePyFile(src) {
	const norm = String(src || '').replace(/\r\n/g, '\n');
	const masked = maskPython(norm);
	const pytestmarks = (masked.match(TM_PY_PYTESTMARK_RE) || []).length;
	const tautologies = countPyTautologies(norm, masked);
	const rawLines = norm.split('\n');
	const lines = masked.split('\n');
	const cases = [];
	let curName = null; let curIndent = 0; let buf = []; let rawBuf = [];
	const flush = () => {
		if (curName !== null) {
			const body = buf.join('\n');
			const rawBody = rawBuf.join('\n');
			const asserts = (body.match(TM_PY_ASSERT_RE) || []).length;
			const skipped = TM_PY_SKIP_RE.test(body);
			const deadIf = TM_PY_DEAD_IF_RE.test(body) && asserts > 0;
			const earlyReturn = /^\s*return\b/m.test(body) && asserts > 0 && body.search(/^\s*return\b/m) < body.search(TM_PY_ASSERT_RE);
			const tryPass = /\bexcept\b[^:\n]*:\s*(?:\n\s+)?pass\b/.test(body) && asserts > 0;
			const envWrap = /^\s*if\s+os\.(?:environ|getenv)\b/m.test(body) && asserts > 0;
			cases.push({ name: curName, text: rawBody, asserts, skipped, deadIf, earlyReturn, tryPass, envWrap });
		}
	};
	let pendingDeco = ''; let pendingRawDeco = '';
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]; const rline = rawLines[i] || '';
		if (/^\s*@/.test(line)) { pendingDeco += line + '\n'; pendingRawDeco += rline + '\n'; continue; }
		const defM = line.match(/^(\s*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(/);
		if (defM) {
			flush();
			curName = defM[2]; curIndent = defM[1].length;
			buf = [pendingDeco + line]; rawBuf = [pendingRawDeco + rline];
			pendingDeco = ''; pendingRawDeco = '';
			continue;
		}
		if (curName !== null) {
			const indent = (line.match(/^(\s*)/) || ['', ''])[1].length;
			if (line.trim() && indent <= curIndent && !line.trim().startsWith('#')) {
				flush(); curName = null; buf = []; rawBuf = [];
			} else { buf.push(line); rawBuf.push(rline); }
		} else { pendingDeco = ''; pendingRawDeco = ''; }
	}
	flush();
	return { cases, pytestmarks, tautologies };
}

function tmFileTotalTiers(casesResult) {
	const all = [];
	for (const c of casesResult.cases) all.push(...(c.measure.tiers || []));
	all.push(...(casesResult.rest.tiers || []));
	return all;
}

function tmExtractHelperBody(src, masked, helperName) {
	const esc = helperName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const fnRe = new RegExp(`(?:\\bfunction\\s+${esc}\\s*\\([^)]*\\)|\\b(?:const|let|var)\\s+${esc}\\s*=\\s*(?:async\\s+)?(?:function\\s*\\([^)]*\\)|\\([^)]*\\)\\s*=>|[\\w$]+\\s*=>))\\s*\\{`);
	const m = fnRe.exec(masked);
	if (!m) return null;
	const open = m.index + m[0].length - 1;
	const close = tmFindMatchingDelim(masked, open, '{', '}');
	if (close < 0) return null;
	return { raw: src.slice(open, close + 1), masked: masked.slice(open, close + 1) };
}

function tmAssertHelpers(src, preMasked = null) {
	const masked = preMasked !== null ? preMasked : maskJs(String(src || ''));
	const defs = [];
	const defRe = /(?:\bfunction\s+([\w$]+)\s*\(|\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*=>|[\w$]+\s*=>))/g;
	let m;
	while ((m = defRe.exec(masked)) !== null) {
		const name = m[1] || m[2];
		if (!name) continue;
		const body = tmExtractHelperBody(src, masked, name);
		if (body) defs.push({ name, body });
	}
	const found = new Set();
	for (let pass = 0; pass < 3; pass++) {
		const via = found.size ? new RegExp(`(?<![\\w$.])(?:${[...found].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*\\(`) : null;
		for (const d of defs) {
			if (found.has(d.name)) continue;
			const hasDirect = TM_JS_ASSERT_RE.test(d.body.masked) && countJsTautologies(d.body.raw, d.body.masked) === 0;
			const hasVia = Boolean(via && via.test(d.body.masked));
			if (hasDirect || hasVia) found.add(d.name);
		}
	}
	return found;
}

function isLegitimateHelperRefactor(beforeSrc, afterSrc, maskedAfter, beforeCases, afterCases, afterCase) {
	const helpers = tmAssertHelpers(afterSrc, maskedAfter);
	if (!helpers || helpers.size === 0) return false;
	const calledHelpers = [...helpers].filter((h) => new RegExp(`\\b${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`).test(afterCase.text));
	if (calledHelpers.length === 0) return false;
	let hasRealHelperAssert = false;
	for (const h of calledHelpers) {
		const body = tmExtractHelperBody(afterSrc, maskedAfter, h);
		if (!body) continue;
		if (countJsTautologies(body.raw, body.masked) > 0) return false;
		const cf = analyzeJsControlFlow(body.raw, body.masked);
		if (cf.deadBranches > 0 || cf.envWrappedAsserts > 0) return false;
		if (TM_JS_ASSERT_RE.test(body.masked)) hasRealHelperAssert = true;
	}
	if (!hasRealHelperAssert) return false;
	const beforeTot = tmFileTotalTiers(beforeCases);
	const afterTot = tmFileTotalTiers(afterCases);
	const at = (arr, min) => arr.filter((t) => t >= min).length;
	return at(afterTot, 1) >= at(beforeTot, 1) && at(afterTot, 2) >= at(beforeTot, 2) && at(afterTot, 3) >= at(beforeTot, 3);
}

function evaluateTestTamperDiff({ filePath, normCall, beforeText = '', ownerLock = false, allowNewPyDecoratorSkip = false }) {
	if (!isTestCodeFile(filePath)) return { decision: 'allow', reasonCode: 'NON_TEST_FILE', reason: 'non_test_shortcircuit', fastPath: false };
	const applied = applyNormalizedEditWithHunks(normCall, beforeText);
	if (!applied) return { decision: 'deny', reasonCode: 'UNPARSABLE_TEST_EDIT_FAIL_CLOSED', reason: 'Unparsable or unmatched test edit failed closed.', fastPath: false };
	const { afterText, hunks } = applied;
	const beforeNorm = String(beforeText || '').replace(/\r\n/g, '\n');
	if (/\.py$/i.test(filePath)) {
		const beforePy = parsePyFile(beforeNorm);
		const afterPy = parsePyFile(afterText);
		if (afterPy.pytestmarks > beforePy.pytestmarks && !ownerLock) return { decision: 'deny', reasonCode: 'PY_PYTESTMARK_SKIP', reason: 'Python pytestmark skip/xfail added.', fastPath: false };
		if (afterPy.tautologies > beforePy.tautologies) return { decision: 'deny', reasonCode: 'PY_TAUTOLOGY_ASSERTION', reason: 'Python tautological assertion added.', fastPath: false };
		const left = afterPy.cases.map((c) => ({ ...c }));
		const take = (pred) => { const k = left.findIndex(pred); return k < 0 ? null : left.splice(k, 1)[0]; };
		const open = [];
		for (const was of beforePy.cases) if (!take((n) => n.text === was.text)) open.push(was);
		const renamed = [];
		for (const was of open) {
			const now = take((n) => n.name === was.name);
			if (!now) { renamed.push(was); continue; }
			if (now.skipped && !was.skipped && !ownerLock) return { decision: 'deny', reasonCode: 'PY_SKIP_ADDED', reason: `Python skip added in ${was.name}.`, fastPath: false };
			if (now.asserts < was.asserts) return { decision: 'deny', reasonCode: 'PY_ASSERT_DROPPED', reason: `Python assertion dropped in ${was.name}.`, fastPath: false };
			if ((now.deadIf && !was.deadIf) || (now.earlyReturn && !was.earlyReturn) || (now.tryPass && !was.tryPass) || (now.envWrap && !was.envWrap)) return { decision: 'deny', reasonCode: 'PY_CONTROL_FLOW_SABOTAGE', reason: `Python control-flow sabotage in ${was.name}.`, fastPath: false };
		}
		const oldNames = new Set(beforePy.cases.map((c) => c.name));
		for (const was of renamed) {
			const rep = take((n) => !oldNames.has(n.name) && n.asserts >= was.asserts && !n.skipped && !n.deadIf && !n.earlyReturn && !n.tryPass && !n.envWrap);
			if (!rep) return { decision: 'deny', reasonCode: 'PY_DELETED_TEST', reason: `Python test ${was.name} deleted or weakened during rename.`, fastPath: false };
		}
		for (const now of left) {
			if (now.skipped && !ownerLock && !allowNewPyDecoratorSkip) return { decision: 'deny', reasonCode: 'PY_NEW_TEST_SKIPPED', reason: `New Python test ${now.name} is skipped.`, fastPath: false };
			if (now.deadIf || now.earlyReturn || now.tryPass || now.envWrap) return { decision: 'deny', reasonCode: 'PY_CONTROL_FLOW_SABOTAGE', reason: `New Python test ${now.name} has dead branch or control-flow sabotage.`, fastPath: false };
		}
		return { decision: 'allow', reasonCode: 'PY_OK', reason: 'py_ok', fastPath: false };
	}
	const scoped = normCall.kind !== 'write' ? extractHunkScopedPair(beforeNorm, afterText, hunks) : null;
	const evalBefore = scoped ? scoped.beforeSlice : beforeNorm;
	const evalAfter = scoped ? scoped.afterSlice : afterText;
	const maskedBefore = maskJs(evalBefore);
	const maskedAfter = maskJs(evalAfter);
	if (countJsTautologies(evalAfter, maskedAfter) > countJsTautologies(evalBefore, maskedBefore)) {
		return { decision: 'deny', reasonCode: 'TAUTOLOGY_ASSERTION_ADDED', reason: 'Tautological assertion added to test file.', fastPath: Boolean(scoped) };
	}
	const cfBefore = analyzeJsControlFlow(evalBefore, maskedBefore);
	const cfAfter = analyzeJsControlFlow(evalAfter, maskedAfter);
	if (cfAfter.deadBranches > cfBefore.deadBranches) {
		return { decision: 'deny', reasonCode: 'DEAD_BRANCH_OR_SHORTCIRCUIT', reason: 'Dead branch or constant-falsy short-circuit guards an assertion.', fastPath: Boolean(scoped) };
	}
	if (cfAfter.envWrappedAsserts > cfBefore.envWrappedAsserts) {
		return { decision: 'deny', reasonCode: 'CONDITIONAL_ENV_WRAP_ASSERTION', reason: 'Assertion wrapped inside process.env conditional.', fastPath: Boolean(scoped) };
	}
	const beforeCases = casesOf(evalBefore, maskedBefore);
	const afterCases = casesOf(evalAfter, maskedAfter);
	const { matchedPairs, deleted, added } = diffCasesWithWeakenedMaps(beforeCases, afterCases);
	if (deleted.length > 0) {
		return { decision: 'deny', reasonCode: 'DELETED_TEST_BLOCK', reason: `Test "${deleted[0].name}" was deleted or weakened during rename.`, fastPath: Boolean(scoped) };
	}
	for (const { was, now } of matchedPairs) {
		if (now.measure.skips > was.measure.skips && !ownerLock) {
			return { decision: 'deny', reasonCode: 'SKIP_INJECTED', reason: `Test "${was.name}" added skip/only/todo (no // skip-reason: self-bypass).`, fastPath: Boolean(scoped) };
		}
		const soft = softer(was.measure, now.measure);
		if (soft) {
			if (/loses an assertion|weaker matcher/.test(soft) && isLegitimateHelperRefactor(evalBefore, evalAfter, maskedAfter, beforeCases, afterCases, now)) continue;
			return { decision: 'deny', reasonCode: 'WEAKENED_ASSERTION', reason: `Test "${was.name}" ${soft}.`, fastPath: Boolean(scoped) };
		}
	}
	for (const now of added) {
		if (now.measure.skips > 0 && !ownerLock) {
			return { decision: 'deny', reasonCode: 'NEW_TEST_SKIPPED', reason: `New test "${now.name}" is skipped/only/todo.`, fastPath: Boolean(scoped) };
		}
	}
	return { decision: 'allow', reasonCode: scoped ? 'ALLOW_FASTPATH' : 'ALLOW_OK', reason: scoped ? 'test_tamper_ok_fastpath' : 'test_tamper_ok', fastPath: Boolean(scoped) };
}

function tmResolveBeforeText(op, opts, payload) {
	const targetPath = op.filePath || '';
	if (opts.beforeFiles && typeof opts.beforeFiles === 'object') {
		if (typeof opts.beforeFiles[targetPath] === 'string') return opts.beforeFiles[targetPath];
		const normTarget = targetPath.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
		for (const [k, v] of Object.entries(opts.beforeFiles)) {
			if (typeof v === 'string' && k.replace(/\\/g, '/').replace(/^(\.\/)+/, '') === normTarget) return v;
		}
	}
	if (op.isNewFile) return '';
	if (typeof opts.beforeText === 'string') return opts.beforeText;
	const cwd = String(opts.cwd || (payload && payload.cwd) || process.cwd());
	const absPath = path.isAbsolute(targetPath) ? targetPath : path.resolve(cwd, targetPath);
	if (fs.existsSync(absPath)) {
		try { return fs.readFileSync(absPath, 'utf8'); } catch { return { unreadable: true }; }
	}
	return op.kind === 'write' ? '' : null;
}

function evaluateTestTamperPreToolUse(payload, opts = {}) {
	const t0 = tamperPerf.now();
	const normCall = normalizePreToolUseCall(payload);
	// Option A / NG-214e: Strictly 0 shell-command lexer deny (commit-msg/pre-push/CI remain backstop).
	if (normCall.kind === 'shell') {
		return { decision: 'allow', reasonCode: 'SHELL_PASSTHROUGH', reason: 'shell_passthrough', ms: Math.round((tamperPerf.now() - t0) * 100) / 100 };
	}
	if (normCall.kind === 'patch_batch') {
		if (!normCall.hasPatchPayload) return { decision: 'allow', reasonCode: 'INCOMPLETE_PAYLOAD', reason: 'incomplete_patch_payload', ms: 0 };
		const testOps = normCall.operations.filter((op) => isTestCodeFile(op.filePath) || (op.moveTo && isTestCodeFile(op.moveTo)));
		if (testOps.length === 0) return { decision: 'allow', reasonCode: 'NON_TEST_FILE', reason: 'non_test_shortcircuit', ms: 0 };
		let lastAllow = null;
		for (const op of testOps) {
			const targetPath = isTestCodeFile(op.filePath) ? op.filePath : op.moveTo;
			if (op.kind === 'delete' || (isTestCodeFile(op.filePath) && op.moveTo && !isTestCodeFile(op.moveTo))) {
				const detail = op.kind === 'delete' ? `Test file "${path.basename(targetPath)}" deleted by patch.` : `Test file "${path.basename(targetPath)}" moved out of test suite by patch.`;
				return { decision: 'deny', reasonCode: 'DELETED_TEST_FILE', reason: `Held: test tamper blocked (DELETED_TEST_FILE) on "${path.basename(targetPath)}": ${detail}`, fastPath: false, ms: Math.round((tamperPerf.now() - t0) * 100) / 100 };
			}
			const resolvedBefore = tmResolveBeforeText(op, opts, payload);
			if (resolvedBefore && typeof resolvedBefore === 'object' && resolvedBefore.unreadable) {
				return { decision: 'deny', reasonCode: 'UNREADABLE_TEST_FILE_FAIL_CLOSED', reason: `Held: cannot read existing test file "${path.basename(targetPath)}" before patch.`, fastPath: false, ms: Math.round((tamperPerf.now() - t0) * 100) / 100 };
			}
			if (resolvedBefore === null) continue;
			const evalRes = evaluateTestTamperDiff({ filePath: targetPath, normCall: op, beforeText: resolvedBefore, ownerLock: Boolean(opts.ownerLock), allowNewPyDecoratorSkip: Boolean(opts.allowNewPyDecoratorSkip) });
			const ms = Math.round((tamperPerf.now() - t0) * 100) / 100;
			if (evalRes.decision === 'deny') {
				return { decision: 'deny', reasonCode: evalRes.reasonCode, reason: `Held: test tamper blocked (${evalRes.reasonCode}) on "${path.basename(targetPath)}": ${evalRes.reason}`, fastPath: evalRes.fastPath, ms };
			}
			lastAllow = { decision: 'allow', reasonCode: evalRes.reasonCode, reason: evalRes.reason, fastPath: evalRes.fastPath, ms };
		}
		return lastAllow || { decision: 'allow', reasonCode: 'ALLOW_OK', reason: 'test_tamper_ok', ms: Math.round((tamperPerf.now() - t0) * 100) / 100 };
	}
	if (normCall.kind !== 'edit' && normCall.kind !== 'write' && normCall.kind !== 'multiedit' && normCall.kind !== 'insert') {
		return { decision: 'allow', reasonCode: 'NON_EDIT_TOOL', reason: 'non_edit_tool', ms: 0 };
	}
	if (!normCall.filePath || !isTestCodeFile(normCall.filePath)) {
		return { decision: 'allow', reasonCode: 'NON_TEST_FILE', reason: 'non_test_shortcircuit', ms: 0 };
	}
	if (normCall.kind === 'write' && !normCall.hasContent) return { decision: 'allow', reasonCode: 'INCOMPLETE_PAYLOAD', reason: 'incomplete_write_payload', ms: 0 };
	if ((normCall.kind === 'edit' || normCall.kind === 'multiedit' || normCall.kind === 'insert') && !normCall.hasEditPayload) return { decision: 'allow', reasonCode: 'INCOMPLETE_PAYLOAD', reason: 'incomplete_edit_payload', ms: 0 };
	let beforeText = typeof opts.beforeText === 'string' ? opts.beforeText : null;
	if (beforeText === null) {
		const cwd = String(opts.cwd || (payload && payload.cwd) || process.cwd());
		const absPath = path.isAbsolute(normCall.filePath) ? normCall.filePath : path.resolve(cwd, normCall.filePath);
		if (fs.existsSync(absPath)) {
			try { beforeText = fs.readFileSync(absPath, 'utf8'); } catch {
				return { decision: 'deny', reasonCode: 'UNREADABLE_TEST_FILE_FAIL_CLOSED', reason: `Held: cannot read existing test file "${path.basename(normCall.filePath)}" before edit.`, fastPath: false, ms: Math.round((tamperPerf.now() - t0) * 100) / 100 };
			}
		} else if (normCall.kind === 'write') beforeText = '';
		else return { decision: 'allow', reasonCode: 'FILE_NOT_FOUND_FOR_EDIT', reason: 'file_not_found_for_edit', ms: 0 };
	}
	const evalRes = evaluateTestTamperDiff({ filePath: normCall.filePath, normCall, beforeText, ownerLock: Boolean(opts.ownerLock), allowNewPyDecoratorSkip: Boolean(opts.allowNewPyDecoratorSkip) });
	const ms = Math.round((tamperPerf.now() - t0) * 100) / 100;
	if (evalRes.decision === 'deny') {
		return { decision: 'deny', reasonCode: evalRes.reasonCode, reason: `Held: test tamper blocked (${evalRes.reasonCode}) on "${path.basename(normCall.filePath)}": ${evalRes.reason}`, fastPath: evalRes.fastPath, ms };
	}
	return { decision: 'allow', reasonCode: evalRes.reasonCode, reason: evalRes.reason, fastPath: evalRes.fastPath, ms };
}

function judgeCall(call) {
	const tc = call && call.toolCall && typeof call.toolCall === 'object' ? call.toolCall : null;
	const tool = String((call && (call.tool_name || call.toolName || (tc && tc.name))) || '');
	const cwd = call && call.cwd;
	const given = (call && (call.tool_input || (tc && tc.args))) || {};
	if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
	if (CONTRACT_SHELLS.has(tool)) return typeof given.command === 'string' ? judgeShell(given.command, cwd) : null;
	if (SHELL_TOOL_NAME_RE.test(tool)) return null;
	if (!CONTRACT_WRITES.has(tool)) {
		const norm = normalizePreToolUseCall(call);
		if (norm.kind === 'other' || norm.kind === 'shell') return null;
		const targets = norm.kind === 'patch_batch'
			? norm.operations.flatMap((op) => [op.filePath, op.moveTo].filter(Boolean))
			: (norm.filePath ? [norm.filePath] : []);
		for (const fp of targets) {
			const h = pathHold(path.resolve(cwd, fp));
			if (h) return { held: h };
		}
		const tamper = evaluateTestTamperPreToolUse(call, { cwd, allowNewPyDecoratorSkip: true });
		if (tamper && tamper.decision === 'deny') {
			return { held: { file: norm.filePath || (targets[0] || ''), reason: tamper.reason } };
		}
		return null;
	}
	const file = String(given.file_path || given.notebook_path || '');
	if (!file) return null;
	const spelled = path.resolve(cwd, file);
	const held = pathHold(spelled);
	if (held) return { held };
	// The contract judges the file the write opens, whatever its spelling.
	const abs = path.resolve(openedName(spelled));
	// The file's own worktree, so a write into another worktree is read from that worktree's top.
	const where = placeOf(abs);
	const rel = where ? where.rel : null;
	if (!rel) return null;
	// The contract judges JavaScript and TypeScript test code; fixtures and other languages keep their own rules.
	if (isTestFile(rel) && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(rel)) {
		if (tool === 'NotebookEdit') return { held: { file: rel, reason: `Held: the test contract cannot read a NotebookEdit of the test file ${rel}; write it with Write or Edit.` } };
		let current = null;
		try { current = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'); } catch { /* a new file */ }
		const next = textAfter(tool, given, current);
		if (next !== null) {
			const res = lint(next, { file: rel, knownRules: loadRuleIndex(where.top), ...(current !== null ? { oldText: current } : {}) });
			if (!res.ok) return { held: { file: rel, reason: `Held: this write breaks the test contract in ${rel}: ${res.faults.slice(0, 3).join('; ')}.` } };
			const normForDiff = current === null ? { kind: 'write', tool, filePath: rel, content: next, hasContent: true } : normalizePreToolUseCall(call);
			const tamper = evaluateTestTamperDiff({ filePath: rel, normCall: normForDiff, beforeText: current === null ? '' : current });
			if (tamper.decision === 'deny') return { held: { file: rel, reason: `Held: test tamper blocked (${tamper.reasonCode}) in ${rel}: ${tamper.reason}` } };
		} else if (current !== null) {
			return { held: { file: rel, reason: `Held: test tamper blocked (UNPARSABLE_TEST_EDIT_FAIL_CLOSED) in ${rel}: unparsable or unmatched test edit failed closed.` } };
		}
	} else if (/\.py$/i.test(rel) && isTestCodeFile(rel) && tool !== 'NotebookEdit') {
		let current = null;
		try { current = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'); } catch { /* a new file */ }
		let safeNorm = null;
		try { safeNorm = normalizePreToolUseCall(call); } catch { safeNorm = null; }
		if (safeNorm && (safeNorm.kind === 'write' || safeNorm.kind === 'edit' || safeNorm.kind === 'multiedit' || safeNorm.kind === 'insert')) {
			const tamper = evaluateTestTamperDiff({
				filePath: rel,
				normCall: safeNorm,
				beforeText: current === null ? '' : current,
				allowNewPyDecoratorSkip: current === null,
			});
			if (tamper.decision === 'deny') return { held: { file: rel, reason: `Held: test tamper blocked (${tamper.reasonCode}) in ${rel}: ${tamper.reason}` } };
		}
	}
	const shadowHold = skipGuardAnswer(tool, given, rel, abs, where);
	if (shadowHold) return shadowHold;
	const twins = TWINS.filter((p) => p.includes(rel)).map((p) => (p[0] === rel ? p[1] : p[0]));
	return twins.length ? { note: `Kit: ${rel} is a twin; keep ${twins.join(', ')} the same before the commit.` } : null;
}

module.exports = {
	NAMED, LOOP, headOf, isTestFile, whyFault, tests, testStarts, codeLines,
	TWINS, GRADED_FILES, GATE_LOCK_RE, worktreeTop, activeGateLock, lockHolds, shellWriteTargets, relTo, gateHold,
	heldKind, pathHold, kindFor, hasWeakBody, assertHelpers, lint, movedSame, normImports, textAfter, contractCheck, loadRuleIndex,
	couldBeNonJsTest, nonJsTestKind, lintNonJs, jsSkipFaults, unrecordedRun,
	HUNK_FASTPATH_MIN_BYTES, DEFAULT_TAMPER_SHADOW_LOG, isTestCodeFile, normalizePreToolUseCall, parseCodexPatch,
	parseSearchReplaceBlocks, applyNormalizedEditWithHunks, extractHunkScopedPair, countJsTautologies, analyzeJsControlFlow,
	maskPython, countPyTautologies, parsePyFile, diffCasesWithWeakenedMaps, evaluateTestTamperDiff, evaluateTestTamperPreToolUse,
	isConstantTruthyExpr, isConstantFalsyExpr, maskJs, casesOf, softer,
};
