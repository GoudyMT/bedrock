#!/usr/bin/env node
// The release-step check (K65, the owner's ask 2026-11-15). 1.34.0's tag shipped with no GitHub release notes until the
// owner asked: each step was a claim in a closeout, and nothing read the real state before the release was called done.
// This reads every fact, names every step that is missing at once, and exits 1 until all pass. The release-notes skill
// runs it after publishing, and the closeout before it calls a release done.
//
// Usage (from the project folder; the PR is the one whose merge is released):
//   node .claude/release-check.mjs <tag> --pr <n> [--repo <owner/name>] [--copy <release copy>] [--installed <project>]
//                                  [--result <RESULT.md>] [--plugin <plugin build>] [--workbench <dir>]
//   --workbench   the workbench repo, whose HEAD must hold results/<flatTag>-step6/RESULT.md (undotted) or
//                 results/<tag>-step6/RESULT.md (dotted) (K260); the kit repo needs it
//   --plugin      a plugin build (kit.mjs build plugin) whose kit-build.json must record the tag and its commit (K179)
//   --result      a verify's result file, whose "Re-run: <what>: recorded <n>, re-run <n>" line must match (J1)
//   --repo        the GitHub repo; by default the one the project's origin remote names
//   --copy        a release copy whose HEAD must be the tag's commit (the kit's own flow)
//   --installed   a project whose installed kit (.kit/kit-version.json) must be the tag's version; its state check is
//                 the one run (the kit folder has none of its own)
// Steps: the PR is merged; every push run of main's CI passed on the merge commit (or on a later push whose files are
// the tag's, K534); the tag holds the merge commit's
// files; the release notes are published and pass the release-notes audit (from 2.6.1 also: every v<ver> picture the tag
// holds is embedded, pinned to the tag's own commit); the state check passes; then --copy and
// --installed. Every fact comes from GitHub's API or a git read that runs no program (no fetch, no status): it writes
// nothing in the project. gh and git start from Node's own folder, so a gh.exe or git.exe planted in the project is
// not the one found first on Windows.
// What it cannot see: whether the notes say true things (rule:post-merge-check has the claim audit), whether the release
// copy has local changes (release-verify.mjs checks that when it moves the copy), and the user layer's install
// (release-verify.mjs runs install and status).
// Exit 0 every step done, 1 a step missing, 2 a usage error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { commonDirFs, isMain } from './cli.mjs';

const kitTemp = createRequire(import.meta.url)('./kit-temp.cjs');

const GREEN = ['success'];
// The kit's own repo, lower case: a slug is compared lower-cased, so a case change cannot step round the kit's rules.
// H2: the kit's own repo answers to either slug (the rename keeps both until the old one is retired); compared in lower case.
const KIT_REPOS = new Set(['goudymt/bedrock', 'goudymt/working-methodology']);
// H5: the release carries one brand; its title and the heading of its notes name the same one.
const BRANDS = ['Methodology Kit', 'Bedrock'];
const BESIDE = path.dirname(process.execPath);
// gh's replies can pass 1 MB (build 24's API reply is 1.08 MB): gh gets 64 MB, and a reply over that is ENOBUFS.
const GH_BUFFER = 64 * 1024 * 1024;
const run = (cmd, args, maxBuffer = 1024 * 1024) => spawnSync(cmd, args, { cwd: BESIDE, encoding: 'utf8', timeout: 60000, maxBuffer });
const json = (r) => { try { return r.status === 0 ? JSON.parse(r.stdout) : null; } catch { return null; } };
// One line of plain text for the output: no control character or line break of any kind.
const one = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
// A repo's own config must not run a program (core.fsmonitor, a protocol helper).
const git = (dir, ...a) => run('git', ['--no-optional-locks', '--no-replace-objects', '-C', dir, '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', ...a]);
// install fills this in, as for the other project scripts, so a caller cannot move the user layer with an env var.
const INSTALLED_HOME = "{{CLAUDE_HOME}}";
const claudeHome = () => (INSTALLED_HOME.startsWith('{' + '{') ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') : INSTALLED_HOME);

// Post-ship cutover manifest parity (from 2.3.0; <= 2.2.x grandfathered). Ships in code-constant shadow/observe mode
// until soak graduation and owner approval; no env override.
export const CUTOVER_PARITY_MODE = 'shadow';
const CUTOVER_MAX_BYTES = 8192;
const CUTOVER_LATCH_FILE = 'evt-0405-cutover-rollback.json';
const CUTOVER_LATCH_MAX_BYTES = 4096;

function semverParts(ver) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(ver ?? ''));
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function semverAtLeast(ver, floor) {
	const p = semverParts(ver);
	if (!p) return false;
	return p[0] > floor[0] || (p[0] === floor[0] && (p[1] > floor[1] || (p[1] === floor[1] && p[2] >= floor[2])));
}
function breakingCommit(commits) {
	return commits.some((c) => {
		const raw = String(c);
		const glued = raw.replace(/\u001e/g, '');
		const spaced = raw.replace(/\u001e/g, ' ');
		return /!:/.test(glued) || /BREAKING[ \t-]+CHANGE\b/i.test(spaced);
	});
}
export function patchNotesDecision(rec, { commits = [], optIn = false, hookFault = false } = {}) {
	const no = (skipReason) => ({ skip: false, skipReason, verdict: 'require' });
	const parts = semverParts(rec && rec.version);
	if (hookFault) return no('hookFault');
	if (!rec || typeof rec !== 'object' || !parts) return no(rec ? 'bad-semver' : 'bad-record');
	if (!semverAtLeast(rec.version, [2, 3, 2])) return no('grandfather');
	if (parts[2] === 0) return no('zero-patch');
	if (rec.level !== 'patch') return no('level');
	if (optIn || rec.releaseNotes === true) return no('opt-in');
	if (rec.majorImpact || rec.breaking) return no('breaking');
	if (!Array.isArray(rec.items) || rec.items.length === 0) return no('empty-items');
	for (const it of rec.items) if (!it || (it.kind !== 'fixed' && it.kind !== 'changed')) return no('kind');
	if (breakingCommit(commits)) return no('breaking-commit');
	return { skip: true, skipReason: 'minor-patch-policy', verdict: 'skip' };
}
function ensurePlainShadowDir(dir) {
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
export function writeShadowFile(file, fields) {
	let fd = null;
	try {
		if (!ensurePlainShadowDir(path.dirname(file))) { process.stderr.write('hookFault\n'); return; }
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) { process.stderr.write('hookFault\n'); return; }
		const clean = {};
		for (const k of Object.keys(fields).sort()) clean[k] = fields[k];
		const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex');
		const line = JSON.stringify({ ...fields, rowSha256 });
		if (Buffer.byteLength(line) > 400 || /[^\x20-\x7e]/.test(line)) { process.stderr.write('hookFault\n'); return; }
		const nof = fs.constants.O_NOFOLLOW || 0;
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) { process.stderr.write('hookFault\n'); return; }
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) { process.stderr.write('hookFault\n'); return; }
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) { process.stderr.write('hookFault\n'); return; }
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ } }
	} catch { process.stderr.write('hookFault\n'); } finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}
