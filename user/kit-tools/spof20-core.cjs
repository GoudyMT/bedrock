#!/usr/bin/env node
// SPOF-20 (v2.1.0): one reading of url.insteadOf (both pre-push hooks), one canonical repo URL (the outward guard) and
// one browser lookup (visuals.mjs). CommonJS, node built-ins only, so a hook and a guard can require it, and it starts no
// program: the hook hands git's own answer in on stdin.
//
// Usage: node spof20-core.cjs --check-push <remote name> <push url> <git common dir>   (stdin: see readHookConfig)
//        node spof20-core.cjs --reset-latch <git common dir>                          (the owner, at a terminal)
// Exit: 0 pass, 1 refused, 2 the rollback latch cannot be trusted.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const LATCH = 'spof20-instead-of-visuals-rollback.json';
const SESSION_KEYS = ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID'];
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
// Any of these says a tool or a CI run holds the shell: the latch is the owner's to lift.
// #214 U7: this list is the core floor. user/kit-tools/agent-markers.json (toolMarkers + sessionMarkers + ciMarkers) can only
// add to it. A registry that is a link, not a plain file, unreadable or not valid fails closed (agentEnv throws and the
// latch stays); an absent one (a lone copy of this file) leaves the floor.
const AGENT_ENV_FLOOR = [...SESSION_KEYS, 'CLAUDECODE', 'AI_AGENT', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'GEMINI_CLI', 'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD'];
const MARKERS_FILE = 'agent-markers.json';
const MARKERS_MAX_BYTES = 4096;
const MARKER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MARKER_CLASSES = ['toolMarkers', 'sessionMarkers', 'ciMarkers'];

function markerFileFault(file, why) {
	return new Error(`${MARKERS_FILE} cannot be trusted (${why}): ${file}`);
}

// The file beside this one first; the source repo's copy only when this file sits in the kit source repo itself, so an
// installed copy never reads outside its own folder.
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
			throw markerFileFault(file, `stat ${e && e.code}`);
		}
		if (st.isSymbolicLink() || !st.isFile()) throw markerFileFault(file, 'not a plain file');
		if (st.size > MARKERS_MAX_BYTES) throw markerFileFault(file, 'too large');
		let parsed;
		let fd = null;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw markerFileFault(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw markerFileFault(file, 'not an object');
		for (const k of MARKER_CLASSES) {
			const list = parsed[k];
			if (!Array.isArray(list) || list.length > 64 || !list.every((n) => typeof n === 'string' && MARKER_NAME.test(n))) {
				throw markerFileFault(file, `bad ${k}`);
			}
		}
		return parsed;
	}
	return null;
}

// The floor plus whatever the registry adds. Throws when the registry cannot be trusted.
function agentEnv() {
	const reg = loadAgentMarkers();
	if (!reg) return AGENT_ENV_FLOOR;
	return [...new Set([...AGENT_ENV_FLOOR, ...reg.toolMarkers, ...reg.sessionMarkers, ...reg.ciMarkers])];
}
const OVERRIDES = ['VISUALS_BROWSER', 'KIT_BROWSER_BIN', 'CHROME_PATH'];
const BROWSERS = ['chrome', 'msedge', 'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable', 'chrome-headless-shell', 'google chrome', 'microsoft edge'];
// What a distribution's own browser link resolves to.
const WRAPPERS = ['chromium-browser.sh', 'chromium.wrapper.sh'];
const FQDN = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]{0,61}[A-Za-z0-9]$/;
const SEGMENT = /^(?!\.{1,2}$)(?!-)[A-Za-z0-9_.-]+$/;
// The only three spellings of a repo: https (443), ssh (22, user git or none) and scp with user git.
const FORMS = [
	/^https:\/\/([^/@:[\]]+)(?::443)?\/(.+)$/,
	/^ssh:\/\/(?:git@)?([^/@:[\]]+)(?::22)?\/(.+)$/,
	/^git@([^/@:[\]]+):(.+)$/,
];

