// Shared path, symlink, and mirror-resolution helpers for kit skills (user/skills and project/.agents/skills).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const toPosix = (p) => p.split(path.sep).join('/');
export const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);

// Whether any existing part of a path is a link or a junction, as the plugin's launcher reads it before it writes an
// attestation. A part that cannot be read counts as one.
export function hasLink(p) {
	let cur = path.resolve(p);
	for (;;) {
		try {
			// macOS keeps /var, /tmp and /etc as the system's own links into /private.
			if (fs.lstatSync(cur).isSymbolicLink() && !(process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(cur))) return true;
		} catch (e) {
			if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return true;
		}
		const up = path.dirname(cur);
		if (up === cur) return false;
		cur = up;
	}
}

export const realOf = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

export function gitRootOf(startDir) {
	let cur = realOf(startDir);
	for (;;) {
		try { if (fs.existsSync(path.join(cur, '.git'))) return cur; } catch { /* keep walking */ }
		const up = path.dirname(cur);
		if (up === cur) return null;
		cur = up;
	}
}

export function insideDir(child, parent) {
	if (!child || !parent) return false;
	const c = fold(path.resolve(child));
	const p = fold(path.resolve(parent));
	const sep = p.endsWith(path.sep) ? p : p + path.sep;
	return c === p || c.startsWith(sep);
}

const MIRROR_SKILL_RE = /^(.*)\/(\.agents|\.codex|\.claude)\/skills\//i;
const AGENTS_DIR_RE = /(?:^|\/)\.(?:agents|codex)(?:\/|$)/i;
export const USER_CLAUDE_REAL = realOf(path.join(os.homedir(), '.claude'));

export function detectMirror(selfPath) {
	for (const p of [selfPath, realOf(selfPath)]) {
		const m = MIRROR_SKILL_RE.exec(toPosix(p));
		if (!m) continue;
		const parent = m[1] || '/';
		if (m[2].toLowerCase() === '.claude') {
			const dotClaude = path.join(parent, m[2]);
			if (!fs.existsSync(path.join(parent, '.git')) || fold(realOf(dotClaude)) === fold(USER_CLAUDE_REAL)) continue;
		}
		return { mirror: true, repoRoot: gitRootOf(parent) || realOf(parent) };
	}
	return { mirror: false, repoRoot: null };
}

export function kitRootFor(selfPath, mirrorInfo) {
	if (!mirrorInfo || !mirrorInfo.mirror) return path.resolve(path.dirname(selfPath), '..', '..');
	const rawHome = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
	if (AGENTS_DIR_RE.test(toPosix(rawHome))) throw new Error('K539: refusing kit home inside .agents');
	if (hasLink(rawHome)) throw new Error('K539: invalid or linked kit home');
	let stHome, realHome;
	try { stHome = fs.lstatSync(rawHome); realHome = fs.realpathSync.native(rawHome); } catch { throw new Error(`K539: installed kit home missing at ${rawHome}`); }
	if (stHome.isSymbolicLink() || !stHome.isDirectory() || AGENTS_DIR_RE.test(toPosix(realHome))) throw new Error('K539: invalid or linked kit home');
	if (insideDir(realHome, mirrorInfo.repoRoot) || insideDir(realHome, gitRootOf(process.cwd()))) throw new Error('K539: refusing kit home inside repository');
	for (const [name, fn] of [['kit-install.json', 'isFile'], ['kit-tools', 'isDirectory'], ['kit-hooks', 'isDirectory']]) {
		let st;
		try { st = fs.lstatSync(path.join(realHome, name)); } catch { throw new Error(`K539: missing ${name} in ${realHome}`); }
		if (st.isSymbolicLink() || !st[fn]()) throw new Error(`K539: invalid or linked ${name} in ${realHome}`);
	}
	let installMeta;
	try { installMeta = JSON.parse(fs.readFileSync(path.join(realHome, 'kit-install.json'), 'utf8')); } catch { throw new Error(`K539: invalid kit-install.json in ${realHome}`); }
	if (!installMeta || typeof installMeta !== 'object' || Array.isArray(installMeta) || typeof installMeta.version !== 'string' || !installMeta.version.trim()) {
		throw new Error(`K539: invalid kit-install.json in ${realHome}`);
	}
	return realHome;
}

export function kitPathFor(kitRoot, isMirror, ...parts) {
	const target = path.resolve(kitRoot, ...parts);
	if (!isMirror) return target;
	const base = fold(kitRoot.endsWith(path.sep) ? kitRoot : kitRoot + path.sep);
	if (!fold(target).startsWith(base)) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
	const relParts = path.relative(kitRoot, target).split(path.sep).filter(Boolean);
	let cur = kitRoot;
	for (let i = 0; i < relParts.length - 1; i++) {
		cur = path.join(cur, relParts[i]);
		let stSeg;
		try { stSeg = fs.lstatSync(cur); } catch { throw new Error(`K539: missing helper ${parts.join('/')}`); }
		if (stSeg.isSymbolicLink() || !stSeg.isDirectory()) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
	}
	let st, realTarget;
	try { st = fs.lstatSync(target); realTarget = fs.realpathSync.native(target); } catch { throw new Error(`K539: missing helper ${parts.join('/')}`); }
	if (st.isSymbolicLink() || !st.isFile() || fold(realTarget) !== fold(target) || !fold(realTarget).startsWith(base) || AGENTS_DIR_RE.test(toPosix(realTarget))) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
	return realTarget;
}