function emitPatchShadow(env, fields, repoDir = process.cwd()) {
	try {
		const override = env.SHADOW_EVT_0473_PATCH_NOTES || '';
		if (env.NODE_TEST_CONTEXT && !override) return;
		if (!override && env.KIT_SHADOW_OPT_IN !== '1' && (env.CI || env.GITHUB_ACTIONS)) return;
		let file = override;
		if (!file) {
			const common = git(repoDir, 'rev-parse', '--git-common-dir');
			if (!common || common.status !== 0 || common.error || !String(common.stdout || '').trim()) { process.stderr.write('hookFault\n'); return; }
			file = path.join(path.resolve(repoDir, common.stdout.trim()), 'shadow', 'shadow-evt-0473-patch-notes.jsonl');
		}
		writeShadowFile(file, fields);
	} catch { process.stderr.write('hookFault\n'); }
}
function releaseCommitRange(g, dir, ver) {
	const failed = (r) => !r || r.status !== 0 || r.error;
	const cur = semverParts(ver);
	if (!cur) return { fault: true };
	const tags = g(dir, 'tag', '--list', 'v*', '--sort=-v:refname');
	if (failed(tags)) return { fault: true };
	const before = (tv) => tv[0] < cur[0] || (tv[0] === cur[0] && (tv[1] < cur[1] || (tv[1] === cur[1] && tv[2] < cur[2])));
	for (const tag of String(tags.stdout || '').replace(/\r/g, '').split('\n').map((s) => s.trim()).filter(Boolean)) {
		const tv = semverParts(tag);
		if (!tv || !before(tv)) continue;
		const anc = g(dir, 'merge-base', '--is-ancestor', '--end-of-options', tag, 'HEAD');
		if (!failed(anc)) return { range: `${tag}..HEAD` };
	}
	return { fault: true };
}
function readReleaseRecord(g, root, ver) {
	const rel = `docs/builds/${ver}.json`;
	const shown = g(root, 'show', '--end-of-options', `HEAD:${rel}`);
	const headText = shown && shown.status === 0 && !shown.error ? shown.stdout : null;
	let disk = null;
	let fault = false;
	try {
		const st = fs.lstatSync(path.join(root, rel));
		if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) fault = true;
		else disk = fs.readFileSync(path.join(root, rel), 'utf8');
	} catch (e) {
		if (!e || e.code !== 'ENOENT') fault = true;
	}
	if (fault) return { rec: null, fault: true };
	if (headText !== null && disk !== null && disk.replace(/\r\n/g, '\n') !== headText.replace(/\r\n/g, '\n')) return { rec: null, fault: true };
	const text = disk !== null ? disk : headText;
	if (text === null) return { rec: null, fault: false };
	try {
		const rec = JSON.parse(text);
		if (String(rec && rec.version).replace(/^v/, '') !== ver) return { rec, fault: true };
		return { rec, fault: false };
	} catch {
		return { rec: null, fault: true };
	}
}

// The rollback latch as { fault, tripped }. Rollback is on when active === true or tripped === true; a latch where
// neither field is a boolean fails closed (a fault), so a half-written file never reads as "off".
function cutoverLatchState(root) {
	const off = { fault: null, tripped: false };
	if (!root) return off;
	let common = null;
	try {
		const own = path.join(root, '.git');
		common = fs.lstatSync(own).isDirectory() ? own : commonDirFs(root, root);
	} catch { return off; }
	if (!common) return off;
	const at = path.join(common, CUTOVER_LATCH_FILE);
	const bad = (why) => ({ fault: `${CUTOVER_LATCH_FILE} ${why}`, tripped: false });
	let st;
	try { st = fs.lstatSync(at); } catch (e) { return e.code === 'ENOENT' ? off : bad('cannot be read'); }
	if (st.isSymbolicLink() || !st.isFile() || st.size > CUTOVER_LATCH_MAX_BYTES) {
		return bad(`is not a regular file within ${CUTOVER_LATCH_MAX_BYTES} bytes`);
	}
	let fd = null;
	try {
		fd = fs.openSync(at, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.size > CUTOVER_LATCH_MAX_BYTES) return bad(`is not a regular file within ${CUTOVER_LATCH_MAX_BYTES} bytes`);
		const buf = Buffer.alloc(fst.size);
		fs.readSync(fd, buf, 0, fst.size, 0);
		const text = buf.toString('utf8');
		if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) return bad('holds non-ASCII characters');
		const data = JSON.parse(text);
		if (!data || typeof data !== 'object' || Array.isArray(data)) return bad('is not a JSON object');
		if (typeof data.active !== 'boolean' && typeof data.tripped !== 'boolean') return bad('needs a boolean active or tripped field');
		return { fault: null, tripped: data.active === true || data.tripped === true };
	} catch {
		return bad('is corrupt JSON');
	} finally {
		if (fd !== null) fs.closeSync(fd);
	}
}

// One manifest text checked against its release: a plain fault line, or null.
function cutoverTextFault(raw, rel, cleanVer) {
	if (Buffer.byteLength(raw, 'utf8') > CUTOVER_MAX_BYTES) return `${rel} exceeds ${CUTOVER_MAX_BYTES} bytes`;
	if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(raw)) return `${rel} holds non-ASCII characters`;
	let obj;
	try { obj = JSON.parse(raw); } catch { return `${rel} is corrupt JSON`; }
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return `${rel} is not a JSON object`;
	if (obj.version !== cleanVer) return `${rel} version is ${String(obj.version)}, expected ${cleanVer}`;
	for (const k of ['defaultFlips', 'deprecatedFlags', 'requiredCmdUpdates']) {
		if (!Array.isArray(obj[k])) return `${rel} field ${k} must be a list`;
	}
	if (typeof obj.noDefaultFlipReason !== 'string') return `${rel} field noDefaultFlipReason must be a string`;
	if (obj.defaultFlips.length === 0 && !obj.noDefaultFlipReason.trim()) {
		return `${rel} has empty defaultFlips without a non-empty noDefaultFlipReason`;
	}
	return null;
}

/**
 * Verify docs/builds/<ver>.cutover.json for releases >= 2.3.0 (<= 2.2.x grandfathered).
 * The committed HEAD copy must exist and validate; a disk copy, when present, must validate and equal it (K408 parity).
 * The rollback latch is read from latchRoot (the project), never a --copy clone; a broken latch is a fault, and a tripped
 * one is read by the caller through cutoverLatchState, which forces shadow mode.
 * Returns a plain fault line, or null when valid or grandfathered.
 */
export function cutoverManifestFault(root, ver, g = git, latchRoot = root) {
	const cleanVer = String(ver || '').replace(/^v/, '');
	if (!semverAtLeast(cleanVer, [2, 3, 0])) return null;
	const latch = cutoverLatchState(latchRoot);
	if (latch.fault) return latch.fault;
	if (!root) return `docs/builds/${cleanVer}.cutover.json: no project directory to verify`;
	const rel = `docs/builds/${cleanVer}.cutover.json`;
	const shown = g(root, 'show', '--end-of-options', `HEAD:${rel}`);
	if (shown.status !== 0) return `${rel} is missing for release ${cleanVer} (not committed at HEAD)`;
	const headFault = cutoverTextFault(shown.stdout, rel, cleanVer);
	if (headFault) return headFault;
	const diskPath = path.join(root, rel);
	let st = null;
	try { st = fs.lstatSync(diskPath); } catch (e) { if (e.code !== 'ENOENT') return `${rel} cannot be read`; }
	if (st) {
		if (st.isSymbolicLink() || !st.isFile()) return `${rel} is not a regular file`;
		if (st.size > CUTOVER_MAX_BYTES) return `${rel} is ${st.size} bytes, over ${CUTOVER_MAX_BYTES}`;
		let disk;
		try { disk = fs.readFileSync(diskPath, 'utf8'); } catch { return `${rel} cannot be read`; }
		const diskFault = cutoverTextFault(disk, rel, cleanVer);
		if (diskFault) return diskFault;
		if (disk !== shown.stdout) return `${rel} on disk differs from the committed copy at HEAD`;
	}
	return null;
}

// K408: a record with a sweep ships only with its closeout file committed beside it. The record on disk and the committed
// one are both asked, so an edit nobody committed cannot switch this off; the closeout's disk copy is never read.
// Returns the fault as a plain line, or null.
function uncommittedCloseout(g, recRoot, ver) {
	const parsed = (text) => {
		try {
			return JSON.parse(text);
		} catch {
			return null;
		}
	};
	const committed = (rel) => {
		const r = g(recRoot, 'show', '--end-of-options', `HEAD:${rel}`);
		return r.status === 0 ? r.stdout : null;
	};
	const record = `docs/builds/${ver}.json`;
	const onDisk = path.join(recRoot, record);
	const disk = fs.existsSync(onDisk) ? fs.readFileSync(onDisk, 'utf8') : null;
	// A record only HEAD still holds was deleted and never committed: no complete release, whatever else is in order.
	const gone = disk === null ? `${record} is committed at HEAD but not on disk: restore it` : null;
	if (![disk, committed(record)].some((text) => text !== null && parsed(text)?.sweep)) return gone;
	const rel = `docs/builds/${ver}.closeout.json`;
	const text = committed(rel);
	if (text === null) return `${rel} is not committed at HEAD: a record with a sweep needs its closeout file`;
	const co = parsed(text);
	if (!co || !Array.isArray(co.findings) || !Array.isArray(co.tickets)) return `the committed ${rel} needs readable JSON with a findings list and a tickets list`;
	return co.version === ver ? gone : `the committed ${rel} says version ${co.version}, not ${ver}`;
}