/**
 * Read a URL as one of the canonical spellings of a repo.
 *
 * Args:
 *     url: the URL text
 *
 * Returns:
 *     { host, path } with the host in lower case and the path's case kept, or null
 */
function parseCanonicalGitUrl(url) {
	if (typeof url !== 'string' || url.startsWith('-') || /[^\x21-\x7e]|[?#\\%]|::/.test(url)) return null;
	const m = FORMS.map((form) => form.exec(url)).find(Boolean);
	if (!m || !FQDN.test(m[1])) return null;
	const parts = m[2].split('/');
	if (parts.length !== 2) return null;
	parts[1] = parts[1].replace(/\.git$/, '');
	if (!parts.every((p) => SEGMENT.test(p))) return null;
	return { host: m[1].toLowerCase(), path: parts.join('/') };
}

/** True when both URLs are canonical and name one host and one exact path. */
function sameCanonicalRepo(a, b) {
	const x = parseCanonicalGitUrl(a);
	const y = parseCanonicalGitUrl(b);
	return Boolean(x && y && x.host === y.host && x.path === y.path);
}

/** The rows of NUL-split `git config -z` output; a key with no value line has value undefined. */
function records(text) {
	return String(text || '').split('\0').filter(Boolean).map((row) => {
		const n = row.indexOf('\n');
		return n < 0 ? { key: row, value: undefined } : { key: row.slice(0, n), value: row.slice(n + 1) };
	});
}

// An empty prefix, or none, matches every URL.
const insteadOfRows = (configZ) => records(configZ).flatMap(({ key, value }) => {
	const m = /^url\.([\s\S]*)\.(push)?insteadof$/i.exec(key);
	return m ? [{ base: m[1], prefix: value || '', pushOnly: Boolean(m[2]) }] : [];
});

/**
 * Apply url.insteadOf (or url.pushInsteadOf when mode is 'push') to a URL as git does, refusing ambiguous or chained rules.
 *
 * Args:
 *     url: the URL as it was given
 *     configZ: `git config -z --get-regexp` output holding the url.*.(push)?insteadof rows
 *     opts: { mode: 'fetch' | 'push' } (default 'fetch', matching git ls-remote and explicit pushurl)
 *
 * Returns:
 *     { ok, url, matched, reason }: ok false for an empty prefix, a tie between bases or a second hop
 */
function resolveInsteadOf(url, configZ, { mode = 'fetch' } = {}) {
	const allRows = insteadOfRows(configZ);
	const refuse = (reason, matched) => ({ ok: false, url, matched, reason });
	if (allRows.some((r) => r.prefix === '')) return refuse('an empty url.insteadOf value matches every URL', true);
	const fetchRows = allRows.filter((r) => !r.pushOnly);
	const pushRows = allRows.filter((r) => r.pushOnly);
	const runPool = (pool) => {
		const hits = pool.filter((r) => url.startsWith(r.prefix));
		if (!hits.length) return { ok: true, url, matched: false };
		const length = Math.max(...hits.map((r) => r.prefix.length));
		const best = hits.filter((r) => r.prefix.length === length);
		if (new Set(best.map((r) => r.base)).size > 1) return refuse('two url.insteadOf bases claim one prefix', true);
		const next = best[0].base + url.slice(length);
		if (pool.some((r) => next.startsWith(r.prefix))) return refuse('url.insteadOf settings chain into a second rewrite', true);
		return { ok: true, url: next, matched: true };
	};
	if (mode === 'push') {
		const pushed = runPool(pushRows);
		if (!pushed.ok || pushed.matched) return pushed;
	}
	return runPool(fetchRows);
}

/**
 * Whether anything swaps what carries a URL: a command, a proxy, a variant, a protocol or a TLS override.
 *
 * Args:
 *     env: the environment git runs in
 *     config: NUL-split git config rows for the transport keys
 *
 * Returns:
 *     true when an override is set
 */
function hasTransportHijack({ env = process.env, config = '' } = {}) {
	if (Object.keys(env || {}).some((k) => /^GIT_SSH/i.test(k) && env[k])) return true;
	if (env && env.GIT_PROXY_COMMAND) return true;
	// Git reads this one by its presence, empty or not.
	if (env.GIT_SSL_NO_VERIFY !== undefined) return true;
	return records(config).some(({ key, value }) => {
		const k = key.toLowerCase();
		const v = (value === undefined ? 'true' : value).trim().toLowerCase();
		if (k === 'core.sshcommand' || k === 'core.gitproxy' || k === 'ssh.variant') return v !== '';
		if (/^protocol\.(.*\.)?allow$/.test(k)) return v === 'always';
		if (/^http\.(.*\.)?sslverify$/.test(k)) return ['false', 'no', 'off', '0', ''].includes(v);
		if (/^http\.(.*\.)?(proxy|extraheader)$/.test(k)) return v !== '';
		return false;
	});
}

// What goes into a message: no credential and no control character.
const shown = (url) => String(url).replace(/\/\/[^/@]*@/, '//***@').replace(/[^\x20-\x7e]/g, '?');

/**
 * Judge the url.insteadOf rewrites between a remote's own URL and what the hook's ls-remote would ask.
 *
 * Args:
 *     remoteName: the hook's $1 (a remote's name, or the URL as typed)
 *     pushUrl: the hook's $2
 *     rawRemoteUrl: the remote's configured URLs before any rewrite, one a line; empty for a push to a typed URL
 *     hasPushUrl: true when rawRemoteUrl holds the remote's pushurl rows
 *     fetchUrl: the remote's url rows, one a line; a pushurl not among them is judged as a rewrite
 *     configZ: the url.*.insteadof rows
 *     env: the environment git runs in
 *     config: the transport rows
 *
 * Returns:
 *     { ok } or { ok: false, reason }
 */
function checkPushInsteadOf({ remoteName, pushUrl, rawRemoteUrl, hasPushUrl = false, fetchUrl = '', configZ, env = process.env, config = '' } = {}) {
	let declared = String(rawRemoteUrl || '').split('\n').filter(Boolean);
	// A push to a typed URL: git hands the typed one as $1 and the rewritten one as $2.
	if (!declared.length && remoteName && remoteName !== pushUrl) declared = [remoteName];
	let rewritten = false;
	// R8-F5: a pushurl that is not the fetch url moves the push as a rewrite does, so it is judged as one: the same canonical
	// repo, and (below) a clean transport. fetchUrl is the remote's url rows, one a line.
	const fetched = String(fetchUrl || '').split('\n').filter(Boolean);
	if (hasPushUrl && fetched.length) {
		for (const to of declared) {
			if (fetched.includes(to)) continue;
			if (!fetched.every((from) => sameCanonicalRepo(from, to))) return { ok: false, reason: `the push url ${shown(to)} is not the same repository as the fetch url ${shown(fetched[0])}` };
			rewritten = true;
		}
	}
	const checkOne = (from, mode) => {
		const to = resolveInsteadOf(from, configZ, { mode });
		if (!to.ok) return { ok: false, reason: to.reason };
		if (!to.matched) return { ok: true };
		if (!sameCanonicalRepo(from, to.url)) return { ok: false, reason: `a url.insteadOf setting rewrites ${shown(from)} to ${shown(to.url)}, which is not the same repository` };
		rewritten = true;
		return { ok: true };
	};
	// Declared URLs: git prefers pushInsteadOf over insteadOf unless an explicit pushurl is set.
	for (const from of declared) {
		if (!hasPushUrl) {
			const p = checkOne(from, 'push');
			if (!p.ok) return p;
		}
		const f = checkOne(from, 'fetch');
		if (!f.ok) return f;
	}
	// Hook $2: what ls-remote would make of $2 (fetch mode, since git ignores pushInsteadOf on ls-remote).
	if (pushUrl) {
		const ls = checkOne(String(pushUrl), 'fetch');
		if (!ls.ok) return ls;
	}
	if (rewritten && hasTransportHijack({ env, config })) {
		return { ok: false, reason: 'a url.insteadOf rewrite runs with a transport override set (an ssh or proxy command, a protocol, proxy, header or TLS setting)' };
	}
	return { ok: true };
}

// A share is refused by its spelling, before anything is asked of it.
const absolute = (p) => !/^[\\/]{2}/.test(p) && (process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/'));
const realOf = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
const inside = (file, root) => {
	const rel = path.relative(fold(root), fold(file));
	return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};
const programName = (p) => {
	const name = path.basename(p).toLowerCase();
	return process.platform === 'win32' ? name.replace(/\.exe$/, '') : name;
};

/** The path to start for one candidate, or null: an allowed browser, a regular program, outside the repo. */
function usable(candidate, roots) {
	if (typeof candidate !== 'string' || !absolute(candidate) || !BROWSERS.includes(programName(candidate))) return null;
	if (process.platform === 'win32' && !/\.exe$/i.test(candidate)) return null;
	const real = realOf(candidate);
	if (!real || !absolute(real)) return null;
	const file = path.resolve(candidate);
	if (roots.some((root) => inside(file, root) || inside(real, root))) return null;
	// A snap's browser links to the snap program itself, which picks the browser by the name it was started by.
	const snap = process.platform === 'linux' && file.startsWith('/snap/bin/');
	if (!snap && !BROWSERS.includes(programName(real)) && !WRAPPERS.includes(programName(real))) return null;
	try {
		if (!fs.statSync(real).isFile()) return null;
		if (process.platform !== 'win32') fs.accessSync(real, fs.constants.X_OK);
	} catch { return null; }
	return snap ? file : real;
}

function systemBrowsers(env) {
	if (process.platform === 'win32') {
		const tops = [env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', env.ProgramFiles || 'C:/Program Files', env.LOCALAPPDATA].filter(Boolean);
		return ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].flatMap((rel) => tops.map((top) => path.join(top, rel)));
	}
	if (process.platform === 'darwin') {
		return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
			'/Applications/Chromium.app/Contents/MacOS/Chromium', '/opt/homebrew/bin/chromium', '/usr/local/bin/chromium'];
	}
	return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
		'/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'];
}

/**
 * Find the browser to start. An override that is set is the whole answer; then the system's own places, then PATH.
 *
 * Args:
 *     env: the environment (VISUALS_BROWSER, KIT_BROWSER_BIN, CHROME_PATH, PATH)
 *     repoRoot: nothing under this folder is started
 *     osPaths: the system places to try; the platform's list when left out
 *
 * Returns:
 *     the program's path, or null
 */
function findBrowser({ env = process.env, repoRoot = process.cwd(), osPaths } = {}) {
	const root = path.resolve(repoRoot);
	const roots = [root, realOf(root)].filter(Boolean);
	const key = OVERRIDES.find((k) => env[k]);
	if (key) return env[key] === 'none' ? null : usable(env[key], roots);
	for (const candidate of osPaths || systemBrowsers(env)) {
		const hit = usable(candidate, roots);
		if (hit) return hit;
	}
	for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
		if (!absolute(dir)) continue;
		const real = realOf(dir);
		if (!real || !absolute(real) || roots.some((r) => inside(dir, r) || inside(real, r))) continue;
		for (const name of BROWSERS) {
			const hit = usable(path.join(dir, process.platform === 'win32' ? `${name}.exe` : name), roots);
			if (hit) return hit;
		}
	}
	return null;
}

