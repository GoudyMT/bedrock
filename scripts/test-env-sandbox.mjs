// Vendor-neutral test environment sandbox (Intake #240 Option A / A-clean).
// Layer 1 (sandboxEnv): redirects OS home/config/temp and provider override env vars inside a real sandbox root.
// Layer 2 (assertTestWriteSafe): 100% vendor-neutral test-mode write guard blocking any real-home escape.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const INITIAL_HOMEDIR = (() => {
	try { return os.homedir(); } catch { return ''; }
})();

function defaultRealHome() {
	try {
		const h = os.userInfo().homedir;
		if (h) return h;
	} catch { /* container without passwd entry */ }
	return INITIAL_HOMEDIR;
}

export const SANDBOX_ENV_KEYS = Object.freeze([
	'HOME',
	'USERPROFILE',
	'APPDATA',
	'LOCALAPPDATA',
	'XDG_CONFIG_HOME',
	'TEMP',
	'TMP',
	'TMPDIR',
	'CLAUDE_HOME',
	'KIT_CLAUDE_HOME',
	'CLAUDE_CONFIG_DIR',
	'GEMINI_HOME',
	'CODEX_HOME',
	'GROK_HOME',
]);

function foldCase(p) {
	return process.platform === 'win32' ? p.toLowerCase() : p;
}

function stripWinExtendedDrive(p) {
	if (process.platform === 'win32' && /^\\\\\?\\[A-Za-z]:[\\/]/.test(p)) {
		return p.slice(4);
	}
	return p;
}

function resolveCanonical(targetPath) {
	if (typeof targetPath !== 'string' || targetPath.trim() === '') {
		throw new Error('Held: test-mode write blocked: empty path');
	}
	if (targetPath.includes('\0')) {
		throw new Error('Held: test-mode write blocked: NUL byte in path');
	}
	const normalized = stripWinExtendedDrive(targetPath);
	if (/^(?:\\\\|\/\/)/.test(normalized)) {
		throw new Error('Held: test-mode write blocked: UNC path not permitted');
	}
	const abs = path.resolve(normalized);
	const tail = [];
	let cur = abs;
	for (;;) {
		try {
			const realCur = stripWinExtendedDrive(fs.realpathSync.native(cur));
			return tail.length ? path.join(realCur, ...tail.reverse()) : realCur;
		} catch (e) {
			if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
				const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
				if (lst && lst.isSymbolicLink()) {
					throw new Error(`Held: test-mode write blocked: dangling symlink or junction in path: ${cur}`);
				}
				const parent = path.dirname(cur);
				if (parent === cur) return abs;
				tail.push(path.basename(cur));
				cur = parent;
				continue;
			}
			throw e;
		}
	}
}

