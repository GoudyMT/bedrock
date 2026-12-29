// Vendor-neutral test environment sandbox (Intake #240 Option A / A-clean).
// Layer 1 (sandboxEnv): redirects OS home/config/temp and provider override env vars inside a real sandbox root.
// Layer 2 (assertTestWriteSafe): 100% vendor-neutral test-mode write guard blocking any real-home escape.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

export function isInside(parentDir, childPath) {
	if (typeof parentDir !== 'string' || typeof childPath !== 'string') return false;
	if (parentDir.trim() === '' || childPath.trim() === '') return false;
	if (parentDir.includes('\0') || childPath.includes('\0')) return false;
	const normParent = stripWinExtendedDrive(parentDir);
	const normChild = stripWinExtendedDrive(childPath);
	if (/^(?:\\\\|\/\/)/.test(normParent) || /^(?:\\\\|\/\/)/.test(normChild)) return false;
	const p = foldCase(resolveCanonical(normParent));
	const c = foldCase(resolveCanonical(normChild));
	const rel = path.relative(p, c);
	return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export function sandboxEnv(sandboxRoot, baseEnv = process.env, opts = {}) {
	if (typeof sandboxRoot !== 'string' || sandboxRoot.trim() === '') {
		throw new Error('sandboxEnv: sandboxRoot must be a non-empty path');
	}
	const checkedRoot = stripWinExtendedDrive(sandboxRoot);
	if (checkedRoot.includes('\0') || /^(?:\\\\|\/\/)/.test(checkedRoot)) {
		throw new Error('sandboxEnv: invalid sandboxRoot path');
	}
	fs.mkdirSync(checkedRoot, { recursive: true });
	const realRoot = resolveCanonical(checkedRoot);
	const effectiveSandboxRoot = opts.sandboxRoot ? resolveCanonical(opts.sandboxRoot) : realRoot;
	const tmpDir = opts.tmpDir ? path.resolve(opts.tmpDir) : path.join(realRoot, 'tmp');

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
		tmp: tmpDir,
		claude: path.join(realRoot, 'claude'),
		gemini: path.join(realRoot, 'gemini'),
		codex: path.join(realRoot, 'codex'),
		grok: path.join(realRoot, 'grok'),
	};
	for (const d of Object.values(dirs)) {
		fs.mkdirSync(d, { recursive: true });
	}
	const gitconfig = path.join(dirs.home, '.gitconfig');
	if (!fs.existsSync(gitconfig)) {
		fs.writeFileSync(gitconfig, '[user]\n\tname = Kit Test\n\temail = kit-test@example.invalid\n[commit]\n\tgpgsign = false\n', 'utf8');
	}

	const overrides = {
		HOME: dirs.home,
		USERPROFILE: dirs.home,
		APPDATA: dirs.appdata,
		LOCALAPPDATA: dirs.localappdata,
		XDG_CONFIG_HOME: dirs.xdg,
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
	const overrideUpper = new Set(Object.keys(overrides).map((k) => k.toUpperCase()));
	const out = {};
	for (const [k, v] of Object.entries(baseEnv || {})) {
		if (overrideUpper.has(k.toUpperCase())) continue;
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

export function assertTestWriteSafe(targetPath, opts = {}) {
	const env = opts.env || process.env;
	const testMode = readEnvValue(env, 'KIT_TEST_MODE');
	const nodeTestCtx = readEnvValue(env, 'NODE_TEST_CONTEXT');
	const sandboxRootEnv = readEnvValue(env, 'KIT_TEST_SANDBOX_ROOT');
	const testActive = testMode === '1' || Boolean(nodeTestCtx) || Boolean(sandboxRootEnv);
	if (!testActive) return { checked: false, allowed: true, reason: 'not-test-mode' };

	const resolvedTarget = resolveCanonical(targetPath);
	const rawRealHome = opts.realHome !== undefined ? opts.realHome : os.userInfo().homedir;
	const realHome = resolveCanonical(rawRealHome);

	if (sandboxRootEnv) {
		const allowed = [sandboxRootEnv, ...(opts.allowedRoots || [])];
		const inSandbox = allowed.some((root) => isInside(root, resolvedTarget));
		if (!inSandbox) {
			if (isInside(realHome, resolvedTarget)) {
				throw new Error(`Held: test-mode write blocked to real user home (outside KIT_TEST_SANDBOX_ROOT): ${resolvedTarget}`);
			}
			throw new Error(`Held: test-mode write escaped KIT_TEST_SANDBOX_ROOT: ${resolvedTarget}`);
		}
		return { checked: true, allowed: true };
	}

	if (isInside(realHome, resolvedTarget)) {
		const tmpRoot = opts.tmpRoot !== undefined ? opts.tmpRoot : os.tmpdir();
		const safeTmp = Boolean(tmpRoot) && !isInside(tmpRoot, realHome) && isInside(tmpRoot, resolvedTarget);
		if (!safeTmp) {
			throw new Error(`Held: test-mode write blocked to real user home: ${resolvedTarget}`);
		}
	}
	return { checked: true, allowed: true };
}