const badSession = (env) => {
	const ids = SESSION_KEYS.map((k) => env[k]).filter(Boolean);
	return ids.some((id) => !SESSION_ID.test(id)) || new Set(ids).size > 1;
};

/** Where the latch is and what stands there: a link or a wrong kind of thing is a fault, never followed. */
function latchPlace(commonDir) {
	if (!commonDir) return { unknown: true };
	const dir = path.resolve(String(commonDir));
	const file = path.join(dir, LATCH);
	const fault = (reason) => ({ fault: { exitCode: 2, hookFault: true, reason } });
	try {
		const top = fs.lstatSync(dir);
		if (top.isSymbolicLink() || !top.isDirectory()) return fault('the git folder is a link or no folder');
	} catch (e) { return e.code === 'ENOENT' ? { unknown: true } : fault(`the git folder cannot be read (${e.code})`); }
	try {
		return fs.lstatSync(file).isFile() ? { file, present: true } : fault(`${LATCH} is a link or no plain file`);
	} catch (e) { return e.code === 'ENOENT' ? { file, present: false } : fault(`${LATCH} cannot be read (${e.code})`); }
}

/**
 * Whether the old strict check is back. Any latch file says so, whatever it holds; only an absent one does not.
 *
 * Args:
 *     commonDir: the git common folder
 *     env: the environment, for the session ids
 *
 * Returns:
 *     { reverted, badSession, exitCode, hookFault, reason }
 */
