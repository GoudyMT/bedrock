#!/usr/bin/env node
// scripts/release-tag-verify.mjs: shared RETRO-G7 release-tag parity verifier (Intake #196 Inc 0).
// Runs BOTH on release tag push (.github/workflows/release-tag-install.yml) AND on PR / main push
// (.github/workflows/ci.yml) whenever VERSION, release-tag-install.yml, scripts/build-record.mjs,
// scripts/release-tag-verify.mjs, or docs/untagged-allowlist.json changes.
//
// Usage:
//   node scripts/release-tag-verify.mjs --mode tag --tag v2.4.5 [--check-tag-head] [--root <dir>]
//   node scripts/release-tag-verify.mjs --mode pr --base <ref> [--head <ref>] [--always] [--root <dir>]
//   node scripts/release-tag-verify.mjs --mode push --before <sha> [--head <ref>] [--always] [--root <dir>]
// Exit: 0 clean/skipped, 1 parity fault, 2 bad usage.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tagParity } from './build-record.mjs';

export const WATCHED_PATHS = Object.freeze([
	'VERSION',
	'.github/workflows/release-tag-install.yml',
	'scripts/build-record.mjs',
	'scripts/release-tag-verify.mjs',
	'docs/untagged-allowlist.json',
]);

const ZERO_SHA = '0000000000000000000000000000000000000000';
const USAGE = 'usage: node scripts/release-tag-verify.mjs --mode <tag|pr|push> [--tag <vX.Y.Z>] [--base <ref>] [--before <sha>] [--head <ref>] [--check-tag-head] [--always] [--root <dir>]';

function git(root, args) {
	return spawnSync('git', ['--no-replace-objects', ...args], {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	});
}

export function parseArgs(args) {
	const opts = {
		mode: '',
		tag: '',
		base: '',
		before: '',
		head: 'HEAD',
		checkTagHead: false,
		always: false,
		root: process.env.KIT_RECORD_ROOT ? path.resolve(process.env.KIT_RECORD_ROOT) : process.cwd(),
	};
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		if (flag === '--check-tag-head') { opts.checkTagHead = true; continue; }
		if (flag === '--always') { opts.always = true; continue; }
		const val = args[i + 1];
		if (val === undefined || val === '' || val.startsWith('--')) throw new Error(USAGE);
		if (flag === '--mode') opts.mode = val;
		else if (flag === '--tag') opts.tag = val;
		else if (flag === '--base') opts.base = val;
		else if (flag === '--before') opts.before = val;
		else if (flag === '--head') opts.head = val;
		else if (flag === '--root') opts.root = path.resolve(val);
		else throw new Error(USAGE);
		i++;
	}
	if (!['tag', 'pr', 'push'].includes(opts.mode)) throw new Error(USAGE);
	if (opts.mode === 'tag' && !opts.tag) throw new Error('release-tag-verify: --tag is required in --mode tag');
	if (opts.mode === 'pr' && !opts.base) throw new Error('release-tag-verify: --base is required in --mode pr');
	return opts;
}

function readVersionAt(root, ref) {
	const r = git(root, ['show', '--end-of-options', `${ref}:VERSION`]);
	return r.status === 0 ? r.stdout.trim() : null;
}

