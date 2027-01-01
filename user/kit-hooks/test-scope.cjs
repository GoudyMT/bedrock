// The test-scope check (K150, build 20; K355, K414, K264, K291): locally run only the test files of the current fix
// (at most 2 files per fix, or one named test via --test-name-pattern on a single repo file), while CI runs the rest.
// Allowed without the owner's pop-up yes: CI itself, no git repository, a verify run in a clone at a detached release
// tag (when no target reaches into a branch repo), an outside scratch folder whose folder and targets all resolve
// outside the repo, and a repo with no remote-tracking ref on its own base branch (logged). Any local test run on a
// busy machine (>40% CPU or >=50% GPU) is held until load drops or the guard is off.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const { spawnSync } = require('child_process');

// The repo's own config may name a program git runs (fsmonitor), so git runs with that off and from node's own folder.
const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...a], { encoding: 'utf8', timeout: 3000, shell: false, windowsHide: true, cwd: path.dirname(process.execPath) });
const posix = (p) => String(p).split(path.sep).join('/');
const normCase = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const safeReal = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const isInsideOrEqual = (childReal, parentReal) => {
	const r = path.relative(normCase(parentReal), normCase(childReal));
	return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};
const overlaps = (aReal, bReal) => isInsideOrEqual(aReal, bReal) || isInsideOrEqual(bReal, aReal);

const MAX_FIX_FILES = 2;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/i;
// What a folder run counts: a file under a test folder named as a test (*.test.*, *.spec.*, or a .js/.mjs/.cjs/.ts file),
// a test named anywhere, and node's default names (*-test, *_test, test-*, test), which a hint never offers. A JSON
// fixture under tests/ is no test, so the folder alternative never reads every file there.
const FOLDER_TEST = new RegExp(`(^|/)(tests?|__tests__|spec)/.*(\\.(test|spec)\\.[^/]*|\\.[cm]?[jt]sx?)$|\\.(test|spec)\\.[cm]?[jt]sx?$|(^|/)test_[^/]*\\.py$|_test\\.(py|go)$|([-_]test|(^|/)test|(^|/)test-[^/]*)\\.[cm]?[jt]s$`, 'i');
// Options whose value is the next word, so it is never read as a file.
const VALUED = /^(--test-name-pattern|--test-skip-pattern|--test-reporter|--test-reporter-destination|--test-concurrency|--test-timeout|--import|--require|-r|--shards|--slice|--always|--repo|-k|-m|-p|--config|-c|--project|--testNamePattern|-t|--reporter|--rootdir|-n|--tb|--maxfail|--cov|--cov-report|--maxWorkers|-w|-run|-count|-timeout|--durations|--deselect|--ignore|--grep|-g|--timeout|--env|--environment|--testTimeout|--test-coverage-include|--test-coverage-exclude|--watch-path)$/;
// Options of a package manager or npx whose value is the next word (a folder, a package).
const PM_VALUED = /^(--prefix|-C|--dir|--cwd|--filter|-F|--workspace|-w|--package|-p)$/;
const TIMEOUT_VALUED = /^(-k|--kill-after|-s|--signal)$/;
const XARGS_VALUED = /^(-n|-L|-I|-P|-s|-d|-a|-E|--max-args|--max-lines|--replace|--max-procs|--max-chars|--delimiter|--arg-file|--eof)$/;
// The marker for code the hook cannot read (an eval or shell -c of a substitution): always asked, never run as a test.
const OPAQUE = '__kit_opaque_cmd__';
// A redirection operator as its own word (2>, >>, &>): its target is a file the command writes, never a test it runs.
const REDIRECT = /^(?:\d*[<>]+|&>>?)$/;
// Inline node code (-e, -p) that starts a test runner: a runner name, or a package manager running a test script.
const INLINE_RUNNER = /--test\b|test-run\.mjs|\b(vitest|jest|mocha|pytest|node:test)\b|\b(npm|pnpm|yarn|bun|npx|pnpx|bunx|cargo|go)\b[^'"]*\btest\b|\.(test|spec)\.[cm]?[jt]sx?\b/i;

/** Fold JS string literal concatenations, String.fromCharCode, .concat(), .join(), and simple const/let/var bindings. */
function normalizeInlineJs(code, vars) {
	let s = String(code || '');
	if (vars) {
		s = s.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, b, sim) => {
			const name = b || sim;
			return vars.has(name) ? vars.get(name) : m;
		});
	}
	s = s.replace(/String\.fromCharCode\(\s*(\d+(?:\s*,\s*\d+)*)\s*\)/g, (_, nums) =>
		JSON.stringify(String.fromCharCode(...nums.split(',').map((n) => Number(n.trim())))));
	const jsVars = new Map();
	for (let pass = 0; pass < 6; pass++) {
		const prev = s;
		s = s.replace(/(?:'([^'\\]*)'|"([^"\\]*)"|`([^`$\\]*)`)\s*\+\s*(?:'([^'\\]*)'|"([^"\\]*)"|`([^`$\\]*)`)/g,
			(_, a1, a2, a3, b1, b2, b3) => JSON.stringify((a1 ?? a2 ?? a3) + (b1 ?? b2 ?? b3)));
		s = s.replace(/(?:'([^'\\]*)'|"([^"\\]*)"|`([^`$\\]*)`)\.concat\(\s*((?:'[^'\\]*'|"[^"\\]*"|`[^`$\\]*`)(?:\s*,\s*(?:'[^'\\]*'|"[^"\\]*"|`[^`$\\]*`))*)\s*\)/g,
			(_, a1, a2, a3, rest) => {
				const head = a1 ?? a2 ?? a3;
				const parts = [...rest.matchAll(/'([^'\\]*)'|"([^"\\]*)"|`([^`$\\]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]);
				return JSON.stringify(head + parts.join(''));
			});
		s = s.replace(/\[\s*((?:'[^'\\]*'|"[^"\\]*"|`[^`$\\]*`)(?:\s*,\s*(?:'[^'\\]*'|"[^"\\]*"|`[^`$\\]*`))*)\s*\]\.join\(\s*(?:'([^'\\]*)'|"([^"\\]*)"|`([^`$\\]*)`)\s*\)/g,
			(_, list, sep1, sep2, sep3) => {
				const sep = sep1 ?? sep2 ?? sep3 ?? '';
				const parts = [...list.matchAll(/'([^'\\]*)'|"([^"\\]*)"|`([^`$\\]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]);
				return JSON.stringify(parts.join(sep));
			});
		jsVars.clear();
		for (const m of s.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:'([^'\\]*)'|"([^"\\]*)"|`([^`$\\]*)`)/g)) {
			jsVars.set(m[1], m[2] ?? m[3] ?? m[4] ?? '');
		}
		if (jsVars.size) {
			s = s.replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (m, name) => (jsVars.has(name) ? jsVars.get(name) : m));
			s = s.replace(/(\b(?:const|let|var)\s+|[.\w$])?([A-Za-z_$][\w$]*)(?!\s*[:=])/g, (m, pfx, name) => {
				if (pfx) return m;
				return jsVars.has(name) ? JSON.stringify(jsVars.get(name)) : m;
			});
		}
		if (s === prev) break;
	}
	return s;
}
// Node options whose value is the next word, so it is never read as the script.
const NODE_VALUED = /^(-r|--require|--import|--loader|--experimental-loader|--mock-loader|--conditions|-C|--input-type|--redirect-warnings|--diagnostic-dir|--env-file|--env-file-if-exists|--watch-path|--title|--openssl-config|--icu-data-dir|--test-reporter|--test-reporter-destination|--test-concurrency|--test-timeout|--test-name-pattern|--test-skip-pattern|--test-shard|--run)$/;
// PowerShell's -EncodedCommand and -Command switches, by any unambiguous prefix, with a dash or a slash.
const isPwshEncFlag = (w) => {
	if (!/^[-/](?:e|ec|en[a-z]*)$/i.test(w)) return false;
	const f = w.slice(1).toLowerCase();
	return f === 'e' || f === 'ec' || (f.startsWith('en') && 'encodedcommand'.startsWith(f));
};
const isPwshCmdFlag = (w) => {
	if (!/^[-/](?:c|cmd|co[a-z]*)$/i.test(w)) return false;
	const f = w.slice(1).toLowerCase();
	return f === 'c' || f === 'cmd' || (f.startsWith('co') && 'command'.startsWith(f));
};
// The test files a node command preloads with -r or --require or --import, in either spelling of each.
function preloadTargets(list) {
	const out = [];
	list.forEach((a, k) => {
		if (/^(-r|--require|--import)$/.test(a)) {
			if (k + 1 < list.length) out.push(list[k + 1]);
			return;
		}
		const m = /^(?:--require=|--import=|-r)(.+)$/.exec(a);
		if (m) out.push(m[1]);
	});
	return out;
}

// The command text of a powershell -EncodedCommand: base64 of UTF-16LE. Null when it is not base64 or holds no readable text.
function decodePwshEncoded(token) {
	if (!/^[A-Za-z0-9+/=]+$/.test(token) || token.length < 4 || token.length % 4 !== 0) return null;
	const text = Buffer.from(token, 'base64').toString('utf16le');
	return /[\x20-\x7E]{3,}/.test(text) ? text : null;
}