function readRollbackLatch({ commonDir, env = process.env } = {}) {
	const at = latchPlace(commonDir);
	if (at.fault) return { reverted: true, ...at.fault };
	if (badSession(env)) return { reverted: true, badSession: true, reason: 'the session ids are malformed or conflict' };
	return { reverted: at.unknown || at.present };
}

/**
 * Put the old strict check back.
 *
 * Args:
 *     commonDir: the git common folder
 *     reason: why, written into the latch (tripping is the safe way, so no session is asked about)
 *
 * Returns:
 *     { ok, exitCode, hookFault, reason }
 */
function tripRollbackLatch({ commonDir, reason = '' } = {}) {
	const at = latchPlace(commonDir);
	if (at.fault) return { ok: false, ...at.fault };
	if (at.unknown) return { ok: false, reason: 'no git folder' };
	if (at.present) return { ok: true };
	const note = String(reason).replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
	try {
		fs.writeFileSync(at.file, JSON.stringify({ active: true, reason: note, at: new Date().toISOString() }) + '\n', { flag: 'wx' });
	} catch (e) {
		if (e.code !== 'EEXIST') return { ok: false, reason: `the latch could not be written (${e.code})` };
	}
	return { ok: true };
}

/**
 * Lift a tripped latch: the owner only, at a terminal, in a shell no tool or CI run holds.
 *
 * Args:
 *     commonDir: the git common folder
 *     env: the shell's environment
 *     isTTY: whether a person is at a terminal
 *
 * Returns:
 *     { ok, exitCode, hookFault, reason }
 */