function readWorkingVersion(root) {
	try { return fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { return null; }
}

function changedWatchedFiles(root, baseRef, headRef) {
	const r = git(root, ['diff', '--name-only', baseRef, headRef, '--', ...WATCHED_PATHS]);
	if (r.status !== 0) return null;
	return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Verify RETRO-G7 release tag parity in tag, pr, or push mode.
 * Returns { ok, skipped, faults, message }.
 */
export function verifyReleaseTag(opts) {
	const root = opts.root;
	const faults = [];

	if (opts.mode === 'tag') {
		const tag = opts.tag;
		const tagVer = tag.startsWith('v') ? tag.slice(1) : tag;
		const fileVer = readWorkingVersion(root);
		if (!fileVer) {
			faults.push('RETRO-G7 FAIL: VERSION file is missing or unreadable');
		} else if (tagVer !== fileVer) {
			faults.push(`RETRO-G7 FAIL: tag ${tag} does not match VERSION=${fileVer}`);
		}

		const headShaRes = git(root, ['rev-parse', '--verify', '--quiet', `${opts.head}^{commit}`]);
		const headSha = headShaRes.status === 0 ? headShaRes.stdout.trim() : '';
		if (!headSha) {
			faults.push(`RETRO-G7 FAIL: cannot resolve ${opts.head}`);
		} else {
			// Verify a first-parent VERSION bump commit exists and actually bumped VERSION
			// (allows tagging either the bump commit itself or a 0-bump hotfix descendant, matching tagParity).
			const lastTouch = git(root, ['log', '--first-parent', '-1', '--format=%H', opts.head, '--', 'VERSION']);
			const touchSha = lastTouch.status === 0 ? lastTouch.stdout.trim() : '';
			if (!touchSha) {
				faults.push(`RETRO-G7 FAIL: tag ${tag} sits on ${headSha.slice(0, 12)}, but first-parent VERSION bump is missing`);
			} else {
				// Verify parent of the first-parent VERSION touch commit differs (guarded for root commit).
				const parentShaRes = git(root, ['rev-parse', '--verify', '--quiet', `${touchSha}~1^{commit}`]);
				if (parentShaRes.status === 0 && fileVer) {
					const prevVer = readVersionAt(root, parentShaRes.stdout.trim());
					if (prevVer === fileVer) {
						faults.push(`RETRO-G7 FAIL: first-parent VERSION commit ${touchSha.slice(0, 12)} did not bump VERSION (parent is already ${prevVer})`);
					}
				}
			}
			if (opts.checkTagHead) {
				const tagShaRes = git(root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
				const tagSha = tagShaRes.status === 0 ? tagShaRes.stdout.trim() : '';
				if (!tagSha || tagSha !== headSha) {
					faults.push(`RETRO-G7 FAIL: refs/tags/${tag} (${tagSha ? tagSha.slice(0, 12) : 'missing'}) does not match HEAD (${headSha.slice(0, 12)})`);
				}
			}
		}

		const parity = tagParity(root, { base: opts.head, head: opts.head });
		if (!parity.ok) faults.push(...parity.faults);
		return {
			ok: faults.length === 0,
			skipped: false,
			faults,
			message: faults.length === 0 ? `release-tag-verify (tag ${tag}): clean` : '',
		};
	}

	if (opts.mode === 'pr') {
		const changed = changedWatchedFiles(root, opts.base, opts.head);
		if (changed === null) {
			return { ok: false, skipped: false, faults: [`release-tag-verify: cannot diff ${opts.base}..${opts.head}`], message: '' };
		}
		if (!opts.always && !changed.includes('VERSION')) {
			return {
				ok: true,
				skipped: true,
				faults: [],
				message: 'tag-parity: VERSION unchanged on routine PR (enforced on release tags in release-tag-install.yml)',
			};
		}
		const parity = tagParity(root, { base: opts.base, head: opts.head });
		if (!parity.ok) faults.push(...parity.faults);
		return {
			ok: faults.length === 0,
			skipped: false,
			faults,
			message: faults.length === 0 ? `release-tag-verify (pr; touched ${changed.join(', ') || 'always'}): clean` : '',
		};
	}

	// push mode: uses github.event.before (guarded for root/zero commit).
	const before = String(opts.before || '').trim();
	const hasValidBefore = before && before !== ZERO_SHA && git(root, ['rev-parse', '--verify', '--quiet', `${before}^{commit}`]).status === 0;
	if (!hasValidBefore) {
		const parity = tagParity(root, { base: opts.head, head: opts.head });
		return {
			ok: parity.ok,
			skipped: false,
			faults: parity.faults,
			message: parity.ok ? 'release-tag-verify (push root commit): clean' : '',
		};
	}
	const changed = changedWatchedFiles(root, before, opts.head);
	if (changed === null) {
		return { ok: false, skipped: false, faults: [`release-tag-verify: cannot diff ${before}..${opts.head}`], message: '' };
	}
	if (!opts.always && !changed.includes('VERSION')) {
		return {
			ok: true,
			skipped: true,
			faults: [],
			message: 'tag-parity: VERSION unchanged on push (enforced on release tags in release-tag-install.yml)',
		};
	}
	const parity = tagParity(root, { base: before, head: opts.head });
	if (!parity.ok) faults.push(...parity.faults);
	return {
		ok: faults.length === 0,
		skipped: false,
		faults,
		message: faults.length === 0 ? `release-tag-verify (push; touched ${changed.join(', ') || 'always'}): clean` : '',
	};
}

export function main(args) {
	let opts;
	try {
		opts = parseArgs(args);
	} catch (err) {
		process.stderr.write(`${err.message}\n`);
		return 2;
	}
	const r = verifyReleaseTag(opts);
	if (!r.ok) {
		for (const f of r.faults) process.stderr.write(`${f}\n`);
		return 1;
	}
	process.stdout.write(`${r.message}\n`);
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
