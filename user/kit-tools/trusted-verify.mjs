// The installed kit's trusted verify script, found one way for every caller (approve.mjs and its twin, plan-check.mjs).
// SPOF-04 (NG #115): a reviewed branch never decides its own gate, so the script comes only from the Claude folder's
// install record, with the SHA-256 the record holds. Node built-ins only, so it imports nothing a branch could replace.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const SHA64 = /^[0-9a-f]{64}$/;
const AGENTS_DIR_RE = /(?:^|\/)\.(?:agents|codex)(?:\/|$)/i;
const toPosix = (p) => p.split(path.sep).join('/');
const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
const realOf = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const fullSha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function insideDir(child, parent) {
	if (!child || !parent) return false;
	const c = fold(path.resolve(child));
	const p = fold(path.resolve(parent));
	const sep = p.endsWith(path.sep) ? p : p + path.sep;
	return c === p || c.startsWith(sep);
}

/**
 * The Claude folder a plain (non-mirror) caller reads: CLAUDE_CONFIG_DIR, else ~/.claude.
 *
 * Returns:
 *     the folder path
 */
export const defaultClaudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

/**
 * The parsed kit-install.json in a Claude folder; {} when it is missing or not JSON.
 *
 * Args:
 *     home: the Claude folder
 *
 * Returns:
 *     the record object
 */
export const installRecord = (home) => { try { return JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')) || {}; } catch { return {}; } };

/**
 * Whether an install record names a verify script at all (bundled or in the kit folder). An install with none has
 * nothing to run, so a caller treats it as a no-op before it looks at the home, links or the repo.
 *
 * Args:
 *     record: the parsed install record
 *
 * Returns:
 *     true when the record names a bundled or a kit-folder verify script
 */
export function hasVerifyRecord(record) {
	if (!record || typeof record !== 'object') return false;
	const bundle = Boolean(record.files && typeof record.files === 'object' && record.files['kit-tools/verify.mjs']);
	const script = Boolean(record.kitScripts && record.kitScripts['scripts/verify.mjs']);
	return bundle || script;
}

// SPOF-04 (NG #115): the runtime bundle's verify.mjs, <home>/kit-tools/verify.mjs, when the install record hashes it under
// files["kit-tools/verify.mjs"] and every kit-tools/runtime/* entry on disk still has its recorded hash. A moved or edited
// kit folder then never decides a sweep. A changed copy, a link (including home), a copy under .agents or .codex, or a
// Claude folder inside the reviewed repo is none.
export function bundledVerify(record, home, repoRoot) {
	try {
		const files = record.files && typeof record.files === 'object' ? record.files : null;
		if (!files) return null;
		const resolvedHome = path.resolve(home);
		const homeSt = fs.lstatSync(resolvedHome);
		if (homeSt.isSymbolicLink() || !homeSt.isDirectory()) return null;
		const runtimeKeys = Object.keys(files).filter((k) => k.startsWith('kit-tools/runtime/'));
		const must = ['kit-tools/verify.mjs', ...runtimeKeys];
		const repo = repoRoot ? realOf(repoRoot) : null;
		if (repo && insideDir(realOf(resolvedHome), repo)) return null;
		let verifyReal = null;
		for (const key of must) {
			const want = files[key];
			if (!SHA64.test(String(want))) return null;
			const parts = key.split('/');
			if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
			let cur = resolvedHome;
			for (let i = 0; i < parts.length - 1; i++) {
				cur = path.join(cur, parts[i]);
				const dSt = fs.lstatSync(cur);
				if (dSt.isSymbolicLink() || !dSt.isDirectory()) return null;
			}
			const file = path.join(cur, parts[parts.length - 1]);
			const st = fs.lstatSync(file);
			if (st.isSymbolicLink() || !st.isFile()) return null;
			const real = fs.realpathSync.native(file);
			if (AGENTS_DIR_RE.test(toPosix(file)) || AGENTS_DIR_RE.test(toPosix(real))) return null;
			if (repo && insideDir(real, repo)) return null;
			if (fullSha256(fs.readFileSync(real)) !== want) return null;
			if (key === 'kit-tools/verify.mjs') verifyReal = real;
		}
		return verifyReal;
	} catch {
		return null;
	}
}

/**
 * The installed kit's verify script. First the hashed runtime bundle copy, <home>/kit-tools/verify.mjs (SPOF-04); else
 * <kitRoot>/scripts/verify.mjs as the install record in the Claude folder names it, with the SHA-256 the record holds. A file
 * the reviewed repo chooses is never one: not under .agents or .codex, not inside the repo (unless the record names that repo
 * as the kit), and not from a record kept inside the repo.
 *
 * Args:
 *     repoRoot: the checkout under review
 *     home: the Claude folder holding kit-install.json
 *
 * Returns:
 *     the script's real path, or null
 */
export function resolveTrustedVerify({ repoRoot, home = defaultClaudeHome() } = {}) {
	const bundled = bundledVerify(installRecord(home), home, repoRoot);
	if (bundled) return bundled;
	try {
		const record = installRecord(home);
		const want = record.kitScripts && record.kitScripts['scripts/verify.mjs'];
		if (typeof record.kitRoot !== 'string' || !path.isAbsolute(record.kitRoot) || !SHA64.test(String(want))) return null;
		const file = path.join(path.resolve(record.kitRoot), 'scripts', 'verify.mjs');
		if (fs.lstatSync(path.dirname(file)).isSymbolicLink() || !fs.lstatSync(file).isFile()) return null;
		const real = fs.realpathSync.native(file);
		if (AGENTS_DIR_RE.test(toPosix(file)) || AGENTS_DIR_RE.test(toPosix(real))) return null;
		if (repoRoot) {
			const repo = realOf(repoRoot);
			if (insideDir(realOf(home), repo)) return null;
			if (insideDir(real, repo) && fold(realOf(record.kitRoot)) !== fold(repo)) return null;
		}
		return fullSha256(fs.readFileSync(real)) === want ? real : null;
	} catch {
		return null;
	}
}