// Intake #50: a record that binds its Lead Visual to items binds it to items it has; a stray id fails the notes step.
function unboundVisual(recRoot, ver) {
	try {
		const rec = JSON.parse(fs.readFileSync(path.join(recRoot, 'docs', 'builds', `${ver}.json`), 'utf8'));
		const ids = rec.visuals && rec.visuals.itemIds;
		if (!Array.isArray(ids)) return null;
		const have = new Set((rec.items || []).map((i) => i && i.id));
		const stray = ids.filter((id) => !have.has(id));
		return stray.length ? `the record's visuals.itemIds names ${stray.join(', ')}, which no item has` : null;
	} catch {
		return null; // an unreadable or absent record is the notes writer's own fault line
	}
}

/** owner/name from a GitHub remote URL (https or ssh), or null. */
export function repoOf(url) {
	const m = String(url || '').trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
	return m ? m[1] : null;
}

/**
 * The plugin repo of kit.config.json "pluginRepo", the kit's own when the file or the key is absent, or null when the
 * file does not parse or the value is not owner/name (it goes into a GitHub API path).
 */
function pluginRepoOf(root) {
	let repo;
	try { repo = JSON.parse(fs.readFileSync(path.join(root, 'kit.config.json'), 'utf8')).pluginRepo; } catch (e) { if (e.code !== 'ENOENT') return null; }
	if (repo === undefined) return 'GoudyMT/kit-plugin';
	const ok = typeof repo === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo) && !['.', '..'].includes(repo.split('/')[1]);
	return ok ? repo : null;
}

// REL-SVG twin begin
// The same text sits in project/.claude/release-check.mjs and user/kit-tools/merge-gate.mjs: each is a standalone script, so
// neither imports the other. tests/release-visuals-gate.test.mjs fails if the two differ by one byte.
// Why it exists: docs/builds/<ver>.json is written before the merge, so a picture pinned from it holds the PR's sha; the
// notes go live after the merge, against the tag's own commit. The live notes are judged against the v<ver> pictures the
// tag's commit holds. Raw lines only, no markdown parse and no comment tracking: a comment, a fence or an odd heading
// cannot move where the Visuals section is judged to sit. It applies from REL_VIS_FLOOR (a code constant, no env override);
// older releases were pinned to a PR sha and stay as shipped.
export const REL_VIS_FLOOR = [2, 6, 1];
const REL_VIS_SHA = /^[0-9a-f]{40}$/;

/** True when a release version is at or above REL_VIS_FLOOR. */
export function releaseVisualsApplies(version) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? ''));
	if (!m) return false;
	const p = [Number(m[1]), Number(m[2]), Number(m[3])];
	for (let i = 0; i < 3; i++) if (p[i] !== REL_VIS_FLOOR[i]) return p[i] > REL_VIS_FLOOR[i];
	return true;
}

// visuals.mjs isReleaseVisualPath, inline: .svg or .png under v<ver>- or v<ver>/, never a readme-* file.
const relVisPath = (relPath, version) => {
	const ver = String(version || '').replace(/^v/, '');
	if (!/^\d+\.\d+\.\d+$/.test(ver)) return false;
	const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
	const under = norm.startsWith('docs/visuals/') ? norm.slice('docs/visuals/'.length) : norm;
	if (!under || under.includes('..') || /^readme-.*\.(?:svg|png)$/i.test(under.split('/').pop())) return false;
	const prefix = `v${ver}`;
	const rest = under.toLowerCase().startsWith(`${prefix}-`) || under.toLowerCase().startsWith(`${prefix}/`) ? under.slice(prefix.length + 1) : '';
	return Boolean(rest) && !rest.startsWith('/') && /\.(?:svg|png)$/i.test(rest);
};

/**
 * The v<ver> pictures one tag's commit holds, read from GitHub's tree API (no clone, no fetch).
 *
 * Args:
 *     readTree: (treeSha, deep) => the tree API's JSON ({ tree, truncated }), or null when it cannot be read
 *     rootTree: the tag commit's tree sha
 *     version: the release version
 *
 * Returns:
 *     { ok: true, paths } (docs/visuals/... paths, sorted; none is a valid answer), or { ok: false, why, paths: [] }
 */
export function listReleaseVisualsAtTag(readTree, rootTree, version) {
	const ver = String(version ?? '').replace(/^v/, '');
	const bad = (why) => ({ ok: false, why, paths: [] });
	if (!/^\d+\.\d+\.\d+$/.test(ver)) return bad('the release version is not X.Y.Z, so its pictures cannot be listed');
	if (!REL_VIS_SHA.test(String(rootTree))) return bad(`the commit of v${ver} has no readable tree, so its pictures cannot be listed`);
	// One folder level at a time, so the deep read is only docs/visuals and a huge repo cannot truncate it.
	const child = (sha, name) => {
		const t = readTree(sha, false);
		if (!t || t.truncated || !Array.isArray(t.tree)) return null;
		const e = t.tree.find((x) => x && x.path === name);
		if (!e) return { sha: null };
		return e.type === 'tree' && REL_VIS_SHA.test(String(e.sha)) ? { sha: e.sha } : null;
	};
	const docs = child(rootTree, 'docs');
	if (!docs) return bad(`the tree of v${ver} could not be read, so its pictures cannot be listed`);
	if (!docs.sha) return { ok: true, paths: [] };
	const vis = child(docs.sha, 'visuals');
	if (!vis) return bad(`docs of v${ver} could not be read, so its pictures cannot be listed`);
	if (!vis.sha) return { ok: true, paths: [] };
	const deep = readTree(vis.sha, true);
	if (!deep || deep.truncated || !Array.isArray(deep.tree)) return bad(`docs/visuals of v${ver} could not be read in full, so its pictures cannot be listed`);
	const paths = deep.tree.filter((x) => x && x.type === 'blob' && typeof x.path === 'string').map((x) => `docs/visuals/${x.path}`).filter((p) => relVisPath(p, ver)).sort();
	return { ok: true, paths };
}

/**
 * Judge live release notes against the tag's own commit. When the tag holds no v<ver> picture, nothing is asked. When it
 * holds some, the notes carry exactly one "## Visuals" line, every picture in it sits alone in its paragraph pinned to
 * https://github.com/<slug>/raw/<sha>/<path> (sha: the tag's commit; path: a picture the tag holds), and every picture the
 * tag holds is embedded. Everything from the first line to the end of the section is free of "<" and code fences.
 *
 * Args:
 *     opts: { body, version, slug, sha, paths }; paths comes from listReleaseVisualsAtTag
 *
 * Returns:
 *     The faults, plain lines (empty when the notes pass), each with the pin that would fix it where one is known.
 */