function remoteHasTagCommit(dir, remote, tag, head, depth = 0) {
	const ls = git(dir, 'ls-remote', '--tags', remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`);
	if (ls.status !== 0) return false;
	let direct = '';
	let peeled = '';
	for (const line of ls.stdout.split(/\r?\n/)) {
		const m = /^([0-9a-f]{40,64})\s+(.+)$/i.exec(line.trim());
		if (!m) continue;
		if (m[2] === `refs/tags/${tag}^{}`) peeled = m[1];
		else if (m[2] === `refs/tags/${tag}`) direct = m[1];
	}
	const target = peeled || direct;
	if (target !== head) return false;
	if (depth < 3) {
		const u = git(dir, 'remote', 'get-url', remote);
		if (u.status === 0) {
			const rawUrl = u.stdout.trim();
			let up = rawUrl;
			if (/^file:\/\//i.test(rawUrl)) {
				try { up = fileURLToPath(rawUrl); } catch { up = ''; }
			}
			if (up && fs.existsSync(up)) {
				const upReal = safeReal(up) || path.resolve(up);
				const upRem = git(upReal, 'remote');
				const upRemotes = upRem.status === 0 ? upRem.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
				if (upRemotes.length && !upRemotes.every((ur) => remoteHasTagCommit(upReal, ur, tag, head, depth + 1))) return false;
			}
		}
	}
	return true;
}

// Whether HEAD is a version tag that every remote (and any local upstream clone's remotes) holds (or that has no remote to be checked against). Any other tag is no release.
function isReleaseTag(dir) {
	const pts = git(dir, 'tag', '--points-at', 'HEAD');
	if (pts.status !== 0) return false;
	const tags = pts.stdout.split(/\r?\n/).map((s) => s.trim()).filter((t) => /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(t));
	if (tags.length === 0) return false;
	const rem = git(dir, 'remote');
	const remotes = rem.status === 0 ? rem.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
	if (remotes.length === 0) return true;
	const head = git(dir, 'rev-parse', 'HEAD').stdout.trim();
	return tags.some((tag) => remotes.every((r) => remoteHasTagCommit(dir, r, tag, head)));
}

/** The simple commands of a line, split at ; && || | & ( ) and new lines outside quotes, with substitutions and shells unwrapped. */
function commands(text, depth = 0) {
	if (depth > 8 || typeof text !== 'string') return [];
	const out = [[]];
	const subs = [];
	let word = '';
	let q = null;
	let litBrace = 0;
	let sbDepth = 0;
	let cmt = null;
	const end = () => { if (word) out[out.length - 1].push(word); word = ''; };
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (q === "'") {
			if (ch === "'") q = null;
			else word += ch;
			continue;
		}
		if (q === '"' && ch === '\\' && i + 1 < text.length && '"$`\\'.includes(text[i + 1])) {
			word += text[++i];
			continue;
		}
		if (ch === '$' && text[i + 1] === '(') {
			let d = 1;
			let j = i + 2;
			let sq = null;
			for (; j < text.length && d > 0; j++) {
				const c = text[j];
				if (sq) {
					if (sq === '"' && c === '\\' && j + 1 < text.length) { j++; continue; }
					if (c === sq) sq = null;
				} else if (c === '"' || c === "'") sq = c;
				else if (c === '(') d++;
				else if (c === ')') d--;
			}
			subs.push(text.slice(i + 2, d === 0 ? j - 1 : j));
			word += text.slice(i, j);
			i = j - 1;
			continue;
		}
		if (ch === '\x60') {
			let j = i + 1;
			let dqCount = 0;
			for (; j < text.length && text[j] !== '\x60'; j++) {
				if (text[j] === '\\' && j + 1 < text.length) { j++; continue; }
				if (text[j] === "'") {
					const k = text.indexOf("'", j + 1);
					const b = text.indexOf('\x60', j + 1);
					if (k > 0 && (b < 0 || k < b)) { j = k; continue; }
				}
				if (text[j] === '"') dqCount++;
			}
			if (j < text.length) subs.push(text.slice(i + 1, j));
			if (j < text.length && !(q === '"' && dqCount % 2 === 1)) {
				word += text.slice(i, j + 1);
				i = j;
				continue;
			}
			if (text[i + 1] === '\r' && text[i + 2] === '\n') { i += 2; continue; }
			if (text[i + 1] === '\n') { i++; continue; }
			word += '\x60';
			if (i + 1 < text.length) word += text[++i];
			continue;
		}
		if (q) { if (ch === q) q = null; else word += ch; continue; }
		if (ch === '\\' && i + 1 < text.length && '"\'\\`$;|&\n '.includes(text[i + 1])) {
			if (text[i + 1] === '\n') { i++; continue; }
			word += text[++i];
			continue;
		}
		if (ch === '"' || ch === "'") { if (word === '.' && !out[out.length - 1].length) end(); q = ch; continue; }
		if (ch === ' ' || ch === '\t' || ch === '\r') { end(); continue; }
		if (ch === '>' && text[i + 1] === '&' && /\d/.test(text[i + 2] || '')) {
			word += `>&${text[i + 2]}`;
			i += 2;
			continue;
		}
		if (ch === '(' || ch === ')') {
			end();
			if (out[out.length - 1].length) out.push([]);
			out[out.length - 1].push(ch);
			out.push([]);
			continue;
		}
		if (!cmt && ch === '<' && text[i + 1] === '#') { end(); cmt = 'block'; i++; continue; }
		if (cmt === 'block') {
			if (ch === '#' && text[i + 1] === '>') { cmt = null; i++; end(); continue; }
			continue;
		}
		if (!cmt && ch === '#' && word === '') cmt = 'line';
		else if (cmt === 'line' && ch === '\n') cmt = null;
		// A ${...} name is one token. A quote or backtick inside it must not open a quote,
		// or the next scriptblock's } fuses onto --test. A quote in the name fails closed.
		if (ch === '$' && text[i + 1] === '{') {
			if (!cmt) {
				let d = 1;
				let j = i + 2;
				let closed = false;
				let risky = false;
				for (; j < text.length && d > 0; j++) {
					const c = text[j];
					if (c === '\n') break;
					if (c === '\x60') { risky = true; j++; continue; }
					if (c === "'" || c === '"') { risky = true; continue; }
					if (c === '{' && text[j - 1] !== '$') break;
					if (c === '{') d++;
					else if (c === '}') {
						d--;
						if (d === 0) { closed = true; j++; break; }
					}
				}
				if (closed) {
					if (risky) {
						end();
						if (out[out.length - 1].length) out.push([]);
						out[out.length - 1].push(OPAQUE);
						out.push([]);
					} else {
						word += text.slice(i, j);
					}
					i = j - 1;
					continue;
				}
			}
			word += '${';
			i++;
			continue;
		}
		if (ch === '}' && litBrace > 0) { litBrace--; word += '}'; continue; }
		if (ch === '{' && text[i + 1] === '}') { word += '{}'; i++; continue; }
		if (ch === '{') {
			const cur = out[out.length - 1];
			const prev = word || (cur.length ? cur[cur.length - 1] : '');
			const sbCtx = /^(?:[.&%?]|foreach-object|foreach|where-object|where|invoke-command|icm|start-job|sajb|-scriptblock|-process|-begin|-end|-filterscript)$/i.test(prev);
			// Bash brace expansion (foo{1,2}.test.mjs, {a..c}) stays inside its word unless a scriptblock taker precedes it.
			if (!sbCtx) {
				let j = i + 1;
				while (j < text.length && !/[\s;|&(){}'"`\x60]/.test(text[j])) j++;
				if (text[j] === '}' && /,|\.\./.test(text.slice(i + 1, j))) { litBrace++; word += '{'; continue; }
			}
			end();
			if (out[out.length - 1].length) out.push([]);
			sbDepth++;
			continue;
		}
		if (ch === '}') {
			if (sbDepth > 0) { sbDepth--; end(); if (out[out.length - 1].length) out.push([]); continue; }
			word += '}';
			continue;
		}
		if (ch === '&') {
			if (/[<>]$/.test(word) && !/#>$/.test(word)) { word += '&'; continue; }
			end();
			if (text[i + 1] === '&') { i++; if (out[out.length - 1].length) out.push([]); continue; }
			if (text[i + 1] === '>') { word += '&>'; i++; continue; }
			const cur = out[out.length - 1];
			const atStart = !cur.length || (cur.length === 1 && /^(if|then|elif|else|while|until|do|!|\{)$/.test(cur[0]));
			if (atStart) { cur.push('&'); continue; }
			// PS call operator after '=', 'return', 'throw', a comment, etc.: a new command keeps '&' as its head.
			// A Bash background '&' (only a separator or the end follows) stays a plain separator.
			let k = i + 1;
			while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
			out.push(k >= text.length || '\r\n;)}|&'.includes(text[k]) ? [] : ['&']);
			continue;
		}
		if (ch === '|') {
			end();
			const isOr = text[i + 1] === '|';
			if (isOr) i++;
			if (out[out.length - 1].length) out.push(Object.assign([], isOr ? {} : { pipedIn: true }));
			else if (!isOr) out[out.length - 1].pipedIn = true;
			continue;
		}
		if (';\n'.includes(ch)) { end(); if (out[out.length - 1].length) out.push([]); continue; }
		word += ch;
	}
	end();

	const unwrap = (raw) => {
		if (raw.length === 1 && (raw[0] === '(' || raw[0] === ')')) return [raw];
		const c = raw.slice();
		while (c.length && /^(if|then|elif|else|while|until|do|!|\{)$/.test(c[0])) c.shift();
		while (c.length && c[c.length - 1] === '}') c.pop();
		if (!c.length || (c.length === 1 && /^(fi|done|esac)$/.test(c[0]))) return [];
		let at = 0;
		while (at < c.length && /^[A-Za-z_]\w*=/.test(c[at])) at++;
		if (raw.pipedIn) c.pipedIn = true;
		if (at < c.length && (c[at] === '&' || c[at] === '.') && at + 1 < c.length) at++;
		const head = c.slice(at);
		if (!head.length) return [c];
		const base = path.basename(posix(head[0])).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
		// A payload with a substitution is also asked as opaque: the hook cannot see what the substitution prints.
		const opaque = (p) => (/\$\(|`/.test(p) ? [[OPAQUE, p]] : []);
		const markExec = (list, isEval = false) => list.map((sub) => Object.assign(sub, isEval ? { execCtx: true, evalCtx: true } : { execCtx: true }));
		if (/^(eval|invoke-expression|iex)$/.test(base)) {
			let rest = head.slice(1);
			if (base === 'eval') {
				while (rest.length && rest[0] === '--') rest.shift();
			} else {
				const cleaned = [];
				for (let j = 0; j < rest.length; j++) {
					const tok = rest[j];
					const ci = tok.indexOf(':');
					if (ci > 1 && isPwshCmdFlag(tok.slice(0, ci))) {
						const rhs = tok.slice(ci + 1);
						if (rhs) cleaned.push(rhs);
						continue;
					}
					if (isPwshCmdFlag(tok)) continue;
					if (/^-(?:ea|erroraction|ev|errorvariable|ov|outvariable|ob|outbuffer|pv|pipelinevariable|wa|warningaction|wv|warningvariable|infa|informationaction|iv|informationvariable|pa|progressaction)(?::[\s\S]*)?$/i.test(tok)) {
						if (!tok.includes(':')) j++;
						continue;
					}
					if (/^-(?:verbose|debug|vb|db|whatif|confirm)(?::[\s\S]*)?$/i.test(tok)) continue;
					cleaned.push(tok);
				}
				rest = cleaned;
			}
			if (!rest.length) return [[OPAQUE, base]];
			const payload = rest.join(' ');
			const extra = rest[0].startsWith('-') && rest.length > 1 ? markExec(commands(rest.slice(1).join(' '), depth + 1), true) : [];
			return [...opaque(payload), ...markExec(commands(payload, depth + 1), true), ...extra];
		}
		if (/^(ba|z|da|k)?sh$/.test(base)) {
			const k = head.findIndex((w, j) => j > 0 && /^-\w*c$/.test(w));
			if (k > 0 && head[k + 1] && head[k + 1] !== '-') return [c.slice(0, at + k), ...opaque(head[k + 1]), ...markExec(commands(head[k + 1], depth + 1))];
			if (raw.pipedIn) return [[OPAQUE, base]];
		}
		if (/^(pwsh|powershell)$/.test(base)) {
			const enc = head.findIndex((w, j) => j > 0 && isPwshEncFlag(w));
			if (enc > 0 && head[enc + 1]) {
				const decoded = decodePwshEncoded(head[enc + 1]);
				if (decoded !== null) return [c.slice(0, at + enc), ...markExec(commands(decoded, depth + 1))];
			}
			const k = head.findIndex((w, j) => j > 0 && isPwshCmdFlag(w));
			if (k > 0 && head.length > k + 1) {
				const payload = head.slice(k + 1).join(' ');
				if (payload.trim() === '-' && raw.pipedIn) return [[OPAQUE, base]];
				return [c.slice(0, at + k), ...opaque(payload), ...markExec(commands(payload, depth + 1))];
			}
			if (raw.pipedIn) return [[OPAQUE, base]];
		}
		if (base === 'cmd') {
			const k = head.findIndex((w, j) => j > 0 && /^\/[ck]$/i.test(w));
			if (k > 0 && head.length > k + 1) return [c.slice(0, at + k), ...markExec(commands(head.slice(k + 1).join(' '), depth + 1))];
			// A glued switch (cmd /c"node --test") leaves its payload in the same word as the switch.
			const g = head.findIndex((w, j) => j > 0 && /^\/[ck]./i.test(w));
			if (g > 0) {
				const payload = [head[g].slice(2), ...head.slice(g + 1)].join(' ').trim();
				if (payload) return [c.slice(0, at + g), ...markExec(commands(payload, depth + 1))];
			}
			if (raw.pipedIn) return [[OPAQUE, base]];
		}
		if (base === 'find') {
			const extra = [];
			for (let j = 1; j < head.length; j++) {
				if (/^-(exec|execdir|ok|okdir)$/.test(head[j])) {
					let endIdx = j + 1;
					while (endIdx < head.length && !/^(;|\\;|\+)$/.test(head[endIdx])) endIdx++;
					if (endIdx > j + 1) extra.push(head.slice(j + 1, endIdx));
					j = endIdx;
				}
			}
			if (extra.length) return [c, ...extra];
		}
		return [c];
	};

	return [...out.filter((c) => c.length).flatMap(unwrap), ...subs.flatMap((s) => commands(s, depth + 1))];
}

function expandVarToken(token, vars) {
	const param = /^\$\{([A-Za-z_]\w*)(?::-([^}]*)|:=([^}]*))?\}$/.exec(token);
	if (param) {
		const name = param[1];
		const fallback = param[2] ?? param[3] ?? '';
		if (vars && vars.has(name)) return vars.get(name);
		return fallback || null;
	}
	const simple = /^\$([A-Za-z_]\w*)$/.exec(token);
	if (simple && vars) {
		if (vars.has(simple[1])) return vars.get(simple[1]);
		const lower = [...vars.entries()].find(([k]) => k.toLowerCase() === simple[1].toLowerCase());
		if (lower) return lower[1];
	}
	// A cmd variable: %NAME% (expanded at the prompt) or !NAME! (delayed expansion), looked up without regard to case.
	const cmdVar = /^%([A-Za-z_]\w*)%$|^!([A-Za-z_]\w*)!$/.exec(token);
	const cmdName = cmdVar && (cmdVar[1] || cmdVar[2]);
	if (cmdName && vars) {
		if (vars.has(cmdName)) return vars.get(cmdName);
		const lower = [...vars.entries()].find(([k]) => k.toLowerCase() === cmdName.toLowerCase());
		if (lower) return lower[1];
	}
	return null;
}

/** Extract all shell/cmd variable names referenced inside a token. */
function extractVarNames(token) {
	const names = [];
	const re = /\$\{([A-Za-z_]\w*)(?::[-=][^}]*)?\}|\$(?:env:)?([A-Za-z_]\w*)|%([A-Za-z_]\w*)%|!([A-Za-z_]\w*)!/gi;
	let m;
	while ((m = re.exec(String(token))) !== null) {
		names.push(m[1] || m[2] || m[3] || m[4]);
	}
	return names;
}

/** Whether a token references any variable in vars.tainted. */
function hasTaintedVar(token, vars) {
	if (!vars || !vars.tainted || !vars.tainted.size) return false;
	return extractVarNames(token).some((n) => vars.tainted.has(n));
}

/**
 * A Git Bash drive path as the folder the machine means: on win32 "/c/work/x" is "C:/work/x" (path.resolve would read
 * it as a folder of the current drive); a word that is no drive path, and every word on another platform, is unchanged.
 *
 * Args:
 *     p: a path word from a command
 *     platform: process.platform
 *
 * Returns:
 *     The path, with its Git Bash drive prefix turned into a drive letter on win32
 */
function gitBashPath(p, platform) {
	if (platform !== 'win32') return p;
	const m = /^\/([A-Za-z])(\/.*)?$/.exec(p);
	return m ? `${m[1].toUpperCase()}:${m[2] || '/'}` : p;
}

const MEASURE_MAX_FILES = 2;
const MEASURE_MAX_BUDGET = 300;

// test-run.mjs --measure --files <f1> [<f2>] --budget <n>: reads the time of one or two named files, so it is allowed for
// any file (changed or not) inside the limits. Returns null when the command is a valid measure run, else the reason.
function measureFault(rest) {
	const files = [];
	let budget = null;
	let inFiles = false;
	for (let k = 0; k < rest.length; k++) {
		const a = rest[k];
		if (a === '--measure') { inFiles = false; continue; }
		if (a === '--files') { inFiles = true; continue; }
		if (a.startsWith('--files=')) { inFiles = false; files.push(a.slice('--files='.length)); continue; }
		if (a === '--budget') { inFiles = false; budget = rest[++k] ?? ''; continue; }
		if (a.startsWith('--budget=')) { inFiles = false; budget = a.slice('--budget='.length); continue; }
		if (a.startsWith('-')) return `test-run.mjs --measure with the option ${a}`;
		if (inFiles) files.push(a);
		else return `test-run.mjs --measure with the word ${a} outside --files`;
	}
	if (!files.length) return 'test-run.mjs --measure with no --files';
	if (files.length > MEASURE_MAX_FILES) return `test-run.mjs --measure with ${files.length} files (at most ${MEASURE_MAX_FILES})`;
	if (files.some((f) => !f || /[*?[\]{}()|!@+]/.test(f))) return 'test-run.mjs --measure with a wildcard in a file name';
	if (budget === null || !/^\d+$/.test(budget)) return 'test-run.mjs --measure with no whole-number --budget';
	if (Number(budget) < 1 || Number(budget) > MEASURE_MAX_BUDGET) return `test-run.mjs --measure with a budget over ${MEASURE_MAX_BUDGET} s`;
	return null;
}

/**
 * What one simple command runs, as a test run: null when it is not one; else { what, files, namedOne? } where files is
 * the list of test paths it names (empty: the whole suite), or { what, never } for a run that is always asked.
 */
const PS_INVOKE_MEMBER = /^(?:\w*invoke\w*|start|eval|exec\w*|run\w*|call|createscriptblock|invokescript|getsteppablepipeline|addscript|addcommand|newscriptblock)$/i;
const PS_PURE_VALUE_EXPR = /^\$(?:env:)?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[(?:\d+|'[^'\r\n]*'|"[^"$`\r\n]*")\])*$/i;
const PS_EXPR_OP = /^(?:-[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)|-(?:and|or|xor|join|is|isnot|as|f)|\+)$/i;
const WSL_VALUED = /^(-d|--distribution|-u|--user|--cd|--shell-type)$/i;
const RUNNER_SHELL = /^(?:node|npm|pnpm|yarn|bun|npx|pnpx|bunx|pwsh|powershell|cmd|bash|sh|zsh|dash|ksh|wsl|vitest|jest|mocha|pytest|python|python3|py|cargo|go|deno|tsx|dotnet)$/i;
const BRACE_ARG = /^(?:--test|-e|--eval|-p|--print|--run|test)$/;
const BRACE_CAP = 32;
const PS_SPLAT = /^@[A-Za-z_]\w*$/;

// One bash brace group, at most BRACE_CAP alternatives. Null when the word is not a {a,b} or {n..m} expansion.
function braceExpand(token) {
	const m = /\{([^{}]*)\}/.exec(String(token));
	if (!m || m[1] === '') return null;
	const body = m[1];
	const prefix = String(token).slice(0, m.index);
	const suffix = String(token).slice(m.index + m[0].length);
	let alts = null;
	let overflow = false;
	if (body.includes(',')) {
		alts = body.split(',');
		overflow = alts.length > BRACE_CAP;
		if (overflow) alts = alts.slice(0, BRACE_CAP);
	} else {
		const range = /^(-?\d+)\.\.(-?\d+)$/.exec(body);
		if (!range) return null;
		const from = Number(range[1]);
		const to = Number(range[2]);
		const step = from <= to ? 1 : -1;
		overflow = Math.abs(to - from) + 1 > BRACE_CAP;
		alts = [];
		for (let n = from; alts.length < BRACE_CAP && (step > 0 ? n <= to : n >= to); n += step) alts.push(String(n));
	}
	return { items: alts.map((alt) => prefix + alt + suffix), overflow };
}
function testRun(words, vars = null, opts = null, depth = 0) {
	if (depth > 12) return { what: 'cyclic variable expansion', never: true };
	let w = words.slice();
	const execCtx = Boolean(words && words.execCtx);
	const evalCtx = Boolean(words && words.evalCtx);
	const nextIsParen = Boolean(opts && opts.nextIsParen);
	const memberAfterParen = Boolean(opts && opts.memberAfterParen);
	const pipedIn = Boolean(words && words.pipedIn);
	let calledViaOp = false;
	if (w[0] === OPAQUE) return { what: 'eval or shell command with command substitution', never: true };
	while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) w.shift();
	if (w[0] === '&' || w[0] === '.') {
		if (w.length === 1) {
			return nextIsParen ? { what: `${w[0]} (...) dynamic invocation`, never: true } : null;
		}
		calledViaOp = true;
		w.shift();
	}
	for (;;) {
		if (!w.length) return null;
		const p0 = path.basename(posix(w[0])).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
		if (p0 === 'call') {
			w.shift();
			continue;
		}
		if (p0 === 'timeout') {
			w.shift();
			while (w.length && w[0].startsWith('-')) w.splice(0, TIMEOUT_VALUED.test(w[0]) ? 2 : 1);
			if (w.length) w.shift();
			continue;
		}
		if (p0 === 'xargs') {
			w.shift();
			while (w.length && w[0].startsWith('-')) w.splice(0, XARGS_VALUED.test(w[0]) ? 2 : 1);
			if (w.length && RUNNER_SHELL.test(path.basename(posix(w[0])).replace(/\.(exe|cmd|bat)$/i, ''))) {
				return { what: `xargs ${w[0]}`, never: true };
			}
			const inner = testRun(w, vars, null, depth);
			return inner ? { what: `xargs ${inner.what}`, never: true } : null;
		}
		if (p0 === 'wsl') {
			w.shift();
			while (w.length && w[0].startsWith('-')) {
				if (w[0] === '--' || w[0] === '-e' || w[0] === '--exec') { w.shift(); break; }
				w.splice(0, WSL_VALUED.test(w[0]) ? 2 : 1);
			}
			if (!w.length) return null;
			const inner = testRun(w, vars, null, depth + 1);
			return inner ? { what: `wsl ${inner.what}`, never: true } : null;
		}
		if (!/^(env|npx|pnpx|bunx|exec|time|nice|command|nohup)$/.test(p0)) break;
		w.shift();
		while (w.length && (w[0].startsWith('-') || /^[A-Za-z_]\w*=/.test(w[0]))) w.splice(0, PM_VALUED.test(w[0]) ? 2 : 1);
	}
	if (!w.length) return null;

	// Fail-closed on backtick-escaped or backtick-substituted program names (e.g. i`ex, st`art).
	if (/`/.test(w[0])) {
		return { what: `${w[0]} (backtick-escaped or substituted program)`, never: true };
	}
	// Fail-closed when eval/iex/Invoke-Expression carries any tainted or unresolved variable anywhere in its tokens.
	if (evalCtx && w.some((tok) => /[$`%!]/.test(tok) && (hasTaintedVar(tok, vars) || expandVarToken(tok, vars) === null))) {
		return { what: `${w.join(' ')} (dynamic eval/iex variable)`, never: true };
	}
	// Fail-closed on static .NET method calls like [System.Diagnostics.Process]::Start(...).
	if (/^\[[^\]]+\]::[A-Za-z_]\w*$/.test(w[0])) {
		return { what: `${w[0]} (static .NET invocation)`, never: true };
	}
	// Fail-closed on chained dynamic invocation methods like (Get-Command node).Invoke(...), [0].Invoke(...), or .'Invoke'().
	if (nextIsParen && /^(?:\[[^\]]*\])*(?:\.[A-Za-z_]\w*)+$/.test(w[0]) && PS_INVOKE_MEMBER.test(w[0].slice(w[0].lastIndexOf('.') + 1))) {
		return { what: `${w[0]}(...) (chained method invocation)`, never: true };
	}
	if (nextIsParen && w[0].startsWith('.') && /[$`'"%!]/.test(w[0])) {
		return { what: `${w[0]}(...) (dynamic member invocation)`, never: true };
	}
	if (calledViaOp && nextIsParen && PS_INVOKE_MEMBER.test(w[0])) {
		return { what: `${w[0]}(...) (quoted member invocation)`, never: true };
	}
	// Fail-closed on ForEach-Object member invocation: $x | % Invoke, -MemberName:Invoke, or % -MemberName ('Inv'+'oke').
	const p0m = path.basename(posix(w[0])).toLowerCase();
	if (p0m === '%' || p0m === 'foreach-object' || (p0m === 'foreach' && pipedIn)) {
		const rest = w.slice(1);
		const memberArg = (a) => {
			if (/[$`]/.test(a)) return true;
			if (a.startsWith('-')) {
				const ci = a.indexOf(':');
				return ci >= 0 && PS_INVOKE_MEMBER.test(a.slice(ci + 1));
			}
			return PS_INVOKE_MEMBER.test(a);
		};
		if ((nextIsParen && rest.every((a) => a.startsWith('-'))) || rest.some(memberArg)) {
			return { what: `${w[0]} ${rest.join(' ')} (member invocation)`, never: true };
		}
	}
	// Fail-closed on variable programs that resolve to or resemble a test runner.
	if (/[$`%!]/.test(w[0])) {
		if (nextIsParen && w[0].startsWith('$')) {
			return { what: `${w[0]}(...) (method invocation)`, never: true };
		}
		const varNames = extractVarNames(w[0]);
		const bashTouched = Boolean(vars && ((vars.opaqueWrite) || varNames.some((n) => (vars.bashWritten && vars.bashWritten.has(n)) || (vars.bashTainted && vars.bashTainted.has(n)))));
		const isPsPureValue = (
			!calledViaOp &&
			!execCtx &&
			!nextIsParen &&
			!memberAfterParen &&
			w.length === 1 &&
			PS_PURE_VALUE_EXPR.test(w[0]) &&
			vars && vars.psOnly &&
			varNames.length > 0 &&
			varNames.every((n) => vars.psOnly.has(n))
		);
		// Intake #105: a PowerShell comparison/match/logical expression ($x -eq 'a', $_.Name -like 'tests/*.test.mjs')
		// is never a command invocation when not preceded by &/. and not a Bash-written/tainted variable.
		const isPsPureExpr = (
			!calledViaOp &&
			!execCtx &&
			!nextIsParen &&
			!memberAfterParen &&
			!bashTouched &&
			w.length >= 2 &&
			PS_PURE_VALUE_EXPR.test(w[0]) &&
			PS_EXPR_OP.test(w[1]) &&
			(!hasTaintedVar(w[0], vars) || Boolean(vars && vars.psOnly && varNames.length > 0 && varNames.every((n) => vars.psOnly.has(n))))
		);
		if (isPsPureExpr) return null;
		if (hasTaintedVar(w[0], vars)) {
			if (isPsPureValue) return null;
			return { what: `${w[0]} (tainted variable program)`, never: true };
		}
		const expanded = expandVarToken(w[0], vars);
		if (expanded !== null) {
			const parts = expanded.trim().split(/\s+/).filter(Boolean);
			const resolvedProg = path.basename(posix(parts[0] || '')).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
			if (parts.length && (pipedIn || calledViaOp) && /^(?:iex|invoke-expression|eval|pwsh|powershell|cmd|(?:ba|z|da|k)?sh)$/.test(resolvedProg)) {
				return { what: `${w[0]} (${resolvedProg} piped or call-operator shell)`, never: true };
			}
			const varLower = new Set(varNames.map((n) => n.toLowerCase()));
			const chain = (opts && opts.varChain) || new Set();
			// Deleting every case stops the overflow before depth 12, so a value that names this chain is the cycle.
			const expandedNames = extractVarNames(expanded);
			if (expandedNames.some((n) => varLower.has(n.toLowerCase()) || chain.has(n.toLowerCase()))) {
				return { what: 'cyclic variable expansion', never: true };
			}
			const nextVars = vars ? new Map(vars) : null;
			if (nextVars) {
				if (vars.tainted) nextVars.tainted = vars.tainted;
				if (vars.psOnly) nextVars.psOnly = vars.psOnly;
				for (const key of [...nextVars.keys()]) {
					if (varLower.has(String(key).toLowerCase())) nextVars.delete(key);
				}
			}
			const nextChain = new Set(chain);
			for (const n of varLower) nextChain.add(n);
			const nextOpts = Object.assign({}, opts, { varChain: nextChain });
			const expandedWords = [...parts, ...w.slice(1)];
			if (pipedIn) expandedWords.pipedIn = true;
			if (execCtx) expandedWords.execCtx = true;
			if (evalCtx) expandedWords.evalCtx = true;
			const resolved = parts.length ? testRun(expandedWords, nextVars, nextOpts, depth + 1) : null;
			return resolved ? { what: `${w[0]} (${resolved.what})`, never: true } : null;
		}
		if (calledViaOp || execCtx) {
			return { what: `${w[0]} (unresolved dynamic invocation)`, never: true };
		}
		if (/^%[^%]+%$|^![^!]+!$/.test(w[0])) return { what: `${w[0]} (unresolved cmd variable)`, never: true };
		const tail = path.basename(posix(w[0]));
		if (tail && !/[$`%!]/.test(tail)) {
			const byTail = testRun([tail, ...w.slice(1)], null);
			if (byTail) return { what: `${w[0]} (${byTail.what})`, never: true };
		}
		const rest = w.slice(1);
		if (rest.some((a) => a === '--test' || /^(test-run|test-check|mutation-check|ci-install-check)\.mjs$/.test(path.basename(posix(a))) || /^(vitest|jest|mocha|pytest|unittest)$/.test(a) || TEST_FILE.test(posix(a)))) {
			return { what: `${w[0]} (unresolved test program)`, never: true };
		}
		return null;
	}

	const prog = path.basename(posix(w[0])).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
	const args = [];
	for (const tok of w.slice(1)) {
		const exp = /[$%!]/.test(tok) ? expandVarToken(tok, vars) : null;
		if (exp !== null) {
			const parts = exp.trim().split(/\s+/).filter(Boolean);
			args.push(...(parts.length ? parts : [tok]));
		} else {
			args.push(tok);
		}
	}
	// A powershell that reaches here still holds an encoded command the unwrap could not read: asked, never run.
	if ((prog === 'powershell' || prog === 'pwsh') && args.some((a) => isPwshEncFlag(a))) return { what: `${prog} encoded command`, never: true };
	if ((prog === 'powershell' || prog === 'pwsh') && nextIsParen && args.some((a) => isPwshCmdFlag(a))) return { what: `${prog} -c (...) dynamic command`, never: true };
	if (/^(start-process|saps|start)$/.test(prog)) {
		const spBare = (a) => a.replace(/^-[A-Za-z_][A-Za-z0-9_-]*:/, '');
		const spHit = (part) => /^(node|npm|pnpm|yarn|bun|npx|pnpx|bunx|pwsh|powershell|cmd|bash|sh|zsh|dash|ksh|wsl|vitest|jest|mocha|pytest|python|python3|py|cargo|go|deno|tsx|dotnet)$/i.test(path.basename(posix(part)).replace(/\.(exe|cmd|bat)$/i, '')) || /--test\b/i.test(part) || TEST_FILE.test(posix(part));
		if (pipedIn || nextIsParen || args.some((a) => /[$`%!]/.test(a) || PS_SPLAT.test(a) || spBare(a).split(',').some((part) => spHit(part)))) {
			return { what: `${prog} (dynamic process launch)`, never: true };
		}
	}
	if (/^(invoke-command|icm)$/.test(prog)) {
		if (pipedIn || nextIsParen || args.some((a) => /[$`%!]/.test(a) || PS_SPLAT.test(a) || TEST_FILE.test(posix(a)))) {
			return { what: `${prog} (dynamic invocation)`, never: true };
		}
	}
	if (RUNNER_SHELL.test(prog) && nextIsParen && (w[w.length - 1] === '@' || args[args.length - 1] === '@')) {
		return { what: `${prog} @(...) splat`, never: true };
	}
	if (/[{}]/.test(w[0])) {
		const heads = braceExpand(w[0]);
		if (heads && (heads.overflow || heads.items.some((h) => RUNNER_SHELL.test(path.basename(posix(h)).replace(/\.(exe|cmd|bat)$/i, ''))))) {
			return { what: `${w[0]} (brace expansion)`, never: true };
		}
	}
	if (/^(?:node|npm|pnpm|yarn|bun)$/.test(prog)) {
		for (const a of args) {
			if (!a.includes('{')) continue;
			const alts = braceExpand(a);
			if (alts && (alts.overflow || alts.items.some((item) => BRACE_ARG.test(item) || TEST_FILE.test(posix(item))))) {
				return { what: `${prog} ${a} (brace expansion)`, never: true };
			}
		}
	}
	const files = (list) => list.filter((a, k) => !a.startsWith('-') && !(k > 0 && VALUED.test(list[k - 1])) && !a.includes('=') && !/^(?:\d*[<>]|&>)/.test(a) && !(k > 0 && REDIRECT.test(list[k - 1]))).map((a) => gitBashPath(a, process.platform));
	const finish = (r) => (r && r.files && r.files.some((f) => f.includes('{}')) ? { what: `${r.what} via find -exec`, never: true } : r);

	if (prog === 'node') {
		let scriptAt = -1;
		let inlineCode = null;
		let hasTestFlag = false;
		for (let k = 0; k < args.length; k++) {
			const a = args[k];
			if (a === '--run' || a.startsWith('--run=')) {
				const rn = a === '--run' ? (args[k + 1] || '') : a.slice('--run='.length);
				if (/^(test|t|tst)(:|$)/i.test(rn)) return finish({ what: `node --run ${rn}`, files: [] });
				if (!rn || /[$`%!]/.test(rn)) return { what: 'node --run with unresolved script', never: true };
				if (a === '--run') k++;
				continue;
			}
			if (!hasTestFlag) {
				if (/^--(eval|print)=/.test(a)) { inlineCode = a.slice(a.indexOf('=') + 1); break; }
				if (/^-[ep]./.test(a)) { inlineCode = a.slice(2); break; }
				if (/^(-e|--eval|-p|--print)$/.test(a)) { inlineCode = args[k + 1] || ''; break; }
			}
			if (a === '--test') { hasTestFlag = true; continue; }
			if (NODE_VALUED.test(a)) { k++; continue; }
			if (!a.startsWith('-')) { scriptAt = k; break; }
		}
		if (inlineCode !== null) {
			if (hasTaintedVar(inlineCode, vars)) {
				return { what: 'node -e with tainted shell variable', never: true };
			}
			const folded = normalizeInlineJs(inlineCode, vars);
			if (INLINE_RUNNER.test(inlineCode) || INLINE_RUNNER.test(folded)) {
				return { what: 'node -e spawning a test runner', never: true };
			}
			const spawnsProc = /\bchild_process\b|\b(?:exec|spawn|fork)(?:File)?(?:Sync)?\s*\(/.test(folded);
			if (spawnsProc && /\bprocess\.argv\b/.test(folded)) {
				return { what: 'node -e spawning a process from process.argv', never: true };
			}
			return null;
		}
		const nodeOpts = scriptAt >= 0 ? args.slice(0, scriptAt) : args;
		const isTestPatternArg = (a, k) => /^--test-(?:name|skip)-pattern=/.test(a) || (k > 0 && /^--test-(?:name|skip)-pattern$/.test(nodeOpts[k - 1]));
		if (nodeOpts.some((a, k) => !isTestPatternArg(a, k) && /[$`%!]/.test(a)) || (scriptAt >= 0 && /[$`%!]/.test(args[scriptAt]))) {
			return { what: 'node with unresolved variable', never: true };
		}
		const script = scriptAt >= 0 ? args[scriptAt] : null;
		if (hasTestFlag) {
			const namedOne = nodeOpts.some((a, k) =>
				(a === '--test-name-pattern' && Boolean(nodeOpts[k + 1]) && !nodeOpts[k + 1].startsWith('-')) ||
				(a.startsWith('--test-name-pattern=') && a.slice('--test-name-pattern='.length).length > 0)
			);
			return finish({ what: 'node --test', files: files(args.filter((a) => a !== '--test')), namedOne });
		}
		const base = script ? path.basename(posix(script)) : '';
		if (base === 'test-check.mjs') {
			const rest = args.slice(args.indexOf(script) + 1);
			const fault = boundedTestCheckFault(rest);
			return fault ? { what: fault, never: true } : null;
		}
		if (/^(mutation-check|ci-install-check)\.mjs$/.test(base)) return { what: `${base} (a CI-only check)`, never: true };
		if (base === 'test-run.mjs') {
			const rest = args.slice(args.indexOf(script) + 1);
			if (rest.includes('--measure')) {
				const fault = measureFault(rest);
				return fault ? { what: fault, never: true } : null;
			}
			if (rest.includes('--changed') && !rest.includes('--pick')) return { what: 'test-run.mjs --changed (it widens to every test the change reaches)', never: true };
			// --pick only prints with --changed; alone it runs the whole suite (the build 20 sweep).
			if ((rest.includes('--pick') && rest.includes('--changed')) || rest.includes('--map')) return null;
			if (rest.includes('--pick')) return { what: 'test-run.mjs --pick without --changed runs the whole suite', never: true };
			return finish({ what: 'test-run.mjs', files: files(rest) });
		}
		// A test file run as a script, or preloaded with -r, --require or --import, is a test run too: each one counts.
		if (pipedIn && scriptAt < 0 && inlineCode === null && !hasTestFlag && !args.some((a) => /^(-v|--version|-h|--help)$/.test(a))) {
			return { what: 'piped stdin into node', never: true };
		}
		const named = [script, ...preloadTargets(nodeOpts), ...(script ? files(args.slice(scriptAt + 1)) : [])].filter((f) => f && TEST_FILE.test(posix(f)));
		const testFiles = [...new Set(named)];
		const hit = testFiles.length ? finish({ what: 'node', files: testFiles }) : null;
		if (hit && !hit.never && !nodeOpts.length && script && base.toLowerCase() === 'unit-lock.mjs') {
			hit.unitLockScript = script;
		}
		return hit;
	}
	if (/^(npm|pnpm|yarn|bun)$/.test(prog)) {
		// The words that are not options (npm --prefix x -s run-script test): the first is the subcommand.
		const plain = [];
		for (let k = 0; k < args.length; k++) {
			if (args[k] === '--') { plain.push(...args.slice(k)); break; }
			if (args[k].startsWith('-')) { if (PM_VALUED.test(args[k])) k++; continue; }
			plain.push(args[k]);
		}
		const at = /^(run|run-script|rum|urn|exec|x|dlx)$/.test(plain[0] || '') ? 1 : 0;
		const sub = plain[at];
		if (/[$`%!]/.test(plain[0] || '') || (sub && /[$`%!]/.test(sub))) {
			return { what: `${prog} with unresolved subcommand`, never: true };
		}
		// An exec verb runs the program after it: the same run as that program started directly.
		if (/^(exec|x|dlx)$/.test(plain[0] || '') && !/^(test|t|tst|it|cit|install-test|clean-install-test)(:|$)/.test(sub || '') && !/^(jest|vitest|mocha)$/.test(sub || '')) {
			const inner = args.slice(args.indexOf(plain[0]) + 1);
			const dash = inner.indexOf('--');
			if (dash >= 0) inner.splice(dash, 1);
			return testRun(inner, vars);
		}
		if (!/^(test|t|tst|it|cit|install-test|clean-install-test)(:|$)/.test(sub || '') && !/^(jest|vitest|mocha)$/.test(sub || '')) return null;
		const dash = args.indexOf('--');
		const rawRest = (dash < 0 ? plain.slice(at + 1) : args.slice(dash + 1)).filter((a) => !(sub === 'vitest' && a === 'run'));
		return finish({ what: `${prog} ${sub}`, files: files(rawRest) });
	}
	if (/^(jest|vitest|mocha|pytest)$/.test(prog)) return finish({ what: prog, files: files(args.filter((a) => a !== 'run')).map((f) => f.split('::')[0]) });
	if (/^python[0-9.]*$|^py$/.test(prog) && args[0] === '-m' && /^(pytest|unittest)$/.test(args[1] || '')) return finish({ what: `python -m ${args[1]}`, files: files(args.slice(2)).map((f) => f.split('::')[0]) });
	// A go package is a folder: it is marked dir so the check reads it as one (a path resolve drops a trailing slash).
	if (prog === 'go' && args[0] === 'test') return finish({ what: 'go test', files: files(args.slice(1)).filter((f) => !f.endsWith('...')).map((f) => `dir:${f.replace(/\/$/, '')}`) });
	if (/^(cargo|dotnet)$/.test(prog) && args[0] === 'test') return args.length > 1 ? null : { what: `${prog} test`, files: [] };
	return null;
}

function boundedTestCheckFault(rest) {
	if (rest.includes('--static-only') && !rest.includes('--windows')) return null;
	const rawValues = [];
	let hasFiles = false;
	for (let k = 0; k < rest.length; k++) {
		const a = rest[k];
		if (a === '--files') {
			hasFiles = true;
			const v = rest[k + 1];
			if (!v || v.startsWith('-')) return 'test-check.mjs --files requires 1..2 file paths';
			rawValues.push(v);
			k++;
			continue;
		}
		if (a.startsWith('--files=')) {
			return 'test-check.mjs --files= is not accepted; use space-separated --files <path>';
		}
		if (/^--(strict|all|windows|slice|record)(=|$)/.test(a)) {
			return `test-check.mjs ${a} (unbounded or CI-only flag)`;
		}
		if (a.startsWith('-') && !/^--(json|a1-only|static-only)$/.test(a)) {
			return `test-check.mjs ${a} (flag not allowed in bounded local run)`;
		}
	}
	if (!hasFiles) return 'test-check.mjs (a CI-only check)';
	const entries = rawValues.flatMap((v) => v.split(',')).map((s) => s.trim());
	if (entries.length === 0 || entries.length > MAX_FIX_FILES) {
		return `test-check.mjs --files (${entries.length} files exceeds K150 cap of ${MAX_FIX_FILES})`;
	}
	for (const entry of entries) {
		const norm = posix(entry);
		if (!norm) return 'test-check.mjs --files has an empty entry';
		if (/[*?[\]{}$`%!]/.test(norm)) return `test-check.mjs --files rejects wildcard or expansion in ${entry}`;
		if (path.isAbsolute(entry) || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return `test-check.mjs --files rejects absolute path ${entry}`;
		if (norm.split('/').includes('..')) return `test-check.mjs --files rejects traversal in ${entry}`;
	}
	return null;
}

function logOpen(cwd, cause) {
	try {
		const common = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
		if (common.status === 0) fs.appendFileSync(path.join(common.stdout.trim(), 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'test-scope', cause })}\n`);
	} catch { /* nothing more to do */ }
}

function tagRootOf(dir, realRoot, rootBranch) {
	if (normCase(dir) === normCase(realRoot)) {
		if (rootBranch !== null) return null;
		return isReleaseTag(realRoot) ? realRoot : null;
	}
	const top = git(dir, 'rev-parse', '--show-toplevel');
	if (top.status !== 0) return null;
	if (git(dir, 'symbolic-ref', '-q', 'HEAD').status === 0) return null;
	if (!isReleaseTag(dir)) return null;
	const root = top.stdout.trim();
	return safeReal(root) || path.resolve(root);
}

function fileImports(filePath) {
	let text = '';
	try {
		const fd = fs.openSync(filePath, 'r');
		try {
			const buf = Buffer.allocUnsafe(256 * 1024);
			const n = fs.readSync(fd, buf, 0, buf.length, 0);
			text = buf.slice(0, n).toString('utf8');
		} finally { fs.closeSync(fd); }
	} catch { return []; }
	const specs = [];
	for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)(?:['"]([^'"]+)['"]|`([^`$]+)`)/g)) {
		specs.push(m[1] || m[2] || '');
	}
	const out = [];
	for (const spec of specs) {
		if (!spec) continue;
		let raw = spec;
		if (/^file:\/\//i.test(raw)) {
			try { raw = fileURLToPath(raw); } catch { continue; }
		} else if (!/^(?:\.\.?[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(raw)) {
			continue;
		}
		const base = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(filePath), raw);
		let added = false;
		for (const cand of [base, `${base}.mjs`, `${base}.cjs`, `${base}.js`, path.join(base, 'index.mjs'), path.join(base, 'index.cjs'), path.join(base, 'index.js')]) {
			const r = safeReal(cand);
			if (r) { out.push(r); added = true; break; }
		}
		if (!added) out.push(path.resolve(base));
	}
	return out;
}

function hasNestedGit(dir, rootDir) {
	let entries;
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
	for (const e of entries) {
		if (e.name === 'node_modules') continue;
		if (e.name === '.git') {
			if (normCase(dir) !== normCase(rootDir)) return true;
			continue;
		}
		if (e.isDirectory() && hasNestedGit(path.join(dir, e.name), rootDir)) return true;
	}
	return false;
}

function treeOutsideRepo(realTarget, realRoot, getRepoInodes, seen = new Set()) {
	if (!realTarget || overlaps(realTarget, realRoot)) return false;
	const key = normCase(realTarget);
	if (seen.has(key)) return true;
	seen.add(key);
	let st;
	try { st = fs.statSync(realTarget, { bigint: true }); } catch { return false; }
	if (!st.isDirectory()) {
		if (st.isFile() && st.nlink > 1n && getRepoInodes().has(`${st.dev}:${st.ino}`)) return false;
		for (const imp of fileImports(realTarget)) {
			if (!treeOutsideRepo(imp, realRoot, getRepoInodes, seen)) return false;
		}
		return true;
	}
	let entries;
	try { entries = fs.readdirSync(realTarget, { withFileTypes: true }); } catch { return false; }
	for (const e of entries) {
		const childReal = safeReal(path.join(realTarget, e.name));
		if (!treeOutsideRepo(childReal, realRoot, getRepoInodes, seen)) return false;
	}
	return true;
}

function treeInsideTag(realTarget, tagRoot, projectRoot, seen = new Set()) {
	if (!realTarget || !isInsideOrEqual(realTarget, tagRoot)) return false;
	if (normCase(tagRoot) !== normCase(projectRoot) && overlaps(realTarget, projectRoot)) return false;
	const key = normCase(realTarget);
	if (seen.has(key)) return true;
	seen.add(key);
	let st;
	try { st = fs.statSync(realTarget); } catch { return false; }
	const checkDir = st.isDirectory() ? realTarget : path.dirname(realTarget);
	const top = git(checkDir, 'rev-parse', '--show-toplevel');
	const topReal = top.status === 0 ? (safeReal(top.stdout.trim()) || path.resolve(top.stdout.trim())) : '';
	if (!topReal || normCase(topReal) !== normCase(tagRoot)) return false;
	if (!st.isDirectory()) {
		for (const imp of fileImports(realTarget)) {
			if (!treeInsideTag(imp, tagRoot, projectRoot, seen)) return false;
		}
		return true;
	}
	if (hasNestedGit(realTarget, tagRoot)) return false;
	let entries;
	try { entries = fs.readdirSync(realTarget, { withFileTypes: true }); } catch { return false; }
	for (const e of entries) {
		if (e.name === '.git' || e.name === 'node_modules') continue;
		const childReal = safeReal(path.join(realTarget, e.name));
		if (!treeInsideTag(childReal, tagRoot, projectRoot, seen)) return false;
	}
	return true;
}

/** The files of the current fix, repo-relative: uncommitted changes, untracked files, and HEAD when ahead of base. */
function changeSet(cwd, headBranch) {
	if (headBranch === null && isReleaseTag(cwd)) return null;
	const refsOut = git(cwd, 'for-each-ref', '--format=%(refname)\t%(symref:short)', 'refs/remotes', 'refs/heads/main', 'refs/heads/master').stdout;
	let originHead = '';
	let hasRemotes = false;
	const known = new Set();
	const remotes = [];
	for (const line of refsOut.split('\n')) {
		if (!line.trim()) continue;
		const [full, sym = ''] = line.split('\t');
		if (full === 'refs/remotes/origin/HEAD' && sym.trim()) {
			originHead = sym.trim();
			hasRemotes = true;
		} else if (full.startsWith('refs/remotes/')) {
			const short = full.slice('refs/remotes/'.length).trim();
			hasRemotes = true;
			known.add(short);
			remotes.push(short);
		} else if (full.startsWith('refs/heads/')) {
			known.add(full.slice('refs/heads/'.length).trim());
		}
	}
	const base = (originHead && known.has(originHead) ? originHead : '')
		|| ['origin/main', 'origin/master', ...remotes.filter((r) => /\/(main|master)$/.test(r)), 'main', 'master'].find((b) => known.has(b))
		|| '';
	// A local base that is the branch itself (no remote, on main) leaves nothing to compare with: let the call through.
	if (base && !base.includes('/') && headBranch === base && !hasRemotes) {
		logOpen(cwd, `no base to compare with: ${base} is the branch HEAD is on`);
		return null;
	}
	const mb = base ? git(cwd, 'merge-base', 'HEAD', base).stdout.trim() : '';
	const head = mb ? git(cwd, 'rev-parse', 'HEAD').stdout.trim() : '';
	const diff = git(cwd, 'diff', '--name-only', 'HEAD');
	const fresh = git(cwd, 'ls-files', '--full-name', '--others', '--exclude-standard', ':/');
	if (diff.status !== 0 || fresh.status !== 0) throw new Error('git diff failed');
	const lastCommit = mb && head && head !== mb ? git(cwd, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').stdout : '';
	return new Set(`${diff.stdout}\n${fresh.stdout}\n${lastCommit}`.split('\n').map((x) => x.trim()).filter(Boolean));
}

const RECEIPT_PAYLOAD_KEYS = ['alg', 'at', 'base', 'head', 'testIntegrity', 'unit', 'unitCheck'];

function recordDirName(dir) {
	const full = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	const sha = crypto.createHash('sha256').update(full).digest('hex');
	return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${sha.slice(0, 10)}`;
}

/** Read a regular non-symlink file, returning Buffer/utf8 or null if missing, symlinked, or non-file. */
function readNonLinkFile(filePath, encoding = null) {
	try {
		const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile()) return null;
		return encoding ? fs.readFileSync(filePath, encoding) : fs.readFileSync(filePath);
	} catch {
		return null;
	}
}

const UNIT_LOCK_SHA_RE = /^[0-9a-f]{64}$/;

/**
 * True iff script resolves strictly to the non-symlink, non-junction pinned
 * <pinnedClaudeHome>/kit-tools/unit-lock.mjs whose SHA-256 matches kit-install.json.
 * Fails closed and always returns a deterministic boolean.
 */
function isTrustedUnitLock(script, fromDir) {
	try {
		if (typeof script !== 'string' || !script || typeof fromDir !== 'string' || !fromDir) return false;
		if (/[$`%!]|[*?[\]]/.test(script)) return false;
		const home = pinnedClaudeHome();
		if (typeof home !== 'string' || !home) return false;
		const homeStat = fs.lstatSync(home, { throwIfNoEntry: false });
		if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory() || isLinkPath(home)) return false;
		const homeReal = safeReal(home);
		if (!homeReal) return false;
		const toolsDir = path.join(home, 'kit-tools');
		const toolsStat = fs.lstatSync(toolsDir, { throwIfNoEntry: false });
		if (!toolsStat || toolsStat.isSymbolicLink() || !toolsStat.isDirectory() || isLinkPath(toolsDir)) return false;
		const installPath = path.join(home, 'kit-install.json');
		if (isLinkPath(installPath)) return false;
		const rawInstall = readNonLinkFile(installPath, 'utf8');
		if (!rawInstall) return false;
		const installDoc = JSON.parse(rawInstall);
		if (!installDoc || typeof installDoc !== 'object' || Array.isArray(installDoc)) return false;
		if (!installDoc.files || typeof installDoc.files !== 'object' || Array.isArray(installDoc.files)) return false;
		const want = installDoc.files['kit-tools/unit-lock.mjs'];
		if (typeof want !== 'string' || !UNIT_LOCK_SHA_RE.test(want)) return false;
		const normScript = gitBashPath(script, process.platform);
		const cand = path.resolve(fromDir, normScript);
		const pinned = path.resolve(toolsDir, 'unit-lock.mjs');
		if (normCase(cand) !== normCase(pinned)) return false;
		if (isLinkPath(cand)) return false;
		const candReal = safeReal(cand);
		const pinnedReal = safeReal(path.join(homeReal, 'kit-tools', 'unit-lock.mjs'));
		if (!candReal || !pinnedReal || normCase(candReal) !== normCase(pinnedReal)) return false;
		const bytes = readNonLinkFile(cand);
		if (!bytes) return false;
		const got = crypto.createHash('sha256').update(bytes).digest('hex');
		return crypto.timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(want, 'hex'));
	} catch {
		return false;
	}
}

