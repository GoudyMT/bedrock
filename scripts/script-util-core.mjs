// Shared utilities for scripts/*.mjs to avoid duplicate helper definitions across the scripts layer.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function ensurePlainShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = fs.lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}

export function semverAbove(a, b) {
	const [x, y] = [a, b].map((v) => String(v).split('.').map(Number));
	for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
	return false;
}

export function isLinkAt(p) {
	try {
		const st = fs.lstatSync(p);
		if (st.isSymbolicLink()) return true;
	} catch {
		return false;
	}
	try {
		fs.readlinkSync(p);
		return true;
	} catch {
		return false;
	}
}

export function gitCommonDir(cwd) {
	const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' });
	const out = (r.stdout || '').trim();
	return r.status === 0 && out ? path.resolve(cwd, out) : null;
}

export function isMainModule(metaUrl) {
	if (!process.argv[1]) return false;
	const self = fileURLToPath(metaUrl);
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(self);
	} catch {
		return path.resolve(process.argv[1]) === path.resolve(self);
	}
}