export function releaseVisualsFaults({ body, version, slug, sha, paths }) {
	const ver = String(version ?? '').replace(/^v/, '');
	const list = Array.isArray(paths) ? paths : [];
	if (!list.length) return [];
	const faults = [];
	const say = (n, why) => faults.push(n ? `line ${n}: Visuals: ${why}` : `Visuals: ${why}`);
	if (!REL_VIS_SHA.test(String(sha))) say(0, `the commit of v${ver} is not a full lowercase sha, so no picture can be pinned to it`);
	if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(String(slug ?? ''))) say(0, 'the repo is empty or not owner/name, so no picture can be pinned to it');
	if (faults.length) return faults;
	const owner = slug.toLowerCase();
	const have = new Set(list);
	const pin = (p) => `https://github.com/${slug}/raw/${sha}/${p}`;
	const lines = String(body ?? '').split(/\r\n|\r|\n/);
	const blank = (l) => /^[ \t]*$/.test(l);
	const heads = [];
	lines.forEach((l, i) => {
		if (/^## Visuals[ \t]*$/.test(l)) heads.push(i);
		else if (/^ {0,3}#{1,6}[ \t]*Visuals\b/i.test(l)) say(i + 1, 'only a plain "## Visuals" line starts the section, not this heading');
	});
	if (heads.length !== 1) {
		say(heads.length > 1 ? heads[1] + 1 : 0, `${heads.length} "## Visuals" sections: v${ver}'s notes carry exactly one, with ![Chart: <what it shows>](${pin(list[0])}) for each picture the tag holds`);
		return faults;
	}
	const h = heads[0];
	// The section ends at the next H1 or H2 line (a bare ## included) or at a setext underline, judged on raw lines.
	let end = -1;
	let endKind = '';
	for (let i = h + 1; i < lines.length; i++) {
		if (/^ {0,3}#{1,2}(?:[ \t]|$)/.test(lines[i])) { end = i; endKind = 'heading'; break; }
		if (/^ {0,3}(?:=+|-{2,})[ \t]*$/.test(lines[i])) { end = i; endKind = 'heading underline'; break; }
	}
	const last = end < 0 ? lines.length - 1 : end;
	// The prefix is held too: a "<" or a fence opener before the section can hide or reshape it.
	for (let i = 0; i <= last; i++) {
		if (lines[i].includes('<')) say(i + 1, 'a "<" at or before the end of the Visuals section: HTML, a comment or an autolink can hide a picture');
		if (lines[i].split(/[\u2028\u2029]/).some((s) => /^ {0,3}(?:`{3,}|~{3,})/.test(s))) say(i + 1, 'a code fence at or before the end of the Visuals section can hide the section');
	}
	if (end >= 0 && !blank(lines[end - 1])) say(end + 1, `no blank line before the ${endKind} that ends the Visuals section`);
	const stop = end < 0 ? lines.length : end;
	const seen = new Set();
	for (let i = h + 1; i < stop;) {
		if (blank(lines[i])) { i++; continue; }
		let j = i;
		while (j < stop && !blank(lines[j])) j++;
		const para = lines.slice(i, j);
		para.forEach((l, k) => {
			const n = i + k + 1;
			if (/[\u2028\u2029]/.test(l)) say(n, 'a line separator character inside the section');
			if (l.includes('`')) say(n, 'a backtick inside the section');
			if (l.includes('~~~')) say(n, 'a ~~~ inside the section');
			if (/^ {0,3}\[[^\]]*\]:/.test(l)) say(n, 'a link reference definition inside the section');
			if (/^ {0,3}>/.test(l)) say(n, 'a quote inside the section');
			if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(l)) say(n, 'a list inside the section');
			if (/^(?: {4}| {0,3}\t)/.test(l)) say(n, 'an indented line inside the section');
		});
		if (para.some((l) => l.includes('!['))) {
			const m = para.length === 1 ? /^!\[([^\[\]\\\r\n\u2028\u2029]+)\]\(([^\s()<>`\\]+)\)$/.exec(para[0]) : null;
			if (!m) say(i + 1, 'a picture sits alone in its own paragraph as ![alt](url) at column 0, with a plain alt (no [ ] or \\) and no link, title or text around it');
			else {
				const url = m[2];
				const parts = url.startsWith('https://github.com/') ? url.slice('https://github.com/'.length).split('/') : null;
				let why = null;
				if (!parts) why = 'a picture is a https://github.com/<owner>/<repo>/raw/<sha>/<path> link (raw.githubusercontent.com is refused)';
				else if (parts.length < 5 || parts[2] !== 'raw') why = 'a picture is a https://github.com/<owner>/<repo>/raw/<sha>/<path> link';
				else if (`${parts[0]}/${parts[1]}`.toLowerCase() !== owner) why = `a picture from ${parts[0].slice(0, 40)}/${parts[1].slice(0, 40)}, not ${slug}`;
				else if (parts[3] !== sha) why = `a picture pinned to ${parts[3].slice(0, 12)}, not v${ver}'s commit ${sha.slice(0, 12)}: pin it to ${sha}`;
				else if (!have.has(parts.slice(4).join('/'))) why = `${parts.slice(4).join('/').slice(0, 80)} is not a v${ver} picture the tag holds`;
				else seen.add(parts.slice(4).join('/'));
				if (why) say(i + 1, why);
			}
		}
		i = j;
	}
	for (const p of list) if (!seen.has(p)) say(h + 1, `${p} is at v${ver} and not embedded: add ![Chart: <what it shows>](${pin(p)})`);
	return faults;
}
// REL-SVG twin end

/** The release-notes skill's audit, run on the live body; the faults, or null when the audit is not installed. */
function auditNotes(body, version) {
	const audit = path.join(claudeHome(), 'skills', 'release-notes', 'audit.mjs');
	if (!fs.existsSync(audit)) return null;
	// The kit's one temp helper: the folder is made new and removed after, even when the audit throws.
	return kitTemp.withTemp('kit-notes-', (dir) => {
		const f = path.join(dir, 'notes.md');
		fs.writeFileSync(f, body);
		const r = spawnSync(process.execPath, [audit, f, version], { cwd: dir, encoding: 'utf8', timeout: 60000 });
		if (r.status === 0) return [];
		const outLines = `${r.stdout || ''}\n${r.stderr || ''}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
		const numbered = outLines.filter((l) => /^line \d+:/.test(l));
		if (numbered.length) return numbered;
		if (outLines.length) return outLines;
		return [`audit exited ${r.status ?? (r.signal || 'with an error')}`];
	});
}

/** The release notes a build record writes, by the kit's own script beside it, or null. */
function notesOf(root, ver, scriptRoot = root) {
	const script = path.join(scriptRoot, 'scripts', 'build-record.mjs');
	if (!fs.existsSync(script)) return null;
	const r = spawnSync(process.execPath, [script, 'notes', path.join(root, 'docs', 'builds', `${ver}.json`)], { cwd: root, encoding: 'utf8', timeout: 60000, env: { ...process.env, KIT_RECORD_ROOT: root } });
	return r.status === 0 ? r.stdout : null;
}

// R2 P1 (v2.4.2) portable C7. A release from 2.4.2 on is logged as one HMAC-signed row, bound to the GitHub run of
// release-tag-install.yml on the tag's commit. The key lives in the guard-held folder beside the log, which no tool
// writes (owner-proof.cjs); every reader (state.mjs, plan-check.mjs) holds the same rules and fails closed. No env
// override and no latch: the version floor is a code constant, as CUTOVER_PARITY_MODE is.
export const C7_WORKFLOW = 'release-tag-install.yml';
export const C7_FLOOR = [2, 4, 2];
export const C7_ROW_MAX = 400;
export const C7_FIELDS = ['at', 'tag', 'sha', 'ciRunId', 'carvedOut', 'wouldBlock', 'full'];
const C7_KEY_REL = 'kit-guard/hmac.key';
export const c7Required = (tag) => semverAtLeast(String(tag ?? '').replace(/^v/, ''), C7_FLOOR);

/** A key file's bytes, or null (fail closed): a plain file with one name, 0600 off Windows, 32 to 4096 bytes. */
function c7KeyFile(file) {
	try {
		const pre = fs.lstatSync(file, { bigint: true });
		if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n) return null;
		if (process.platform !== 'win32' && (Number(pre.mode) & 0o077) !== 0) return null;
		const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		try {
			const fst = fs.fstatSync(fd, { bigint: true });
			if (!fst.isFile() || fst.nlink !== 1n || fst.dev !== pre.dev || fst.ino !== pre.ino || fst.size < 32n || fst.size > 4096n) return null;
			const buf = Buffer.alloc(Number(fst.size));
			fs.readSync(fd, buf, 0, buf.length, 0);
			return buf;
		} finally { fs.closeSync(fd); }
	} catch { return null; }
}

/** The HMAC key's bytes under <home>/kit-guard, or null (fail closed): a plain file under a plain folder. */
function c7Key(home) {
	try {
		const folder = fs.lstatSync(path.join(home, 'kit-guard'));
		if (folder.isSymbolicLink() || !folder.isDirectory()) return null;
	} catch { return null; }
	return c7KeyFile(path.join(home, 'kit-guard', 'hmac.key'));
}

// The signing helpers are module-private (R1 P1-2): an importer cannot sign a row with a key of its choosing.
// HMAC proves a row's integrity (it was written by a holder of the key, unchanged). It is not the authority that the
// install passed: plan-check.mjs asks GitHub for the release-tag-install.yml run, and that run is the gate.
/** The HMAC-SHA256 (hex) of a row's seven fields, in their fixed order. */
function c7Sign(row, key) {
	const body = {};
	for (const k of C7_FIELDS) body[k] = row[k];
	return crypto.createHmac('sha256', key).update(JSON.stringify(body)).digest('hex');
}

/** One signed row as a line (no newline), or null when it is over 400 bytes or not plain ASCII. */
function c7Line(row, key) {
	const body = {};
	for (const k of C7_FIELDS) body[k] = row[k];
	const line = JSON.stringify({ ...body, hmac: c7Sign(body, key) });
	return Buffer.byteLength(line) > C7_ROW_MAX || /[^\x20-\x7e]/.test(line) ? null : line;
}

const C7_LOG_READ_MAX = 8 * 1024 * 1024;

// True when the log holds a signed row (a line with an hmac field), false when it holds none, null when it cannot be
// read safely (fail closed).
function c7LogHasSignedRow(file) {
	const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
	if (!pre) return false;
	if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n || pre.size > BigInt(C7_LOG_READ_MAX)) return null;
	return /"hmac"\s*:/.test(fs.readFileSync(file, 'utf8'));
}

// First-release key bootstrap (R1 P0-1). Runs only inside recordComplete's C7 branch, after every step passed, so a
// failed or partial check never mints a key. A missing key beside signed rows is never replaced: that would let a
// deleted key re-sign history, so it fails closed. On Windows the key inherits the ACL of .git (the owner's profile
// folder); mode bits do nothing there, so the O_EXCL create and the lstat checks are the guards.
function c7Bootstrap(home) {
	const folder = path.join(home, 'kit-guard');
	try { fs.mkdirSync(folder, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') return null; }
	const st = fs.lstatSync(folder);
	if (st.isSymbolicLink() || !st.isDirectory()) { process.stderr.write('C7 row not written: kit-guard is a link or not a folder\n'); return null; }
	const file = path.join(folder, 'hmac.key');
	if (fs.lstatSync(file, { throwIfNoEntry: false })) return c7Key(home);
	const signed = c7LogHasSignedRow(path.join(home, 'kit-release-checks.jsonl'));
	if (signed !== false) { process.stderr.write(signed === null ? 'C7 row not written: the log cannot be read safely, so no key is made\n' : 'C7 row not written: the log holds signed rows but the HMAC key is missing; it is not replaced\n'); return null; }
	let fd = null;
	try {
		fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0), process.platform === 'win32' ? undefined : 0o600);
		fs.writeSync(fd, crypto.randomBytes(32));
		fs.fsyncSync(fd);
	} catch (e) {
		if (e && e.code === 'EEXIST') return c7Key(home);
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* none */ } fd = null; try { fs.unlinkSync(file); } catch { /* none */ } }
		return null;
	} finally { if (fd !== null) fs.closeSync(fd); }
	return c7Key(home);
}

// Appends one line to the log: a plain file with one name, opened without following a link.
function c7Append(file, line) {
	const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
	if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) { process.stderr.write('C7 row not written: the log is a link or has more than one name\n'); return; }
	let fd = null;
	try {
		fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0), 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n || (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino))) { process.stderr.write('C7 row not written: the log changed while it was opened\n'); return; }
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
	} finally { if (fd !== null) fs.closeSync(fd); }
}

/**
 * Adds one line for a complete release check to <project>/.git/kit-release-checks.jsonl, the fixed place the done mark
 * reads (state.mjs), with no git call; a linked worktree writes into the common folder commonDirFs proves, else none.
 */
function recordComplete(dir, tag, facts = {}, seam = {}) {
	try {
		// The project's own .git folder first, as the done mark reads it. Only a linked worktree (its .git a file) takes the
		// common folder, and only as commonDirFs proves it; a link or junction .git gets none.
		const own = path.join(dir, '.git');
		const home = fs.lstatSync(own).isDirectory() ? own : commonDirFs(dir, dir);
		if (!home) return;
		// R2 P1 (v2.4.2): a release from 2.4.2 on is logged as one signed row, bound to the tag-install run that proved it.
		if (c7Required(tag)) {
			const sha = String(facts.sha || '');
			const ciRunId = String(facts.ciRunId || '');
			if (!/^[0-9a-f]{40}$/.test(sha) || !/^\d{1,15}$/.test(ciRunId)) { process.stderr.write('C7 row not written: no tag sha or tag-install run id\n'); return; }
			// R1 P1-2: when gh or git was injected (a test), the real key is never read or made. Only an explicit key file
			// (seam.keyFile) or an os.tmpdir()-confined test bootstrap (seam.allowTempBootstrap) may sign, so a mocked
			// GitHub answer cannot yield a row signed by a real project's key.
			const inTmp = (p) => {
				try {
					const norm = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
					const root = norm(fs.realpathSync.native(os.tmpdir()));
					const target = norm(fs.realpathSync.native(p));
					return target === root || target.startsWith(root + path.sep);
				} catch { return false; }
			};
			let key;
			if (seam.injected) {
				if (seam.keyFile) key = c7KeyFile(seam.keyFile);
				else if (seam.allowTempBootstrap === true && inTmp(dir)) key = c7Key(home) || c7Bootstrap(home);
				else key = null;
			} else key = c7Key(home) || c7Bootstrap(home);
			if (!key) { process.stderr.write(`C7 row not written: no usable HMAC key at ${C7_KEY_REL} (a plain 0600 file with one name)\n`); return; }
			const line = c7Line({ at: new Date().toISOString(), tag: String(tag), sha, ciRunId, carvedOut: null, wouldBlock: false, full: facts.full === true }, key);
			if (line === null) { process.stderr.write('C7 row not written: the row is over 400 bytes or not ASCII\n'); return; }
			c7Append(path.join(home, 'kit-release-checks.jsonl'), line);
			return;
		}
		fs.appendFileSync(path.join(home, 'kit-release-checks.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), tag: String(tag), version: String(tag).replace(/^v/, ''), repo: facts.repo ?? null, steps: facts.steps ?? null, copy: Boolean(facts.copy), installed: Boolean(facts.installed), result: Boolean(facts.result), record: Boolean(facts.record), plugin: Boolean(facts.plugin), pluginSha: Boolean(facts.pluginSha), full: facts.full === true })}\n`);
	} catch { /* the done mark asks for it, and names it */ }
}

/**
 * Check one release, every step.
 *
 * Args:
 *     opts: { tag, pr, project, repo?, copy?, installed?, result?, plugin?, sha?, workbench? }
 *     deps: { gh(args), git(dir, ...args), state(dir), audit(body, version), log(line) } - the outside calls
 *
 * Returns:
 *     { ok, missing: [plain lines] }
 */
export function releaseCheck({ tag, pr, project, repo, copy, installed, result, plugin, sha, workbench, releaseNotes }, deps = {}) {
	const gh = deps.gh || ((args) => run('gh', args, GH_BUFFER));
	const g = deps.git || git;
	const log = deps.log || ((l) => process.stdout.write(`${l}\n`));
	const audit = deps.audit || auditNotes;
	// S2: a reply over the buffer is named too large, by what was asked; its step fails, and never reads as missing.
	const TOO_BIG = 'the GitHub reply was too large to read';
	const big = new Set();
	const fetch = (name, args) => {
		const r = gh(args);
		if (r && r.error && r.error.code === 'ENOBUFS') big.add(name);
		return json(r);
	};
	// The build 23b sweep: a plugin built again from the release copy, into a folder of its own.
	const buildPlugin = deps.buildPlugin || ((dir, out) => spawnSync(process.execPath, [path.join(dir, 'scripts', 'kit.mjs'), 'build', 'plugin', '--out', out], { cwd: dir, encoding: 'utf8', timeout: 120000 }));
	const state = deps.state || ((dir) => (fs.existsSync(path.join(dir, '.claude', 'state.mjs')) ? spawnSync(process.execPath, [path.join(dir, '.claude', 'state.mjs'), 'check'], { cwd: dir, encoding: 'utf8', timeout: 60000 }) : null));
	// The tag and the PR go into git and gh arguments: a plain name and a whole number only, never an option.
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(String(tag)) || /\.\./.test(tag) || !/^\d{1,9}$/.test(String(pr))) {
		log('MISSING the tag must be a plain name (letters, digits, dots, dashes) and the PR a number.');
		return { ok: false, missing: ['a usable tag and PR number'] };
	}
	const slug = repo || repoOf(g(project, 'remote', 'get-url', 'origin').stdout);
	if (!slug || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(slug)) {
		log('MISSING the GitHub repo: the origin remote names no GitHub repo; pass --repo <owner/name>.');
		return { ok: false, missing: ['the GitHub repo'] };
	}
	// Build 20: where the release's build record is (the kit's own flow), its title and notes are compared with the live
	// release; a project with no record is not asked.
	const ver = String(tag).replace(/^v/, '');
	// A committed record counts too, so deleting it from disk without a commit cannot switch the step off (K408).
	const hasRecord = (d) => fs.existsSync(path.join(d, 'docs', 'builds', `${ver}.json`)) || g(d, 'cat-file', '-e', `HEAD:docs/builds/${ver}.json`).status === 0;
	const recRoot = [copy, project].find((d) => d && hasRecord(d));
	const c7Req = c7Required(tag);
	const steps = 5 + (c7Req ? 1 : 0) + (copy ? 1 : 0) + (installed ? 1 : 0) + (result ? 1 : 0) + (recRoot ? 1 : 0) + (plugin ? 1 : 0) + (plugin && copy ? 1 : 0) + (plugin && sha ? 1 : 0) + (workbench ? 1 : 0);
	const missing = [];
	let n = 0;
	const step = (title, why) => {
		n++;
		if (why) { missing.push(`${title}: ${one(why)}`); log(`[${n}/${steps}] MISSING ${title}: ${one(why)}`); } else log(`[${n}/${steps}] PASS ${title}`);
	};
	// A commit's sha and tree as GitHub holds it; a tag name resolves to its commit (an annotated tag is peeled).
	const commitOf = (ref) => {
		const c = fetch(ref, ['api', `repos/${slug}/commits/${ref}`]);
		return c && c.sha && c.commit && c.commit.tree ? { sha: c.sha, tree: c.commit.tree.sha } : null;
	};

	const p = fetch('pr', ['pr', 'view', String(pr), '-R', slug, '--json', 'state,mergeCommit,baseRefName']);
	const merge = p && p.state === 'MERGED' && p.mergeCommit && p.mergeCommit.oid;
	step(`PR ${pr} merged`, !p ? (big.has('pr') ? TOO_BIG : `PR ${pr} could not be read from GitHub`) : merge ? null : `PR ${pr} is not merged (${p.state})`);

	// K534: a run on the merge commit that flaked is made good only by a later push to the base branch whose runs are all
	// green, run each failed workflow again, and whose files are the tag's own.
	const provenLater = (merge, branch, failed) => {
		const later = fetch('later runs', ['run', 'list', '-R', slug, '--branch', branch, '--json', 'name,status,conclusion,headBranch,event,headSha']);
		const at = commitOf(`refs/tags/${tag}`);
		if (!later || !at) return false;
		const pushes = later.filter((r) => r.headBranch === branch && r.event === 'push' && r.headSha && r.headSha !== merge);
		return [...new Set(pushes.map((r) => r.headSha))].some((commit) => {
			const mine = pushes.filter((r) => r.headSha === commit);
			if (!mine.every((r) => r.status === 'completed' && GREEN.includes(r.conclusion))) return false;
			if (!failed.every((r) => mine.some((m) => m.name === r.name))) return false;
			const c = commitOf(commit);
			return Boolean(c && c.tree === at.tree);
		});
	};

	let ci = 'no merge commit to read';
	if (merge) {
		const runs = fetch('runs', ['run', 'list', '-R', slug, '--commit', merge, '--json', 'name,status,conclusion,headBranch,event']);
		// Main's own CI is the runs a push to the base branch started; a run started by hand or on a schedule is another
		// workflow, and a PR run is the branch's.
		const mine = (runs || []).filter((r) => r.headBranch === p.baseRefName && r.event === 'push');
		const notGreen = mine.filter((r) => r.status === 'completed' && !GREEN.includes(r.conclusion));
		if (!runs) ci = big.has('runs') ? TOO_BIG : 'the runs could not be read from GitHub';
		else if (!mine.length) ci = `no push run on ${p.baseRefName} for ${merge.slice(0, 12)}`;
		else if (mine.some((r) => r.status !== 'completed')) ci = `still running: ${mine.filter((r) => r.status !== 'completed').map((r) => one(r.name)).join(', ')}`;
		else if (notGreen.length) ci = provenLater(merge, p.baseRefName, notGreen) ? null : `not green: ${notGreen.map((r) => `${one(r.name)} ${one(r.conclusion)}`).join(', ')}`;
		else ci = null;
	}
	step('main CI green on the merge commit', ci);

	let tagged = 'no merge commit to compare';
	const atTag = commitOf(`refs/tags/${tag}`);
	if (!atTag) tagged = big.has(`refs/tags/${tag}`) ? TOO_BIG : `no tag ${tag} on GitHub`;
	else if (merge) {
		const m = commitOf(merge);
		// The tag may sit on the squash commit or a commit with the same files: the files are what ships.
		if (!m && big.has(merge)) tagged = TOO_BIG;
		else tagged = m && m.tree === atTag.tree ? null : `tag ${tag} does not hold the merge commit's files (${atTag.sha.slice(0, 12)} against ${merge.slice(0, 12)})`;
	}
	step(`tag ${tag} on the merge`, tagged);

	// R2 P1: from 2.4.2 the tag's own install is proved by a green run of release-tag-install.yml on the tag's commit; its
	// id goes into the signed row. The workflow fails unless carvedOut is null and wouldBlock is false, so a green run is
	// that proof. Read by workflow path, so a run of another workflow never counts.
	let c7Run = null;
	if (c7Req) {
		let why = null;
		if (!atTag) why = `no tag ${tag} on GitHub, so no ${C7_WORKFLOW} run can be bound`;
		else {
			const got = fetch('c7', ['api', `repos/${slug}/actions/workflows/${C7_WORKFLOW}/runs?head_sha=${atTag.sha}&event=push&status=completed&per_page=30`]);
			const runs = got && Array.isArray(got.workflow_runs) ? got.workflow_runs : null;
			const good = (runs || []).filter((r) => r && r.path === `.github/workflows/${C7_WORKFLOW}` && r.head_sha === atTag.sha && r.status === 'completed' && r.conclusion === 'success' && /^\d{1,15}$/.test(String(r.id)));
			if (!runs) why = big.has('c7') ? TOO_BIG : `the ${C7_WORKFLOW} runs could not be read from GitHub`;
			else if (!good.length) why = `no green ${C7_WORKFLOW} run on ${tag}'s commit ${atTag.sha.slice(0, 12)}: the tagged install did not pass, or has not run`;
			else c7Run = String(good.map((r) => Number(r.id)).sort((a, b) => b - a)[0]);
		}
		step(`tagged install verified by ${C7_WORKFLOW}`, why);
	}

	let noteRec = null;
	let noteFault = false;
	if (recRoot) {
		const read = readReleaseRecord(g, recRoot, ver);
		noteRec = read.rec;
		noteFault = read.fault;
	}
	const ranged = releaseCommitRange(g, project, ver);
	let logFault = ranged.fault === true;
	let noteCommits = [];
	if (!logFault) {
		const noteLog = g(project, 'log', '--format=%B%x00', '--end-of-options', ranged.range);
		if (!noteLog || noteLog.status !== 0 || noteLog.error) logFault = true;
		else {
			noteCommits = String(noteLog.stdout || '').split('\0');
			if (noteCommits.filter((c) => c.trim()).length === 0) logFault = true;
		}
	}
	noteFault = noteFault || logFault;
	const noteDecision = patchNotesDecision(noteRec, { commits: noteCommits, optIn: Boolean(releaseNotes) || Boolean(noteRec && noteRec.releaseNotes === true), hookFault: noteFault });
	emitPatchShadow(process.env, { at: new Date().toISOString(), canary: process.env.KIT_SHADOW_CANARY === '1', verdict: noteDecision.verdict, skipReason: noteDecision.skipReason, hookFault: noteFault }, project);
	const rel = fetch('release', ['release', 'view', tag, '-R', slug, '--json', 'tagName,name,isDraft,body']);
	// REL-SVG: from REL_VIS_FLOOR, the pictures the tag's own commit holds are read from GitHub. Any picture there overrides the
	// minor-patch skip, and a tree that cannot be read is a fault (checked before a missing release), never a pass.
	const visApplies = Boolean(atTag) && releaseVisualsApplies(ver);
	const visScan = visApplies
		? listReleaseVisualsAtTag((t, deep) => fetch(`tree ${t}`, ['api', `repos/${slug}/git/trees/${t}${deep ? '?recursive=1' : ''}`]), atTag.tree, ver)
		: { ok: true, paths: [] };
	const skipNotes = noteDecision.skip && visScan.ok && visScan.paths.length === 0;
	let notes = null;
	if (skipNotes) log('SKIP (minor-patch-policy)');
	else if (!visScan.ok) notes = `the pictures of ${tag} could not be listed: ${one(visScan.why)}`;
	else if (!rel) notes = big.has('release') ? TOO_BIG : `no published release notes for ${tag} (gh release view ${tag})`;
	else if (rel.isDraft) notes = `the release notes for ${tag} are still a draft`;
	else if (!String(rel.body || '').trim()) notes = `the release for ${tag} has no notes`;
	else {
		const faults = audit(String(rel.body), tag.replace(/^v/, ''));
		const visual = visApplies ? releaseVisualsFaults({ body: String(rel.body), version: ver, slug, sha: atTag.sha, paths: visScan.paths }) : [];
		if (faults === null) notes = 'the release-notes audit is not installed (install user), so the live notes were not audited';
		else if (visual.length || faults.length) notes = `the live notes fail the release-notes audit: ${[...visual, ...faults].slice(0, 3).join('; ')}`;
	}
	step('release notes published and audited', notes);
	if (recRoot) {
		// The release copy's script writes the notes whenever there is a copy: the project's may be a branch's (the build 20 sweep).
		const scriptRoot = copy && fs.existsSync(path.join(copy, 'scripts', 'build-record.mjs')) ? copy : recRoot;
		const want = (deps.notes || notesOf)(recRoot, ver, scriptRoot);
		const titles = BRANDS.map((b) => `${b} v${ver}`);
		const brand = BRANDS.find((b) => rel && rel.name === `${b} v${ver}`);
		// The heading line is judged by itself (same brand as the title); the rest of the notes must be the build record's, heading stripped from both sides.
		// EVT-0335: a titled build writes "<Brand>: <Title> (v<ver>)" and "# <Brand>: <Title> (v<ver>)"; legacy v1 keeps "<Brand> v<ver>".
		const headOf = (t) => { const l = String(t || '').replace(/\r\n/g, '\n').split('\n'); const i = l.findIndex((x) => x.trim()); return i >= 0 && /^#\s/.test(l[i]) ? { head: l[i].trim(), rest: l.slice(i + 1).join('\n') } : { head: null, rest: l.join('\n') }; };
		const norm = (t) => String(t || '').replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim();
		const v2TitleOk = (s) => {
			if (!/^\d+\.\d+\.\d+$/.test(ver)) return false;
			const m = new RegExp(`^([^:#\\n]+): ([^\\n]+) \\(v${ver.replace(/\./g, '\\.')}\\)$`).exec(String(s ?? ''));
			if (!m) return false;
			const [, b, ttl] = m;
			const words = ttl.split(' ').filter(Boolean);
			const slug = ttl.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
			return b === b.trim() && /^[A-Za-z0-9][\x20-\x7e]{0,39}$/.test(b)
				&& ttl === ttl.trim() && !/\s{2,}/.test(ttl) && /^[\x20-\x7e]{1,32}$/.test(ttl)
				&& words.length >= 2 && words.length <= 4 && !/(^|[\s-])(?:B\d+|Build[\s-]*\d+)\b/i.test(ttl)
				&& /^[a-z][a-z0-9-]{1,31}$/.test(slug);
		};
		const wantParts = want !== null ? headOf(want) : { head: null, rest: '' };
		const liveParts = rel ? headOf(rel.body) : { head: null, rest: '' };
		const wantV2 = wantParts.head && wantParts.head.startsWith('# ') && v2TitleOk(wantParts.head.slice(2)) ? wantParts.head.slice(2) : null;
		const wantV1Ok = wantParts.head === null || BRANDS.some((b) => wantParts.head === `# ${b} v${ver}`);
		step('release title and notes from the build record', uncommittedCloseout(g, recRoot, ver) || unboundVisual(recRoot, ver) || (skipNotes ? null : (!rel ? (big.has('release') ? TOO_BIG : 'no release to compare')
			: want === null ? `the build record's notes could not be written (node scripts/build-record.mjs notes docs/builds/${ver}.json)`
				: wantV2 ? (rel.name !== wantV2 ? `the release title is "${one(rel.name)}", not "${wantV2}"`
					: liveParts.head !== `# ${wantV2}` ? `the live notes are not the ones the build record writes: live notes heading is "${one(liveParts.head || '(none)')}", not "# ${wantV2}"`
					: norm(liveParts.rest) !== norm(wantParts.rest) ? `the live notes are not the ones the build record writes: publish what node scripts/build-record.mjs release docs/builds/${ver}.json writes` : null)
				: !wantV1Ok ? `the build record's notes heading "${one(wantParts.head)}" is not a valid release heading`
				: !brand ? `the release title is "${one(rel.name)}", not "${titles[0]}" or "${titles[1]}"`
					: (wantParts.head !== null || liveParts.head !== null) && liveParts.head !== `# ${brand} v${ver}` ? `the live notes are not the ones the build record writes: live notes heading is "${one(liveParts.head || '(none)')}", not "# ${brand} v${ver}" (the title says ${brand})`
					: norm(liveParts.rest) !== norm(wantParts.rest) ? `the live notes are not the ones the build record writes: publish what node scripts/build-record.mjs release docs/builds/${ver}.json writes` : null)));
	}

	const where = installed || project;
	const st = state(where);
	step('state check', !st ? `no state check ran: ${where} has no .claude/state.mjs` : st.status !== 0 ? `the state check fails: ${st.stdout || st.stderr}` : null);

	let copyOnTag = false;
	if (copy) {
		const head = g(copy, 'rev-parse', '--verify', '-q', 'HEAD').stdout.trim();
		copyOnTag = Boolean(atTag && head === atTag.sha && !g(copy, 'status', '--porcelain').stdout.trim());
		step(`release copy on ${tag}`, !atTag ? (big.has(`refs/tags/${tag}`) ? TOO_BIG : `no tag ${tag} on GitHub to compare`) : head !== atTag.sha ? `the release copy is not on ${tag} (HEAD ${head.slice(0, 12) || 'unreadable'})` : null);
	}
	if (installed) {
		let v = null;
		try { v = JSON.parse(fs.readFileSync(path.join(installed, '.kit', 'kit-version.json'), 'utf8')).version; } catch { /* named below */ }
		const want = tag.replace(/^v/, '');
		step(`installed kit ${want}`, v === want ? null : `the installed kit in ${installed} is ${v ? one(v) : 'not stamped'}, not ${want}`);
	}
	// K179 (build 23b): the published plugin is pinned to the tag, so the build it holds must record the tag's own commit.
	if (plugin) {
		let rec = null;
		try { rec = JSON.parse(fs.readFileSync(path.join(plugin, 'kit-build.json'), 'utf8')); } catch { /* named below */ }
		step(`plugin build pinned to ${tag}`, !rec ? `${plugin} has no readable kit-build.json (node scripts/kit.mjs build plugin writes it)`
			: rec.tag !== tag ? `the plugin build records ${one(rec.tag)}, not ${tag}`
				: !atTag ? (big.has(`refs/tags/${tag}`) ? TOO_BIG : `no tag ${tag} on GitHub to compare`)
					: rec.commit !== atTag.sha ? `the plugin build records commit ${one(rec.commit).slice(0, 12)}, not ${tag}'s ${atTag.sha.slice(0, 12)}: rebuild it from the release copy` : null);
		// K338 (build 25): with the sha the owner gave, the plugin repo's own tag must hold it. Its call names no repo flag, so the
			// kit repo is never read for it, and a plugin flag alone makes no call to the plugin repo.
			if (plugin && sha) {
				const pluginRepo = pluginRepoOf(project);
				const name = pluginRepo || 'the plugin repo';
				let got = null;
				if (pluginRepo) {
					const resp = gh(['api', `repos/${pluginRepo}/commits/refs/tags/${tag}`]);
					try { got = resp && resp.status === 0 ? JSON.parse(resp.stdout).sha : null; } catch { got = null; }
				}
				step(`${name} tag ${tag} holds sha ${String(sha).slice(0, 12)}`, !pluginRepo ? 'kit.config.json is unreadable, or its pluginRepo is not owner/name'
					: got === sha ? null
						: got ? `${name} tag ${tag} is at ${String(got).slice(0, 12)}, not sha ${String(sha).slice(0, 12)}`
							: `${name} tag ${tag} could not be read from GitHub`);
			}
			// The build 23b sweep: the record is two fields; the files are held to a build of the release copy, manifest for
		// manifest (the manifest hashes every file a hook loads).
		// The commit security review: the copy's own build script runs only when the copy is the tag, with nothing changed.
		if (copy && !copyOnTag) step('plugin files match a build of the release copy', 'the release copy is not the clean tag, so it was not built');
		else if (copy) {
			const out = path.join(kitTemp.makeTemp('kit-rc-plugin-'), 'kit');
			let why = null;
			try {
				const r = buildPlugin(copy, out);
				const read = (d) => JSON.parse(fs.readFileSync(path.join(d, 'guard-manifest.json'), 'utf8')).files || {};
				if (!r || r.status !== 0) why = `the release copy did not build (${one(r && (r.stderr || r.stdout) || 'no answer')})`;
				else {
					const want = read(out), got = read(plugin);
					const diff = [...new Set([...Object.keys(want), ...Object.keys(got)])].filter((k) => want[k] !== got[k]).sort();
					if (diff.length) why = `${diff.length} file(s) differ (${diff.slice(0, 5).join(', ')}): rebuild the plugin from the release copy`;
				}
			} catch (e) { why = `the manifests could not be read (${one(e.message)})`; } finally { kitTemp.removeTemp(path.dirname(out)); }
			step('plugin files match a build of the release copy', why);
		}
	}
	// J1 (build 11): one number the result file recorded is run again before the item moves; a re-run that differs
	// stops it. The line: "Re-run: <what>: recorded <n>, re-run <n>".
	if (result) {
		let text = null;
		try { text = fs.readFileSync(result, 'utf8'); } catch { /* named below */ }
		const m = text && text.match(/Re-run:\**\s*(.+?):\s*recorded\s+([\d,.]+),\s*re-run\s+([\d,.]+)/i);
		const num = (s) => Number(String(s).replace(/,/g, ''));
		step('re-run of a recorded number', text === null ? `${result} cannot be read`
			: !m ? `${result} has no "Re-run:" line (Re-run: <what>: recorded <n>, re-run <n>)`
				: num(m[2]) !== num(m[3]) ? `${one(m[1])} recorded ${m[2]}, but the re-run gave ${m[3]}: the item does not move` : null);
	}
	// K260: the step 6 result counts only as the workbench's HEAD holds it; historical workbench folders use undotted tags (v1570) while newer specs use dotted tags (v1.57.0).
	if (workbench) {
		const flatTag = String(tag).replace(/\./g, '');
		const rels = [...new Set([`results/${flatTag}-step6/RESULT.md`, `results/${tag}-step6/RESULT.md`])];
		const tagRe = new RegExp(`(?:^|[^0-9A-Za-z._-])${String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9A-Za-z_-]|\\.[0-9A-Za-z_-])`);
		let unnamed = null;
		const found = rels.some((rel) => {
			if (g(workbench, 'cat-file', '-t', `HEAD:./${rel}`).stdout.trim() !== 'blob') return false;
			if (!(Number(g(workbench, 'cat-file', '-s', `HEAD:./${rel}`).stdout.trim()) > 0)) return false;
			// The undotted folder is not one-to-one with a tag (v1.10.0 and v11.0.0 both flatten to v1100), so its body must name the exact tag.
			const ok = rel === `results/${tag}-step6/RESULT.md` || tagRe.test(g(workbench, 'cat-file', '-p', `HEAD:./${rel}`).stdout);
			if (!ok && !unnamed) unnamed = rel;
			return ok;
		});
		// K544: a committed result that does not name the tag is a different fault from one that is not committed.
		step(`workbench step 6 result for ${tag}`, found ? null : unnamed ? `${unnamed} is committed in ${workbench} but does not name the tag ${tag}` : `${rels.join(' or ')} is not committed in ${workbench}`);
	}
	// Post-ship cutover manifest parity (>= 2.3.0; <= 2.2.x grandfathered). Code-constant shadow mode records without exit 2.
	// A tripped rollback latch (read from the project's git folder, never a --copy clone) forces shadow mode.
	const latchTripped = semverAtLeast(ver, [2, 3, 0]) && cutoverLatchState(project).tripped;
	const cutoverMode = latchTripped ? 'shadow' : (deps.cutoverMode || CUTOVER_PARITY_MODE);
	if (latchTripped) log(`CUTOVER rollback latch is tripped (${CUTOVER_LATCH_FILE}): shadow mode forced.`);
	const cutoverRoot = recRoot || copy || project;
	const cutoverFault = cutoverManifestFault(cutoverRoot, ver, g, project);
	let cutoverShadow = null;
	let exitCode = null;
	if (cutoverFault) {
		if (cutoverMode === 'enforce') {
			missing.push(`cutover manifest: ${one(cutoverFault)}`);
			log(`CUTOVER FAULT (${ver}): ${one(cutoverFault)}`);
			exitCode = 2;
		} else {
			cutoverShadow = cutoverFault;
			log(`SHADOW cutover manifest (${ver}): ${one(cutoverFault)}`);
		}
	}
	// K523: the row names which steps ran. The kit's own repo (any case of the slug) is full only when all 12 steps ran; any other repo is full.
	const kitSteps = steps - (workbench ? 1 : 0) - (c7Req ? 1 : 0);
	const full = KIT_REPOS.has(slug.toLowerCase()) ? kitSteps === 12 : true;
	if (!missing.length && full) {
		log(`RELEASE COMPLETE: every step of ${tag} is done.`);
	} else if (!missing.length) {
		log(`PARTIAL RELEASE CHECK (${kitSteps}/12 steps): not complete; run all 12 steps for ${slug.toLowerCase()}.`);
	} else {
		log(`MISSING ${missing.length} step(s): the release is not done, and the closeout does not call it done.`);
	}
	// The build 20 sweep: a text file anyone can write is no proof, so a complete check is also written to a log in the
	// project's git folder, which no tool writes (owner-proof.cjs), and a row is marked done only with it.
	if (!missing.length) {
		(deps.record || recordComplete)(installed || project, tag, { repo: slug, steps, copy, installed, result, record: recRoot, plugin, pluginSha: plugin && sha, full, sha: atTag && atTag.sha, ciRunId: c7Run }, { injected: Boolean(deps.gh || deps.git), keyFile: deps.keyFile, allowTempBootstrap: deps.allowTempBootstrap === true });
	}
	const out = { ok: missing.length === 0 && full, missing, full };
	if (cutoverShadow) out.cutoverShadow = cutoverShadow;
	if (exitCode !== null) out.exitCode = exitCode;
	return out;
}

/** The arguments, or a reason they are not usable: a flag with no value, or one the check does not know, is refused. */
export function argsOf(argv) {
	const o = { tag: argv[0] };
	const FLAGS = ['--pr', '--repo', '--copy', '--installed', '--result', '--plugin', '--sha', '--workbench'];
	for (let i = 1; i < argv.length; i++) {
		if (argv[i] === '--release-notes') { o.releaseNotes = true; continue; }
		if (!FLAGS.includes(argv[i])) return { why: `unknown argument ${one(argv[i])}` };
		const v = argv[i + 1];
		if (v === undefined || v.startsWith('--')) return { why: `${argv[i]} needs a value` };
		o[argv[i].slice(2)] = v;
		i++;
	}
	if (!o.tag || o.tag.startsWith('--') || !o.pr) return { why: 'a tag and --pr are needed' };
	return o;
}

if (isMain(import.meta.url, process.argv[1])) {
	const o = argsOf(process.argv.slice(2));
	if (o.why) {
		process.stdout.write(`${o.why}\nusage: node .claude/release-check.mjs <tag> --pr <n> [--repo <owner/name>] [--copy <release copy>] [--installed <project>] [--result <RESULT.md>] [--plugin <plugin build>] [--workbench <dir>]\n`);
		process.exitCode = 2;
	} else if (!o.workbench && KIT_REPOS.has(String(o.repo || repoOf(git(process.cwd(), 'remote', 'get-url', 'origin').stdout)).toLowerCase())) {
		const flatTag = one(o.tag).replace(/\./g, '');
		const both = flatTag === one(o.tag) ? `results/${flatTag}-step6/RESULT.md` : `results/${flatTag}-step6/RESULT.md (or results/${one(o.tag)}-step6/RESULT.md)`;
		process.stdout.write(`MISSING --workbench <dir>: a kit release is checked with the workbench that holds ${both}.\n`);
		process.exitCode = 1;
	} else {
		const r = releaseCheck({ tag: o.tag, pr: o.pr, repo: o.repo, project: process.cwd(), copy: o.copy && path.resolve(o.copy), installed: o.installed && path.resolve(o.installed), result: o.result && path.resolve(o.result), plugin: o.plugin && path.resolve(o.plugin), sha: o.sha, workbench: o.workbench && path.resolve(o.workbench), releaseNotes: o.releaseNotes === true });
		process.exitCode = r.exitCode !== undefined ? r.exitCode : (r.ok ? 0 : 1);
	}
}