/** Resolve claudeHome: pinned to installed parent or ~/.claude outside NODE_TEST_CONTEXT. */
function pinnedClaudeHome() {
	const inTest = Boolean(process.env.NODE_TEST_CONTEXT);
	const parent = path.resolve(__dirname, '..');
	const installed = path.basename(__dirname).toLowerCase() === 'kit-hooks'
		&& path.basename(parent).toLowerCase() !== 'user'
		? parent : null;
	if (!inTest) return installed || path.join(os.homedir(), '.claude');
	return process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || installed || path.join(os.homedir(), '.claude');
}

function isLinkPath(p) {
	try {
		if (fs.lstatSync(p).isSymbolicLink()) return true;
		fs.readlinkSync(p);
		return true;
	} catch { return false; }
}

function hasSymlinkAncestor(targetPath, stopAt = null) {
	const abs = path.resolve(targetPath);
	const stop = stopAt ? path.resolve(stopAt) : null;
	let cur = abs;
	while (true) {
		if (isLinkPath(cur)) return true;
		if (stop && normCase(cur) === normCase(stop)) break;
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return false;
}

/** Locate the 32-byte non-symlink red-run HMAC key for this repo under claudeHome/kit-guard. */
function readRedRunKey(realRoot, root, cwd, overrideHome = null) {
	const homeDir = overrideHome || pinnedClaudeHome();
	if (!homeDir) return null;
	try {
		const homeStat = fs.lstatSync(homeDir, { throwIfNoEntry: false });
		if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory()) return null;
		const homeReal = safeReal(homeDir);
		const guardRoot = path.join(homeDir, 'kit-guard');
		const rootStat = fs.lstatSync(guardRoot, { throwIfNoEntry: false });
		if (!homeReal || !rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
		const guardReal = safeReal(guardRoot);
		if (!guardReal || normCase(guardReal) !== normCase(path.join(homeReal, 'kit-guard'))) return null;
		const cands = [path.resolve(root), realRoot];
		const absCwd = path.resolve(cwd);
		const realCwd = safeReal(absCwd);
		if (isInsideOrEqual(absCwd, realRoot)) cands.push(absCwd);
		if (realCwd && isInsideOrEqual(realCwd, realRoot)) cands.push(realCwd);
		const tried = new Set();
		for (const dir of cands) {
			const recName = recordDirName(dir);
			if (tried.has(recName)) continue;
			tried.add(recName);
			const recDir = path.join(guardRoot, recName);
			const recStat = fs.lstatSync(recDir, { throwIfNoEntry: false });
			if (!recStat || recStat.isSymbolicLink() || !recStat.isDirectory()) continue;
			const recReal = safeReal(recDir);
			if (!recReal || normCase(recReal) !== normCase(path.join(guardReal, recName))) continue;
			const buf = readNonLinkFile(path.join(recDir, 'red-run.key'));
			if (buf && buf.length === 32) return buf;
		}
	} catch { /* ignore */ }
	return null;
}

/**
 * Load Tier 2 (common/kit-gate-lock.json + kit-unit-files.txt) and Tier 3 (common/kit-unit-close.jsonl) test sets.
 * Never reads .kit/ gate-lock copies or unsigned kit-wave-gate.json; fails closed on corrupt/drifted locks or plans.
 */
function loadGateState(realRoot, root, rootBranch, cwd) {
	const unitFiles = new Set();
	const receiptFiles = new Set();
	let lockError = null;
	const com = git(realRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
	const commonDir = com.status === 0 ? (safeReal(com.stdout.trim()) || path.resolve(com.stdout.trim())) : null;
	if (!commonDir) return { unitFiles, receiptFiles, lockError };

	const verifyPlan = (lockPlanRel) => {
		const planLockRaw = readNonLinkFile(path.join(commonDir, 'kit-plan-lock.json'), 'utf8');
		if (planLockRaw === null) return { ok: false, error: 'missing kit-plan-lock.json' };
		let planLock;
		try { planLock = JSON.parse(planLockRaw); } catch { return { ok: false, error: 'corrupt kit-plan-lock.json' }; }
		if (!planLock || typeof planLock !== 'object' || Array.isArray(planLock)) return { ok: false, error: 'invalid kit-plan-lock.json' };
		if (typeof planLock.planSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(planLock.planSha256)) return { ok: false, error: 'invalid planSha256 in kit-plan-lock.json' };
		const planRel = lockPlanRel || (typeof planLock.plan === 'string' ? planLock.plan : '');
		if (!planRel) return { ok: false, error: 'missing plan path for gate verification' };
		if (lockPlanRel && typeof planLock.plan === 'string' && posix(lockPlanRel) !== posix(planLock.plan)) {
			return { ok: false, error: 'plan path mismatch between kit-gate-lock.json and kit-plan-lock.json' };
		}
		const rawPlanPath = path.resolve(realRoot, planRel);
		const planText = readNonLinkFile(rawPlanPath, 'utf8');
		const realPlanPath = safeReal(rawPlanPath);
		if (planText === null || !realPlanPath || !isInsideOrEqual(realPlanPath, realRoot)) {
			return { ok: false, error: 'missing or unsafe live plan file' };
		}
		const liveSha = crypto.createHash('sha256').update(planText.replace(/\r\n/g, '\n')).digest('hex');
		if (liveSha !== planLock.planSha256) return { ok: false, error: 'plan drifted since kit-plan-lock.json' };
		return { ok: true, planSha256: planLock.planSha256, plan: planRel };
	};

	const gateLockPath = path.join(commonDir, 'kit-gate-lock.json');
	const gateLockStat = fs.lstatSync(gateLockPath, { throwIfNoEntry: false });
	let gateLockPlan = null;
	let tier2Valid = false;
	if (gateLockStat) {
		const rawLock = readNonLinkFile(gateLockPath, 'utf8');
		if (rawLock === null) {
			lockError = 'kit-gate-lock.json is a symlink or non-file';
		} else {
			let lock = null;
			try { lock = JSON.parse(rawLock); } catch { lock = null; }
			if (!lock || typeof lock !== 'object' || Array.isArray(lock)) {
				lockError = 'corrupt kit-gate-lock.json';
			} else if (typeof lock.branch !== 'string' || !rootBranch || lock.branch !== rootBranch) {
				lockError = 'kit-gate-lock.json branch mismatch';
			} else if (typeof lock.startedCommit !== 'string' || !/^[0-9a-f]{40}$/.test(lock.startedCommit)) {
				lockError = 'kit-gate-lock.json invalid startedCommit';
			} else if (typeof lock.plan !== 'string' || !lock.plan) {
				lockError = 'kit-gate-lock.json missing plan path';
			} else {
				const planRes = verifyPlan(lock.plan);
				if (!planRes.ok) {
					lockError = planRes.error;
				} else if ('planSha256' in lock && lock.planSha256 !== planRes.planSha256) {
					lockError = 'kit-gate-lock.json planSha256 mismatch';
				} else {
					gateLockPlan = lock.plan;
					tier2Valid = true;
				}
			}
		}
	}

	if (tier2Valid) {
		const gp = git(realRoot, 'rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt');
		const unitCandidates = [];
		if (gp.status === 0 && gp.stdout.trim()) unitCandidates.push(gp.stdout.trim());
		const commonUnit = path.join(commonDir, 'kit-unit-files.txt');
		if (!unitCandidates.some((p) => normCase(path.resolve(p)) === normCase(commonUnit))) unitCandidates.push(commonUnit);
		for (const cand of unitCandidates) {
			const txt = readNonLinkFile(cand, 'utf8');
			if (txt === null) continue;
			for (const rawLine of txt.split(/\r?\n/)) {
				const trimmed = rawLine.trim();
				if (!trimmed || trimmed.startsWith('#')) continue;
				const clean = trimmed.replace(/\s+#.*$/, '').trim();
				if (clean) unitFiles.add(posix(clean).replace(/^\.\//, ''));
			}
			break;
		}
	}

	const closeRaw = !lockError ? readNonLinkFile(path.join(commonDir, 'kit-unit-close.jsonl'), 'utf8') : null;
	if (closeRaw !== null) {
		const planOk = verifyPlan(gateLockPlan);
		const keyBuf = planOk.ok ? readRedRunKey(realRoot, root, cwd) : null;
		if (!planOk.ok) {
			lockError = lockError || planOk.error;
		} else if (keyBuf) {
			for (const line of closeRaw.split(/\r?\n/)) {
				if (!line.trim()) continue;
				let row;
				try { row = JSON.parse(line); } catch { continue; }
				if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
				const allKeys = Object.keys(row).sort();
				const payloadKeys = allKeys.filter((k) => k !== 'hmac');
				if (allKeys.length !== 8 || payloadKeys.length !== 7 || !RECEIPT_PAYLOAD_KEYS.every((k, idx) => payloadKeys[idx] === k)) continue;
				if (row.alg !== 'hmac-sha256' || row.testIntegrity !== 0 || row.unitCheck !== 0) continue;
				if (typeof row.at !== 'string' || !row.at || typeof row.unit !== 'string' || !row.unit) continue;
				if (typeof row.base !== 'string' || !/^[0-9a-f]{40}$/.test(row.base)) continue;
				if (typeof row.head !== 'string' || !/^[0-9a-f]{40}$/.test(row.head)) continue;
				if (typeof row.hmac !== 'string' || !/^[0-9a-f]{64}$/.test(row.hmac)) continue;
				const canonicalObj = {};
				for (const k of RECEIPT_PAYLOAD_KEYS) canonicalObj[k] = row[k];
				const expected = crypto.createHmac('sha256', keyBuf).update(JSON.stringify(canonicalObj)).digest();
				const got = Buffer.from(row.hmac, 'hex');
				if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) continue;
				if (git(realRoot, 'merge-base', '--is-ancestor', row.head, 'HEAD').status !== 0) continue;
				if (git(realRoot, 'merge-base', '--is-ancestor', row.base, row.head).status !== 0) continue;
				const df = git(realRoot, 'diff', '--name-only', row.base, row.head);
				if (df.status !== 0) continue;
				for (const f of df.stdout.split('\n').map((x) => x.trim()).filter(Boolean)) {
					receiptFiles.add(posix(f));
				}
			}
		}
	}

	return { unitFiles, receiptFiles, lockError };
}

function canonJson(v) {
	if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonJson(x))).join(',')}]`;
	if (v !== null && typeof v === 'object') {
		return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
	}
	return JSON.stringify(v === undefined ? null : v);
}

const RECEIPT_MAX_TTL_MS = 4 * 60 * 60 * 1000;
const RECEIPT_SKEW_MS = 60 * 1000;
const RAIL_KILL_MAX_BYTES = 4096;
const RAIL_KILL_MAX_EPOCH = 2147483647;

function worktreeSlotOf(realRoot) {
	const norm = normCase(realRoot);
	const base = path.basename(norm).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'wt';
	const hash = crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 12);
	return `${base}-${hash}`;
}

/** Fail-closed owner rail-kill check using pinned claudeHome; returns true if killed or tampered. */
function isRailKilledFor(realRoot, root, commonDir, keyBuf, homeDir) {
	const guardDir = path.join(path.resolve(homeDir), 'kit-guard');
	if (hasSymlinkAncestor(guardDir)) return true;
	const dirs = [realRoot, path.resolve(root)];
	if (commonDir && path.basename(commonDir) === '.git') dirs.push(path.dirname(commonDir));
	const names = new Set();
	for (const d of dirs) {
		names.add(recordDirName(d));
		const r = safeReal(d);
		if (r) names.add(recordDirName(r));
	}
	let active = null;
	for (const rec of names) {
		const killFile = path.join(guardDir, rec, 'rail-kill.json');
		if (hasSymlinkAncestor(killFile)) return true;
		const st = fs.lstatSync(killFile, { throwIfNoEntry: false });
		if (!st) continue;
		if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > RAIL_KILL_MAX_BYTES) return true;
		const raw = fs.readFileSync(killFile, 'utf8');
		if (!/^[\x20-\x7e\r\n]+$/.test(raw)) return true;
		let doc;
		try { doc = JSON.parse(raw); } catch { return true; }
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return true;
		if ((doc.mode !== 'off' && doc.mode !== 'hard') || !Number.isSafeInteger(doc.epoch) || doc.epoch < 0 || doc.epoch > RAIL_KILL_MAX_EPOCH) return true;
		if (doc.alg !== 'hmac-sha256' || typeof doc.hmac !== 'string' || !/^[0-9a-f]{64}$/i.test(doc.hmac)) return true;
		const body = { ...doc };
		delete body.hmac;
		const expected = crypto.createHmac('sha256', keyBuf).update(canonJson(body), 'utf8').digest();
		const got = Buffer.from(doc.hmac, 'hex');
		if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return true;
		if (!active || doc.epoch > active.epoch) active = doc;
	}
	return Boolean(active && active.mode === 'hard');
}

/**
 * Load verified Top-2 recovery rail suites from per-worktree kit-recovery-receipt.json (#169).
 * Requires regular non-symlink file (nlink === 1, <= 1536 B pure ASCII, no symlink ancestor), valid HMAC with
 * pinned red-run.key, rail-kill not active/tampered, live HEAD/treeSha/patchSha/worktreeSlot/baseRef match,
 * valid issuedAt, and non-expired TTL within RECEIPT_MAX_TTL_MS. Returns empty Set on any failure (fail-closed).
 */
function loadRecoveryTop2(realRoot, root, cwd) {
	const top2 = new Set();
	try {
		const gp = git(realRoot, 'rev-parse', '--path-format=absolute', '--git-path', 'kit-recovery-receipt.json');
		if (gp.status !== 0 || !gp.stdout.trim()) return top2;
		const file = path.resolve(gp.stdout.trim());
		const com = git(realRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
		const commonDir = com.status === 0 && com.stdout.trim() ? (safeReal(com.stdout.trim()) || path.resolve(com.stdout.trim())) : null;
		if (hasSymlinkAncestor(file, commonDir || path.dirname(file))) return top2;
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 1536) return top2;
		const raw = fs.readFileSync(file, 'utf8');
		if (!/^[\x20-\x7e\r\n]+$/.test(raw)) return top2;
		const doc = JSON.parse(raw);
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return top2;
		if (doc.alg !== 'hmac-sha256' || typeof doc.hmac !== 'string' || !/^[0-9a-f]{64}$/i.test(doc.hmac)) return top2;
		const nowMs = Date.now();
		const expMs = typeof doc.expiresAt === 'string' ? Date.parse(doc.expiresAt) : Number.NaN;
		if (Number.isNaN(expMs) || expMs <= nowMs || expMs - nowMs > RECEIPT_MAX_TTL_MS + RECEIPT_SKEW_MS) return top2;
		const issMs = typeof doc.issuedAt === 'string' ? Date.parse(doc.issuedAt) : Number.NaN;
		if (Number.isNaN(issMs) || issMs > nowMs + RECEIPT_SKEW_MS || expMs - issMs > RECEIPT_MAX_TTL_MS + RECEIPT_SKEW_MS) return top2;
		const homeDir = pinnedClaudeHome();
		const keyBuf = readRedRunKey(realRoot, root, cwd, homeDir);
		if (!keyBuf) return top2;
		if (isRailKilledFor(realRoot, root, commonDir, keyBuf, homeDir)) return top2;
		const body = { ...doc };
		delete body.hmac;
		const expected = crypto.createHmac('sha256', keyBuf).update(canonJson(body), 'utf8').digest();
		const got = Buffer.from(doc.hmac, 'hex');
		if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return top2;
		if (typeof doc.worktreeSlot !== 'string' || doc.worktreeSlot !== worktreeSlotOf(realRoot)) return top2;
		const headRes = git(realRoot, '--no-replace-objects', 'rev-parse', '--verify', '--quiet', 'HEAD');
		const treeRes = git(realRoot, '--no-replace-objects', 'rev-parse', '--verify', '--quiet', 'HEAD^{tree}');
		if (headRes.status !== 0 || treeRes.status !== 0) return top2;
		const headSha = headRes.stdout.trim();
		const treeSha = treeRes.stdout.trim();
		if (doc.headSha !== headSha || doc.treeSha !== treeSha) return top2;
		if (typeof doc.baseRef !== 'string' || !/^[A-Za-z0-9._/@^~+-]{1,160}$/.test(doc.baseRef)) return top2;
		const baseRes = git(realRoot, '--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${doc.baseRef}^{commit}`);
		if (baseRes.status !== 0) return top2;
		const baseSha = baseRes.stdout.trim();
		if (!/^[0-9a-f]{40}$/i.test(baseSha) || baseSha === headSha) return top2;
		const diffRes = spawnSync('git', ['-C', realRoot, '-c', 'core.fsmonitor=false', '--no-replace-objects', 'diff', '--binary', '--no-color', '--no-ext-diff', `${baseSha}...${headSha}`], {
			encoding: 'utf8',
			timeout: 5000,
			maxBuffer: 32 * 1024 * 1024,
			shell: false,
			windowsHide: true,
			cwd: path.dirname(process.execPath),
		});
		if (diffRes.status !== 0) return top2;
		const expectedPatchSha = crypto.createHash('sha256').update(diffRes.stdout || '', 'utf8').digest('hex');
		if (typeof doc.patchSha !== 'string' || doc.patchSha.toLowerCase() !== expectedPatchSha) return top2;
		if (!Array.isArray(doc.top2) || doc.top2.length > MAX_FIX_FILES) return top2;
		for (const f of doc.top2) {
			if (typeof f === 'string' && f && /^[\x20-\x7e]+$/.test(f) && !f.includes('\\') && !f.includes('..') && !path.isAbsolute(f)) {
				top2.add(posix(f).replace(/^\.\//, ''));
			}
		}
	} catch { /* fail closed: empty set */ }
	return top2;
}

