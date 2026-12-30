#!/usr/bin/env node
// What a PR's test job runs (T15, the owner's pick 2026-11-12: "Only what it touches"): the tests the change reaches,
// by the coverage map main's last push made, or the whole suite when the selection cannot be trusted. The security
// tests and the guard proofs run on every PR whatever this says; the whole suite runs on every push to main and
// before every release.
//   node scripts/pr-scope.mjs <base>     prints "scope=changed" or "scope=full", and "why=<reason>" (GITHUB_OUTPUT lines)
// The whole suite, when: no map for the base commit; a deleted file; or a change to what the selection itself rests
// on or what every test reads (the workflows, the runner, the harness, the map tracer, a package file, the kit config,
// git attributes). The kit teaches the same rule for a commit hook (rule:ci-gate).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// The map itself too: one a PR commits would choose what that PR runs (the security review of this build).
// A .gitattributes in any folder: one can make git show that folder's files as binary, with no line numbers to select by
// (the build 14 sweep).
export const RISKY = /^(\.github\/|tests\/\.map\.json$|scripts\/test-run\.mjs$|scripts\/pr-scope\.mjs$|scripts\/ci-map-resolve\.mjs$|scripts\/ci-install-check\.mjs$|tests\/harness\.mjs$|tests\/map-trace\.cjs$|package(-lock)?\.json$|kit\.config\.json$|project\/\.claude\/kit-temp\.cjs$|project\/\.claude\/guard-outward-check\.cjs$|project\/\.claude\/guard-delete-check\.cjs$)|(^|\/)\.gitattributes$/;
export const TEST_RE = /^tests\/.*\.test\.mjs$/;

/** C5b: classify a changed path as CODE or TEST; RISKY paths always classify as CODE before TEST_RE runs. */
export function classifyFile(file) {
	const rel = String(file || '').replace(/\\/g, '/');
	if (RISKY.test(rel)) return 'CODE';
	if (TEST_RE.test(rel)) return 'TEST';
	return 'CODE';
}

export function scope(root, base) {
	const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
	const sha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).stdout.trim();
	if (!/^[0-9a-f]{40,64}$/.test(sha)) return { scope: 'full', why: `the base ${base} is not a commit` };
	let map = null;
	try { map = JSON.parse(fs.readFileSync(path.join(root, 'tests', '.map.json'), 'utf8')); } catch { /* none */ }
	if (!map || map.sha !== sha) return { scope: 'full', why: `no coverage map for the base commit ${sha.slice(0, 9)}` };
	const diff = git('diff', '--name-status', '--no-renames', `${sha}...HEAD`);
	if (diff.status !== 0) return { scope: 'full', why: 'the change could not be read' };
	for (const [status, file] of diff.stdout.split('\n').filter(Boolean).map((l) => l.split('\t'))) {
		if (status === 'D') return { scope: 'full', why: `${file} is deleted` };
		if (RISKY.test(file)) return { scope: 'full', why: `${file} changed, and every test rests on it` };
	}
	return { scope: 'changed', why: 'the tests the change reaches, by the map' };
}

// Derived from scripts/kit.mjs RELEASE_PATHS plus explicit non-install exemptions (recall*.mjs, agy-ro-settings.json):
// a PR that touches nothing inside RELEASE_PATHS (e.g. CI workflows, tests, docs) skips the install check and VERSION
// bump ceremony, while any change to RELEASE_PATHS (or unreadable diff) fails closed (K8).
export const RELEASE_PATHS = Object.freeze(['user', 'project', 'memory', 'scripts', 'VERSION', 'kit.config.json']);
export const INSTALL_EXEMPT = /^(scripts\/recall[^/]*\.mjs$|scripts\/agy-ro-settings\.json$)/;
export const INSTALL_SAFE = /^(?:scripts\/recall[^/]*\.mjs$|scripts\/agy-ro-settings\.json$|(?!(?:user|project|memory|scripts)\/|(?:VERSION|kit\.config\.json)$).+)/;

/** True when a path belongs to the install surface (RELEASE_PATHS minus INSTALL_EXEMPT). */
export function touchesInstallSurface(file) {
	const rel = String(file || '').replace(/\\/g, '/');
	return !INSTALL_SAFE.test(rel);
}

/** Whether a PR owes the install check: true unless every changed file is in INSTALL_SAFE, or the diff is unreadable. */
export function installLane(root, base) {
	const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
	const sha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).stdout.trim();
	if (!/^[0-9a-f]{40,64}$/.test(sha)) return true;
	// -z: names come out raw, never quoted; --no-renames: a rename is both its old and its new name.
	const diff = git('diff', '-z', '--name-only', '--no-renames', `${sha}...HEAD`);
	if (diff.status !== 0) return true;
	return diff.stdout.split('\0').filter(Boolean).some((f) => !INSTALL_SAFE.test(f));
}

export const TIER0_SECURITY_RE = /^(\.github\/workflows\/|\.githooks\/|user\/kit-hooks\/[^/]+\.cjs$|project\/\.claude\/[^/]+\.cjs$|user\/kit-tools\/audits\/|user\/kit-hooks\/holds\.json$|user\/kit-tools\/agent-markers\.json$|scripts\/(security-contract-verify|spawn-check|test-check)\.mjs$|project\/\.claude\/secret-shapes\.mjs$|user\/kit-tools\/safe-spawn\.cjs$)/;
const DOCS_OR_TEST_RE = /^(docs\/|tests\/|README\.md$|CHANGELOG\.md$)/;

/** U4 3-Lane Risk Classifier (small | medium | large), decoupled from installLane. */
export function classifyLane(root, base) {
	const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
	const sha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).stdout.trim();
	if (!/^[0-9a-f]{40,64}$/.test(sha)) return { lane: 'large', codeFiles: 0, why: `base ${base} is not a commit` };
	const diff = git('diff', '-z', '--name-only', '--no-renames', `${sha}...HEAD`);
	if (diff.status !== 0) return { lane: 'large', codeFiles: 0, why: 'the change could not be read' };
	const files = diff.stdout.split('\0').filter(Boolean).map((f) => f.replace(/\\/g, '/'));
	if (files.includes('VERSION')) return { lane: 'large', codeFiles: files.length, why: 'VERSION changed' };
	const secFile = files.find((f) => TIER0_SECURITY_RE.test(f));
	if (secFile) return { lane: 'large', codeFiles: files.length, why: `Tier-0 security surface touched (${secFile})` };
	const codeFiles = files.filter((f) => !DOCS_OR_TEST_RE.test(f)).length;
	if (codeFiles > 25) return { lane: 'large', codeFiles, why: `${codeFiles} changed code files (>25)` };
	if (codeFiles >= 4) return { lane: 'medium', codeFiles, why: `${codeFiles} changed code files (4-25)` };
	return { lane: 'small', codeFiles, why: `${codeFiles} changed code files (<=3)` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	if (process.argv[2] === '--install') {
		process.stdout.write(`install=${process.argv[3] ? installLane(process.cwd(), process.argv[3]) : true}\n`);
	} else if (process.argv[2] === '--lane') {
		const base = process.argv[3];
		const r = base ? classifyLane(process.cwd(), base) : { lane: 'large', why: 'no base given' };
		process.stdout.write(`lane=${r.lane}\nwhy=${r.why}\n`);
	} else {
		const base = process.argv[2];
		const r = base ? scope(process.cwd(), base) : { scope: 'full', why: 'no base given' };
		process.stdout.write(`scope=${r.scope}\nwhy=${r.why}\n`);
	}
}