function resetRollbackLatch({ commonDir, env = process.env, isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY) } = {}) {
	if (isTTY !== true) return { ok: false, reason: 'the latch is lifted at a terminal only' };
	let markers;
	try {
		markers = agentEnv();
	} catch (e) {
		return { ok: false, exitCode: 2, hookFault: true, reason: e.message };
	}
	const marker = markers.find((k) => env[k]);
	if (marker) return { ok: false, reason: `refused in an agent or CI shell (${marker} is set)` };
	const at = latchPlace(commonDir);
	if (at.fault) return { ok: false, ...at.fault };
	if (at.unknown) return { ok: false, reason: 'no git folder' };
	if (at.present) fs.unlinkSync(at.file);
	return { ok: true };
}

// stdin from the hook: `git config -z --show-scope --get-regexp` (scope NUL key newline value NUL), then one row the
// hook adds with git's exit status, so a git that could not answer is never read as "no settings".
function readHookConfig(text, remoteName) {
	const tokens = text.split('\0');
	const out = { status: null, configZ: '', config: '', urls: [], pushUrls: [] };
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		const [scope, row] = [tokens[i], tokens[i + 1]];
		const [{ key, value } = { key: '' }] = records(row);
		if (key === 'spof20.status') out.status = value;
		else if (/^url\.[\s\S]*\.(push)?insteadof$/i.test(key)) out.configZ += `${row}\0`;
		else if (key === `remote.${remoteName}.url`) { if (value) out.urls.push(value); }
		else if (key === `remote.${remoteName}.pushurl`) { if (value) out.pushUrls.push(value); }
		// The machine's own proxy stands; one set by the repo or the command line is an override.
		else if (!(/^http\.(.*\.)?proxy$/.test(key) && (scope === 'system' || scope === 'global'))) out.config += `${row}\0`;
	}
	return out;
}