function nextFolder(here, words) {
	if (/^popd$/i.test(words[0])) return null;
	let k = 1;
	while (k < words.length) {
		if (/^(-L|-P|\/d)$/i.test(words[k])) { k++; continue; }
		if (/^-(Path|LiteralPath)$/i.test(words[k])) { k++; break; }
		if (words[k] === '--') { k++; break; }
		break;
	}
	const target = words[k];
	if (!target || target === '-' || /[$`~*?[\]]/.test(target)) return null;
	if (here === null && !path.isAbsolute(target)) return null;
	return path.resolve(here || '/', target);
}

// A quiet reading is reused for 5 s: parallel agents each paid a full guard run per test call, and a PreToolUse hook has
// only a few seconds to answer. Only a quiet result is kept, so a busy machine is always measured fresh.
const LOAD_CACHE_FILE = 'kit-load-cache.json';
const LOAD_CACHE_TTL_MS = 5000;
const LOAD_CACHE_MAX_BYTES = 512;
const LOAD_SAMPLE_MS = '250';

function loadCachePath(root) {
	const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
	return common.status === 0 && common.stdout.trim() ? path.join(common.stdout.trim(), LOAD_CACHE_FILE) : null;
}

// True only for a small ASCII stamp, on a plain file (never a link, folder or pipe), that is neither stale nor from the future.
function loadCacheFresh(file) {
	try {
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile() || st.size > LOAD_CACHE_MAX_BYTES) return false;
		const text = fs.readFileSync(file, 'latin1');
		if (text.length > LOAD_CACHE_MAX_BYTES || !/^[\x00-\x7f]*$/.test(text)) return false;
		const doc = JSON.parse(text);
		const ts = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc.ts : null;
		if (typeof ts !== 'number' || !Number.isFinite(ts)) return false;
		const age = Date.now() - ts;
		return age >= 0 && age <= LOAD_CACHE_TTL_MS;
	} catch {
		return false;
	}
}

// Writes the stamp to a temp name and renames it over the cache, so a link at the cache name is replaced, never written
// through, and a reader never sees half a file. A cache that cannot be written only costs the next call a fresh sample.
function writeLoadCache(file) {
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile())) return;
		fs.writeFileSync(tmp, JSON.stringify({ ts: Date.now() }), { flag: 'wx' });
		fs.renameSync(tmp, file);
	} catch {
		try { fs.rmSync(tmp, { force: true }); } catch { /* nothing more to do */ }
	}
}

function checkMachineLoad(root) {
	if (process.env.CI || process.env.KIT_LOAD_GUARD_OFF === '1') return null;
	const candidates = [path.join(root, '.claude', 'load-guard.cjs'), path.join(root, 'project', '.claude', 'load-guard.cjs')];
	const guardFile = candidates.find((p) => fs.existsSync(p));
	if (!guardFile) return null;
	// An owner limit (any LOAD_GUARD_* variable) must be read fresh, so it skips the cache both ways.
	const cacheOk = !Object.keys(process.env).some((k) => k.startsWith('LOAD_GUARD_'));
	const cacheFile = cacheOk ? loadCachePath(root) : null;
	if (cacheFile && loadCacheFresh(cacheFile)) return null;
	const res = spawnSync(process.execPath, [guardFile, '--sample-ms', LOAD_SAMPLE_MS], {
		cwd: path.dirname(process.execPath),
		shell: false,
		windowsHide: true,
		encoding: 'utf8',
		timeout: 15000,
	});
	if (!res.error && res.status === 0) {
		if (cacheFile) writeLoadCache(cacheFile);
		return null;
	}
	const msg = String(res.stderr || res.stdout || (res.error && res.error.message) || 'the machine is busy').trim();
	return {
		kitWhat: `a local test run while the machine is busy (${msg})`,
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			permissionDecision: 'deny',
			permissionDecisionReason: `Held: ${msg}`,
		},
	};
}

function denyScope(what, changed) {
	const mine = changed ? [...changed].sort().filter((f) => TEST_FILE.test(f)).slice(0, MAX_FIX_FILES + 1) : [];
	const hint = mine.length ? ` Run only the tests you changed (${mine.join(', ')}); CI runs the rest after you push` : ' CI runs the suite after you push';
	return {
		kitWhat: `a local test run past the changed tests: ${what}.${hint}`,
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			permissionDecision: 'deny',
			permissionDecisionReason: `Owner's yes needed: a local test run past the changed tests (${what}).${hint}.`,
		},
	};
}