function isInsideCanonical(realParent, realChild) {
	const p = foldCase(realParent);
	const c = foldCase(realChild);
	const rel = path.relative(p, c);
	return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export function isInside(parentDir, childPath) {
	if (typeof parentDir !== 'string' || typeof childPath !== 'string') return false;
	if (parentDir.trim() === '' || childPath.trim() === '') return false;
	if (parentDir.includes('\0') || childPath.includes('\0')) return false;
	const normParent = stripWinExtendedDrive(parentDir);
	const normChild = stripWinExtendedDrive(childPath);
	if (/^(?:\\\\|\/\/)/.test(normParent) || /^(?:\\\\|\/\/)/.test(normChild)) return false;
	return isInsideCanonical(resolveCanonical(normParent), resolveCanonical(normChild));
}

function assertNoSymlinkFrom(anchorDir, targetDir, mustExist = false) {
	if (!isInside(anchorDir, targetDir)) {
		throw new Error(`Held: sandboxEnv refused path outside sandbox root: ${targetDir}`);
	}
	const realAnchor = resolveCanonical(anchorDir);
	const absTarget = path.resolve(stripWinExtendedDrive(targetDir));
	const foldedRel = path.relative(foldCase(realAnchor), foldCase(absTarget));
	if (foldedRel === '..' || foldedRel.startsWith('..' + path.sep) || path.isAbsolute(foldedRel)) {
		throw new Error(`Held: sandboxEnv refused path escaping sandbox root: ${targetDir}`);
	}
	const rel = path.relative(realAnchor, absTarget);
	const segs = foldedRel ? rel.split(path.sep).filter((s) => s && s !== '.') : [];
	let cur = realAnchor;
	for (const seg of segs) {
		cur = path.join(cur, seg);
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (!st) {
			if (mustExist) throw new Error(`Held: sandboxEnv missing expected sandbox dir: ${cur}`);
			break;
		}
		if (st.isSymbolicLink()) {
			throw new Error(`Held: sandboxEnv refused symlink or junction in sandbox path: ${cur}`);
		}
		if (!st.isDirectory()) {
			throw new Error(`Held: sandboxEnv expected directory in sandbox path: ${cur}`);
		}
	}
}

export function sandboxEnv(sandboxRoot, baseEnv = process.env, opts = {}) {
	if (typeof sandboxRoot !== 'string' || sandboxRoot.trim() === '') {
		throw new Error('sandboxEnv: sandboxRoot must be a non-empty path');
	}
	const checkedRoot = stripWinExtendedDrive(sandboxRoot);
	if (checkedRoot.includes('\0') || /^(?:\\\\|\/\/)/.test(checkedRoot)) {
		throw new Error('sandboxEnv: invalid sandboxRoot path');
	}
	const realHome = resolveCanonical(opts.realHome !== undefined ? opts.realHome : defaultRealHome());
	const candidateRoot = resolveCanonical(checkedRoot);
	const candidateEffective = opts.sandboxRoot ? resolveCanonical(opts.sandboxRoot) : candidateRoot;
	if (isInside(candidateEffective, realHome) || isInside(candidateRoot, realHome)) {
		throw new Error('Held: sandboxEnv refused sandboxRoot containing real user home');
	}

	fs.mkdirSync(checkedRoot, { recursive: true });
	const realRoot = resolveCanonical(checkedRoot);
	const effectiveSandboxRoot = opts.sandboxRoot ? resolveCanonical(opts.sandboxRoot) : realRoot;
	let tmpDir;
	if (opts.tmpDir) {
		const rawAnchor = path.resolve(stripWinExtendedDrive(opts.sandboxRoot || sandboxRoot));
		const rawTmp = path.resolve(stripWinExtendedDrive(opts.tmpDir));
		const relFromRaw = path.relative(foldCase(rawAnchor), foldCase(rawTmp));
		if (relFromRaw === '') {
			tmpDir = effectiveSandboxRoot;
		} else if (!relFromRaw.startsWith('..' + path.sep) && relFromRaw !== '..' && !path.isAbsolute(relFromRaw)) {
			tmpDir = path.join(effectiveSandboxRoot, path.relative(rawAnchor, rawTmp));
		} else {
			tmpDir = resolveCanonical(opts.tmpDir);
		}
	} else {
		tmpDir = path.join(realRoot, 'tmp');
	}

	if (isInside(effectiveSandboxRoot, realHome) || isInside(realRoot, realHome)) {
		throw new Error('Held: sandboxEnv refused sandboxRoot containing real user home');
	}
	if (!isInside(effectiveSandboxRoot, realRoot)) {
		throw new Error('sandboxEnv: sandboxRoot must sit inside opts.sandboxRoot');
	}
	if (!isInside(effectiveSandboxRoot, tmpDir)) {
		throw new Error('sandboxEnv: tmpDir must sit inside KIT_TEST_SANDBOX_ROOT');
	}

	const dirs = {
		home: path.join(realRoot, 'home'),
		appdata: path.join(realRoot, 'appdata', 'roaming'),
		localappdata: path.join(realRoot, 'appdata', 'local'),
		xdg: path.join(realRoot, 'xdg'),
		xdgData: path.join(realRoot, 'xdg', 'data'),
		xdgCache: path.join(realRoot, 'xdg', 'cache'),
		xdgState: path.join(realRoot, 'xdg', 'state'),
		tmp: tmpDir,
		claude: path.join(realRoot, 'claude'),
		gemini: path.join(realRoot, 'gemini'),
		codex: path.join(realRoot, 'codex'),
		grok: path.join(realRoot, 'grok'),
	};
	for (const [key, d] of Object.entries(dirs)) {
		const anchor = key === 'tmp' && opts.tmpDir ? effectiveSandboxRoot : realRoot;
		assertNoSymlinkFrom(anchor, d, false);
		fs.mkdirSync(d, { recursive: true });
		assertNoSymlinkFrom(anchor, d, true);
	}
	const gitconfig = path.join(dirs.home, '.gitconfig');
	const gitconfigSt = fs.lstatSync(gitconfig, { throwIfNoEntry: false });
	if (gitconfigSt && (gitconfigSt.isSymbolicLink() || !gitconfigSt.isFile() || gitconfigSt.nlink > 1)) {
		throw new Error(`Held: sandboxEnv refused unsafe .gitconfig in sandbox: ${gitconfig}`);
	}
	const gitconfigBody = '[user]\n\tname = Kit Test\n\temail = kit-test@example.invalid\n[core]\n\tlongpaths = true\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n';
	try {
		fs.writeFileSync(gitconfig, gitconfigBody, { encoding: 'utf8', flag: 'wx' });
	} catch (e) {
		if (e && e.code === 'EEXIST') {
			const existing = fs.lstatSync(gitconfig, { throwIfNoEntry: false });
			if (!existing || existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1) {
				throw new Error(`Held: sandboxEnv refused unsafe existing .gitconfig in sandbox: ${gitconfig}`);
			}
		} else {
			throw e;
		}
	}

	const overrides = {
		HOME: dirs.home,
		USERPROFILE: dirs.home,
		APPDATA: dirs.appdata,
		LOCALAPPDATA: dirs.localappdata,
		XDG_CONFIG_HOME: dirs.xdg,
		XDG_DATA_HOME: dirs.xdgData,
		XDG_CACHE_HOME: dirs.xdgCache,
		XDG_STATE_HOME: dirs.xdgState,
		GIT_CONFIG_GLOBAL: gitconfig,
		TEMP: dirs.tmp,
		TMP: dirs.tmp,
		TMPDIR: dirs.tmp,
		CLAUDE_HOME: dirs.claude,
		KIT_CLAUDE_HOME: dirs.claude,
		CLAUDE_CONFIG_DIR: dirs.claude,
		GEMINI_HOME: dirs.gemini,
		CODEX_HOME: dirs.codex,
		GROK_HOME: dirs.grok,
		KIT_TEST_MODE: '1',
		KIT_TEST_SANDBOX_ROOT: effectiveSandboxRoot,
	};
	if (process.platform === 'win32' && /^[A-Za-z]:/.test(dirs.home)) {
		overrides.HOMEDRIVE = dirs.home.slice(0, 2);
		overrides.HOMEPATH = dirs.home.slice(2);
	}
	const stripUpper = new Set(['NPM_CONFIG_CACHE', 'NPM_CONFIG_USERCONFIG']);
	const overrideUpper = new Set(Object.keys(overrides).map((k) => k.toUpperCase()));
	const out = {};
	for (const [k, v] of Object.entries(baseEnv || {})) {
		const upper = k.toUpperCase();
		if (overrideUpper.has(upper) || stripUpper.has(upper)) continue;
		out[k] = v;
	}
	return Object.assign(out, overrides);
}

function readEnvValue(env, key) {
	if (Object.prototype.hasOwnProperty.call(env, key)) return env[key];
	if (process.platform === 'win32') {
		const upper = key.toUpperCase();
		for (const [k, v] of Object.entries(env)) {
			if (k.toUpperCase() === upper) return v;
		}
	}
	return undefined;
}

export function isSandboxEnvActive(env = process.env, opts = {}) {
	if (!env || typeof env !== 'object') return false;
	if (readEnvValue(env, 'KIT_TEST_MODE') !== '1') return false;
	const root = readEnvValue(env, 'KIT_TEST_SANDBOX_ROOT');
	if (typeof root !== 'string' || root.trim() === '') return false;
	try {
		const realRoot = resolveCanonical(root);
		const realHome = resolveCanonical(opts.realHome !== undefined ? opts.realHome : defaultRealHome());
		if (isInsideCanonical(realRoot, realHome)) return false;
		const checked = new Set([root, realRoot]);
		for (const key of SANDBOX_ENV_KEYS) {
			const val = readEnvValue(env, key);
			if (typeof val !== 'string' || val.trim() === '') return false;
			if (checked.has(val)) continue;
			if (!isInsideCanonical(realRoot, resolveCanonical(val))) return false;
			checked.add(val);
		}
		return true;
	} catch {
		return false;
	}
}

export function assertTestWriteSafe(targetPath, opts = {}) {
	const env = opts.env || process.env;
	const testMode = readEnvValue(env, 'KIT_TEST_MODE');
	const nodeTestCtx = readEnvValue(env, 'NODE_TEST_CONTEXT');
	const sandboxRootEnv = readEnvValue(env, 'KIT_TEST_SANDBOX_ROOT');
	const testActive = testMode === '1' || Boolean(nodeTestCtx) || Boolean(sandboxRootEnv);
	if (!testActive) return { checked: false, allowed: true, reason: 'not-test-mode' };

	const resolvedTarget = resolveCanonical(targetPath);
	const rawRealHome = opts.realHome !== undefined ? opts.realHome : defaultRealHome();
	const realHome = resolveCanonical(rawRealHome);

	if (sandboxRootEnv) {
		const allowed = [sandboxRootEnv, ...(opts.allowedRoots || [])];
		let inSandbox = false;
		for (const root of allowed) {
			const realAllowed = resolveCanonical(root);
			if (isInsideCanonical(realAllowed, realHome)) {
				throw new Error('Held: test-mode write blocked: sandbox root cannot contain real user home');
			}
			if (!inSandbox && isInsideCanonical(realAllowed, resolvedTarget)) inSandbox = true;
		}
		if (!inSandbox) {
			if (isInsideCanonical(realHome, resolvedTarget)) {
				throw new Error(`Held: test-mode write blocked to real user home (outside KIT_TEST_SANDBOX_ROOT): ${resolvedTarget}`);
			}
			throw new Error(`Held: test-mode write escaped KIT_TEST_SANDBOX_ROOT: ${resolvedTarget}`);
		}
		return { checked: true, allowed: true };
	}

	if (isInsideCanonical(realHome, resolvedTarget)) {
		const platform = opts.platform || process.platform;
		const tmpRoot = opts.tmpRoot !== undefined
			? opts.tmpRoot
			: (platform === 'win32' ? path.join(realHome, 'AppData', 'Local', 'Temp') : null);
		const safeTmp = Boolean(tmpRoot) && !isInside(tmpRoot, realHome) && isInside(tmpRoot, resolvedTarget);
		if (!safeTmp) {
			throw new Error(`Held: test-mode write blocked to real user home: ${resolvedTarget}`);
		}
	}
	return { checked: true, allowed: true };
}