function checkPushCli(remoteName, pushUrl, commonDir, env) {
	const stop = (code, message) => { console.error(`Push blocked: ${message}`); return code; };
	const out = ' Push to the remote\'s own URL with that setting out of the way.';
	const latch = readRollbackLatch({ commonDir, env });
	if (latch.hookFault) return stop(latch.exitCode, `the url.insteadOf rollback latch cannot be trusted: ${latch.reason}.`);
	if (latch.badSession) return stop(1, `the session ids (cid) are malformed or conflict (${SESSION_KEYS.join(', ')}), so the push is held.`);
	const read = readHookConfig(fs.readFileSync(0, 'utf8'), remoteName);
	if (read.status !== '0' && read.status !== '1') return stop(1, 'git config could not be read, so a url.insteadOf rewrite cannot be ruled out.');
	const raw = read.pushUrls.length ? read.pushUrls : read.urls;
	// R8-F5: a pushurl other than the url is a move of the push, as a rewrite is.
	const pushMoved = read.pushUrls.length > 0 && read.pushUrls.some((u) => !read.urls.includes(u));
	if (latch.reverted) {
		if (pushMoved) return stop(1, `remote.${shown(remoteName)}.pushurl sends the push somewhere other than its url (the SPOF-20 rollback latch is on).${out}`);
		// Rolled back: the strict check, refusing any insteadOf/pushInsteadOf rewrite of declared or push URLs.
		const declared = raw.length ? raw : (remoteName && remoteName !== pushUrl ? [remoteName] : []);
		const targets = [...declared, String(pushUrl || '')].filter(Boolean);
		const rows = insteadOfRows(read.configZ);
		if (!targets.some((u) => rows.some((r) => u.startsWith(r.prefix)))) return 0;
		return stop(1, `a url.insteadOf setting rewrites ${shown(pushUrl)}, so the hook cannot ask the real remote what it holds (the SPOF-20 rollback latch is on).${out}`);
	}
	const verdict = checkPushInsteadOf({ remoteName, pushUrl, rawRemoteUrl: raw.join('\n'), hasPushUrl: read.pushUrls.length > 0, fetchUrl: read.urls.join('\n'), configZ: read.configZ, env, config: read.config });
	return verdict.ok ? 0 : stop(1, `${verdict.reason}, so the hook cannot ask the real remote what it holds.${out}`);
}

function main(args) {
	const [mode, ...rest] = args;
	if (mode === '--check-push' && rest.length === 3) return checkPushCli(rest[0], rest[1], rest[2], process.env);
	if (mode === '--reset-latch' && rest.length === 1) {
		const done = resetRollbackLatch({ commonDir: rest[0] });
		console.log(done.ok ? 'spof20: the rollback latch is lifted' : `spof20: not lifted: ${done.reason}`);
		return done.ok ? 0 : done.exitCode || 1;
	}
	console.error('usage: node spof20-core.cjs --check-push <remote> <url> <git dir> | --reset-latch <git dir>');
	return 1;
}

module.exports = {
	parseCanonicalGitUrl, sameCanonicalRepo, resolveInsteadOf, hasTransportHijack, checkPushInsteadOf, findBrowser,
	readRollbackLatch, tripRollbackLatch, resetRollbackLatch,
};
if (require.main === module) process.exitCode = main(process.argv.slice(2));