function stripPsBackticks(text) {
	let out = '';
	let q = null;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (q === "'") { if (ch === "'") q = null; out += ch; continue; }
		if (q === '"' && ch === '\\' && i + 1 < text.length) { out += ch + text[++i]; continue; }
		if (ch === '`') {
			if (text[i + 1] === '\r' && text[i + 2] === '\n') { i += 2; continue; }
			if (text[i + 1] === '\n') { i++; continue; }
			if (i + 1 < text.length) {
				const nx = text[++i];
				out += (nx === '"' || nx === "'" || nx === ';') ? `\\${nx}` : nx;
			}
			continue;
		}
		if (q === '"') { if (ch === '"') q = null; out += ch; continue; }
		if (ch === '"' || ch === "'") { q = ch; out += ch; continue; }
		out += ch;
	}
	return out;
}
function stripQuotesAndComments(text) {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "'") { const j = text.indexOf("'", i + 1); out += "''"; if (j < 0) break; i = j; continue; }
		if (ch === '"') {
			let j = i + 1;
			for (; j < text.length && text[j] !== '"'; j++) { if ((text[j] === '\\' || text[j] === '`') && j + 1 < text.length) j++; }
			out += '""';
			if (j >= text.length) break;
			i = j;
			continue;
		}
		if (ch === '<' && text[i + 1] === '#') { const j = text.indexOf('#>', i + 2); if (j < 0) break; i = j + 1; out += ' '; continue; }
		if (ch === '#' && (i === 0 || /[\s;{}|&(]/.test(text[i - 1]))) { const j = text.indexOf('\n', i); if (j < 0) break; i = j - 1; continue; }
		out += ch;
	}
	return out;
}
function check(input) {
	if (process.env.CI) return null;
	const command = input && input.tool_input && input.tool_input.command;
	if (typeof command !== 'string') return null;
	const cwd = String(input.cwd || process.cwd());
	const runs = [];
	const scan = (src) => {
	let here = cwd;
	const dirStack = [];
	const vars = new Map();
	vars.tainted = new Set();
	vars.psOnly = new Set();
	vars.bashTainted = new Set();
	vars.bashWritten = new Set();
	vars.opaqueWrite = false;
	const srcBare = stripQuotesAndComments(src);
	const psForeachAdjacent = (name) => new RegExp(/(?:^|[\n;{}|&(])[ \t]*(?::[A-Za-z_]\w*[ \t]+)?foreach[ \t]*\([ \t]*\$/.source + name + /[ \t]+in(?![\w-])/.source, 'i').test(srcBare);
	const setVar = (name, op, rawVal, isPs = false) => {
		if (!isPs) { vars.bashWritten.add(name); vars.psOnly.delete(name); }
		if (isPs && vars.bashTainted.has(name)) {
			vars.tainted.add(name);
			vars.delete(name);
			vars.psOnly.delete(name);
			return;
		}
		let val = String(rawVal || '');
		const refs = extractVarNames(val);
		const taintedRefs = refs.filter((n) => vars.tainted.has(n));
		if (taintedRefs.length) {
			vars.tainted.add(name);
			vars.delete(name);
			if (isPs && !vars.bashWritten.has(name) && !vars.opaqueWrite && taintedRefs.every((n) => vars.psOnly.has(n))) vars.psOnly.add(name);
			else { vars.psOnly.delete(name); if (!isPs) vars.bashTainted.add(name); }
			return;
		}
		if (refs.length) {
			val = val.replace(/\$\{([A-Za-z_]\w*)(?::[-=][^}]*)?\}|\$(?:env:)?([A-Za-z_]\w*)/gi, (m, b, s) => {
				const refName = b || s;
				return vars.has(refName) ? vars.get(refName) : m;
			});
		}
		if (op === '+=') {
			if (vars.tainted.has(name)) {
				if (!isPs) { vars.psOnly.delete(name); vars.bashTainted.add(name); }
				vars.delete(name);
				return;
			}
			vars.set(name, (vars.get(name) || '') + val);
		} else {
			vars.tainted.delete(name);
			vars.psOnly.delete(name);
			vars.set(name, val);
		}
	};
	const psRhs = (tokens) => (
		tokens.length >= 3 && tokens.length % 2 === 1 && tokens.every((t, idx) => idx % 2 === 0 || t === '+')
			? tokens.filter((_, idx) => idx % 2 === 0).join('')
			: tokens.join(' ')
	);
	const cmdList = commands(src);
	for (let idx = 0; idx < cmdList.length; idx++) {
		const words = cmdList[idx];
		{
			// Record every Bash write site (prefix/plain NAME=, read, mapfile, readarray, declare family, export, printf -v, for, select, getopts)
			// so no name a Bash write touched can later be marked PowerShell-only; source/. of a file may write any name.
			let a = 0;
			while (a < words.length && /^[A-Za-z_]\w*\+?=/.test(words[a])) { const n = /^[A-Za-z_]\w*/.exec(words[a])[0]; vars.bashWritten.add(n); vars.psOnly.delete(n); a++; }
			const cw = String(words[a] || '').toLowerCase();
			if (/^(read|mapfile|readarray|declare|local|typeset|readonly|export|printf|for|select|getopts)$/.test(cw)) {
				if (cw === 'mapfile' || cw === 'readarray') { vars.bashWritten.add('MAPFILE'); vars.psOnly.delete('MAPFILE'); }
				for (let k = a + 1; k < words.length; k++) {
					const t = words[k];
					if (/^(?:\d*(?:<<<|<<-?|<>|>>|>\||<&|>&|<|>)|&>>?)$/.test(t)) { k++; continue; }
					if (/^(?:\d*[<>]|&>)/.test(t)) continue;
					const m = /^-v([A-Za-z_]\w*)/.exec(t) || /^([A-Za-z_]\w*)(?:\[[^\]]*\])?(?:\+?=[\s\S]*)?$/.exec(t);
					if (m) { vars.bashWritten.add(m[1]); vars.psOnly.delete(m[1]); }
				}
			}
			if ((cw === 'source' || cw === '.') && words.length > a + 1) vars.opaqueWrite = true;
		}
		if (words.length === 1 && words[0] === '(') { dirStack.push(here); continue; }
		if (words.length === 1 && words[0] === ')') { if (dirStack.length) here = dirStack.pop(); continue; }
		if (/^(cd|pushd|popd|Set-Location|sl)$/i.test(words[0])) {
			here = nextFolder(here, words);
			continue;
		}
		if (words.every((w) => /^[A-Za-z_]\w*\+?=/.test(w))) {
			for (const w of words) {
				const m = /^([A-Za-z_]\w*)(\+?=)([\s\S]*)$/.exec(w);
				if (m) setVar(m[1], m[2], m[3]);
			}
			continue;
		}
		if (/^\$(?:env:)?[A-Za-z_]\w*$/i.test(words[0]) && (words[1] === '=' || words[1] === '+=')) {
			const name = words[0].replace(/^\$(?:env:)?/i, '');
			setVar(name, words[1], psRhs(words.slice(2)), true);
			continue;
		}
		const psGlue = /^\$(?:env:)?([A-Za-z_]\w*)(\+?=)([\s\S]*)$/i.exec(words[0]);
		if (psGlue) {
			const rest = psGlue[3] ? [psGlue[3], ...words.slice(1)] : words.slice(1);
			setVar(psGlue[1], psGlue[2], psRhs(rest), true);
			continue;
		}
		if (/^export$/i.test(words[0]) && words.length > 1) {
			for (const w of words.slice(1)) {
				if (w.startsWith('-')) continue;
				const m = /^([A-Za-z_]\w*)(\+?=)([\s\S]*)$/.exec(w);
				if (m) setVar(m[1], m[2], m[3]);
			}
			continue;
		}
		if (/^(declare|local|typeset|readonly)$/i.test(words[0])) {
			let isNameref = false;
			for (const w of words.slice(1)) {
				if (/^[-+][A-Za-z]+$/.test(w)) {
					if (w.includes('n')) isNameref = true;
					continue;
				}
				const m = /^([A-Za-z_]\w*)(\+?=)([\s\S]*)$/.exec(w);
				if (m) {
					if (isNameref) { vars.tainted.add(m[1]); vars.bashTainted.add(m[1]); vars.psOnly.delete(m[1]); vars.delete(m[1]); }
					else setVar(m[1], m[2], m[3]);
				} else if (/^[A-Za-z_]\w*$/.test(w) && (isNameref || words[0].toLowerCase() === 'local')) {
					vars.tainted.add(w);
					vars.bashTainted.add(w);
					vars.psOnly.delete(w);
					vars.delete(w);
				}
			}
			continue;
		}
		if (/^for$/i.test(words[0]) && /^[A-Za-z_]\w*$/.test(words[1] || '')) {
			vars.delete(words[1]);
			vars.tainted.add(words[1]);
			vars.bashTainted.add(words[1]);
			vars.psOnly.delete(words[1]);
			continue;
		}
		// PS foreach header: 'foreach' must be the LAST word of the command two back, '(' alone between, the raw text
		// (quotes and comments blanked) must hold 'foreach (' adjacent with no separator, and no earlier Bash write.
		const prevCmd = idx >= 2 ? cmdList[idx - 2] : null;
		const isPsForeachHdr = Boolean(prevCmd) && prevCmd.length > 0 && /^foreach$/i.test(prevCmd[prevCmd.length - 1]) && cmdList[idx - 1].length === 1 && cmdList[idx - 1][0] === '(';
		if (/^\$[A-Za-z_]\w*$/.test(words[0]) && /^in$/i.test(words[1] || '')) {
			const name = words[0].slice(1);
			vars.delete(name);
			vars.tainted.add(name);
			if (isPsForeachHdr && psForeachAdjacent(name) && !vars.bashTainted.has(name) && !vars.bashWritten.has(name) && !vars.opaqueWrite) vars.psOnly.add(name);
			else vars.psOnly.delete(name);
			continue;
		}
		// Skip leading KEY=VAL prefixes before checking printf -v or read.
		let cmdAt = 0;
		while (cmdAt < words.length && /^[A-Za-z_]\w*\+?=/.test(words[cmdAt])) cmdAt++;
		const cmdWord = words[cmdAt] || '';
		if (/^printf$/i.test(cmdWord)) {
			for (let k = cmdAt + 1; k < words.length; k++) {
				if (words[k] === '-v' && words[k + 1]) {
					const vn = words[k + 1].replace(/\[.*$/, '');
					if (/^[A-Za-z_]\w*$/.test(vn)) { vars.delete(vn); vars.tainted.add(vn); vars.bashTainted.add(vn); vars.psOnly.delete(vn); }
					break;
				}
				const vm = /^-v([A-Za-z_]\w*)(?:\[|$)/.exec(words[k]);
				if (vm) { vars.delete(vm[1]); vars.tainted.add(vm[1]); vars.bashTainted.add(vm[1]); vars.psOnly.delete(vm[1]); break; }
			}
			continue;
		}
		if (/^read$/i.test(cmdWord)) {
			for (let k = cmdAt + 1; k < words.length; k++) {
				const w = words[k];
				if (/^(?:\d*[<>]+|&>>?)/.test(w)) break;
				if (/^-[dinNptu]$/.test(w)) { k++; continue; }
				if (w.startsWith('-')) continue;
				const vn = w.replace(/\[.*$/, '');
				if (/^[A-Za-z_]\w*$/.test(vn)) { vars.delete(vn); vars.tainted.add(vn); vars.bashTainted.add(vn); vars.psOnly.delete(vn); }
			}
			continue;
		}
		// A cmd set assigns the text after its first "=" (set /p and set /a are no assignment of a test run).
		if (/^set$/i.test(words[0])) {
			const rest = words.slice(1);
			if (rest.length && /^\/[pa]$/i.test(rest[0])) rest.shift();
			const joined = rest.join(' ');
			const eq = joined.indexOf('=');
			if (eq > 0) setVar(joined.slice(0, eq).trim().replace(/^"/, ''), '=', joined.slice(eq + 1).replace(/"$/, ''));
			continue;
		}
		const nextIsParen = idx + 1 < cmdList.length && cmdList[idx + 1].length === 1 && cmdList[idx + 1][0] === '(';
		let nx = idx + 1;
		while (nx < cmdList.length && cmdList[nx].length === 1 && cmdList[nx][0] === ')') nx++;
		const memberAfterParen = nx > idx + 1 && nx < cmdList.length && /^[.[]/.test(String(cmdList[nx][0] || ''));
		const r = testRun(words, vars, { nextIsParen, memberAfterParen });
		if (r) runs.push({ ...r, from: here });
	}
	};
	try {
		scan(command);
		if (command.includes('`')) {
			const unescaped = stripPsBackticks(command);
			if (unescaped !== command) scan(unescaped);
		}
		if (!runs.length) return null;

		let top = git(cwd, 'rev-parse', '--show-toplevel');
		if (top.status !== 0) {
			const probes = [];
			for (const r of runs) {
				if (r.from) probes.push(r.from);
				for (const f of r.files) {
					if (!r.from) continue;
					const plainF = f.startsWith('dir:') ? f.slice(4) : f;
					const abs = path.resolve(r.from, plainF);
					probes.push(abs, path.dirname(abs));
					if (fs.existsSync(abs)) {
						try {
							if (fs.statSync(abs).isFile()) for (const imp of fileImports(abs)) probes.push(imp, path.dirname(imp));
						} catch { /* ignore */ }
					}
				}
			}
			for (const p of probes) {
				if (!p || !fs.existsSync(p)) continue;
				let d = p;
				try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch { continue; }
				const res = git(d, 'rev-parse', '--show-toplevel');
				if (res.status === 0) { top = res; break; }
			}
		}
		if (top.status !== 0) return null;
		const root = top.stdout.trim();
		const realRoot = safeReal(root) || path.resolve(root);
		const sym = git(realRoot, 'symbolic-ref', '-q', '--short', 'HEAD');
		const rootBranch = sym.status === 0 ? sym.stdout.trim() : null;
		let repoInodes = null;
		const getRepoInodes = () => {
			if (repoInodes) return repoInodes;
			repoInodes = new Set();
			const ls = git(realRoot, 'ls-files', '--cached', '--others', '--exclude-standard');
			if (ls.status !== 0) return repoInodes;
			for (const relPath of ls.stdout.split('\n').map((x) => x.trim()).filter(Boolean)) {
				try {
					const sb = fs.statSync(path.join(realRoot, relPath), { bigint: true });
					if (sb.isFile()) repoInodes.add(`${sb.dev}:${sb.ino}`);
				} catch { /* missing */ }
			}
			return repoInodes;
		};
		const tagCache = new Map();
		const getTagRoot = (dir) => {
			const key = normCase(dir);
			if (!tagCache.has(key)) tagCache.set(key, tagRootOf(dir, realRoot, rootBranch));
			return tagCache.get(key);
		};
		let changedLoaded = false;
		let changed = null;
		const getChanged = () => {
			if (!changedLoaded) {
				changed = changeSet(realRoot, rootBranch);
				changedLoaded = true;
			}
			return changed;
		};

		const rel = (fromDir, f) => {
			const abs = path.resolve(fromDir, f);
			const resolved = safeReal(abs);
			return posix(path.relative(realRoot, resolved || abs));
		};
		const reaches = (f) => {
			let text = '';
			try { text = fs.readFileSync(path.join(realRoot, f), 'utf8'); } catch { return []; }
			const out = [];
			for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
				const t = posix(path.relative(realRoot, path.resolve(path.dirname(path.join(realRoot, f)), m[1])));
				if (TEST_FILE.test(t) && /\.(test|spec)\./.test(t)) out.push(t);
			}
			return out;
		};

		const totalRepoFiles = new Set();
		let enforcedRuns = 0;
		for (const r of runs) {
			if (r.never) return denyScope(r.what, changed);
			if (r.from === null) return denyScope(`${r.what} in an unresolved folder`, changed);
			const realFrom = safeReal(r.from);
			if (!realFrom) return denyScope(`${r.what} in a missing folder`, changed);
			if (r.unitLockScript && isTrustedUnitLock(r.unitLockScript, r.from)) continue;
			enforcedRuns++;

			// K264: a verify run in a clone detached on a release tag needs no yes when every target stays inside the clone.
			const tagRoot = getTagRoot(realFrom);
			if (tagRoot) {
				if (r.files.length === 0) {
					if ((normCase(tagRoot) === normCase(realRoot) || !overlaps(tagRoot, realRoot)) && !hasNestedGit(tagRoot, tagRoot)) continue;
					return denyScope(`${r.what} with a nested repo or outside the release-tag clone`, null);
				}
				const plainTag = r.files.map((f) => (f.startsWith('dir:') ? f.slice(4) : f));
				const allInTag = plainTag.every((f) => !/[*?[\]]/.test(f) && treeInsideTag(safeReal(path.resolve(realFrom, f)), tagRoot, realRoot));
				if (allInTag) continue;
				return denyScope(`${r.what} reaches outside the release-tag clone or into a nested repo`, null);
			}

			// K414: an outside scratch folder passes only when its folder and every target resolve strictly outside the repo.
			if (!overlaps(realFrom, realRoot)) {
				if (!r.files.length) return denyScope(`${r.what} with no test file runs the whole suite`, getChanged());
				const plainOut = r.files.map((f) => (f.startsWith('dir:') ? f.slice(4) : f));
				const allOutside = plainOut.every((f) => !/[*?[\]]/.test(f) && treeOutsideRepo(safeReal(path.resolve(realFrom, f)), realRoot, getRepoInodes));
				if (allOutside) continue;
				return denyScope(`${r.what} reaches into the repo or an unresolved path`, getChanged());
			}

			const fix = getChanged();
			if (!fix) continue;
			const gate = loadGateState(realRoot, root, rootBranch, cwd);
			const recoveryTop2 = r.namedOne ? loadRecoveryTop2(realRoot, root, cwd) : new Set();
			const allowedFile = (f) => fix.has(f) || gate.unitFiles.has(f) || gate.receiptFiles.has(f) || recoveryTop2.has(f);
			const countsToCap = (f) => !gate.unitFiles.has(f) && !gate.receiptFiles.has(f);

			let what = null;
			if (!r.files.length) {
				what = `${r.what} with no test file runs the whole suite`;
			} else if (r.files.some((f) => /[*?[\]]/.test(f))) {
				const globs = r.files.filter((f) => /[*?[\]]/.test(f));
				what = `${r.what} uses a wildcard (${globs.slice(0, 3).join(', ')}) instead of naming the changed test files`;
			} else {
				const isDir = (f) => { try { return fs.statSync(path.resolve(realFrom, f)).isDirectory(); } catch { return false; } };
				const plain = r.files.map((f) => (f.startsWith('dir:') ? f.slice(4) : f));

				// Named test(s) via --test-name-pattern: 1 real repo test file always allowed (CI repro),
				// or up to MAX_FIX_FILES (Top-2) when every named suite is authorized by a live HMAC-verified kit-recovery-receipt.json (#169).
				const allPlainFiles = r.files.every((f, idx) => !f.startsWith('dir:') && !isDir(plain[idx]));
				if (r.namedOne && allPlainFiles && r.files.length >= 1 && r.files.length <= MAX_FIX_FILES) {
					const resolvedRels = [];
					let allInside = true;
					for (const p of plain) {
						const realTarget = safeReal(path.resolve(realFrom, p));
						if (!realTarget || !isInsideOrEqual(realTarget, realRoot)) { allInside = false; break; }
						resolvedRels.push(posix(path.relative(realRoot, realTarget)));
					}
					const multiAuthorized = resolvedRels.length === 1 || (recoveryTop2.size > 0 && resolvedRels.every((f) => recoveryTop2.has(f)));
					if (allInside && multiAuthorized) {
						const extras = resolvedRels.flatMap(reaches);
						if (extras.every(allowedFile)) {
							for (const f of [...resolvedRels, ...extras]) if (countsToCap(f)) totalRepoFiles.add(f);
							if (totalRepoFiles.size > MAX_FIX_FILES) {
								what = `${r.what} runs ${totalRepoFiles.size} test files (at most ${MAX_FIX_FILES} per fix)`;
							}
							if (!what) continue;
						}
					}
				}

				if (!what) {
					const dirFiles = [];
					const folderOut = (f) => {
						const at = rel(realFrom, f);
						if (/^\.\.(\/|$)/.test(at) || path.isAbsolute(at)) return [`${posix(path.resolve(r.from, f)).replace(/\/$/, '')}/ (outside the repo)`];
						const ls = git(realRoot, 'ls-files', '--cached', '--others', '--exclude-standard', '--', at || '.');
						if (ls.status !== 0) throw new Error('git ls-files failed');
						const tests = ls.stdout.split('\n').map((x) => x.trim()).filter((x) => x && FOLDER_TEST.test(x));
						dirFiles.push(...tests);
						const unchanged = tests.filter((x) => !allowedFile(x));
						return tests.length ? unchanged : [`${rel(realFrom, f)}/`];
					};
					const named = plain.filter((f) => !isDir(f)).map((f) => rel(realFrom, f));
					const all = [...named, ...named.flatMap(reaches)];
					const out = [...all.filter((f) => !allowedFile(f)), ...plain.filter(isDir).flatMap(folderOut)];
					if (out.length) {
						what = gate.lockError
							? `${r.what} (${gate.lockError}; reaches ${out.slice(0, 3).join(', ')})`
							: `${r.what} reaches ${out.slice(0, 3).join(', ')}, which this branch did not change`;
					} else {
						for (const f of [...all, ...dirFiles]) if (countsToCap(f)) totalRepoFiles.add(f);
						if (totalRepoFiles.size > MAX_FIX_FILES) {
							what = `${r.what} runs ${totalRepoFiles.size} test files (${[...totalRepoFiles].slice(0, 3).join(', ')}); at most ${MAX_FIX_FILES} test files of the current fix run locally`;
						}
					}
				}
			}
			if (what) return denyScope(what, fix);
		}

		if (!enforcedRuns) return null;
		return checkMachineLoad(realRoot);
	} catch (e) {
		logOpen(cwd, String(e && e.message).slice(0, 120));
		return null;
	}
}

module.exports = { check, commands, testRun, gitBashPath };
