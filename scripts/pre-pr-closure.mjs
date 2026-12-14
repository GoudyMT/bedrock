#!/usr/bin/env node
// The pre-PR closure check (U6, Speed & Flow 2.2.0): what a PR must have closed before it opens. Every file the
// installer names exists inside the repo; every artifact has a producer, a consumer and a fence entry; the closeout is
// for this head; every claim holds a red command's receipt.
//
// Usage (from the repo):
//   node scripts/pre-pr-closure.mjs [--input <closure.json>] [--json]
//   <closure.json>: { artifacts?, closeout?, headSha?, receipts? }; a check whose input is absent is not asked.
// Exit 0 closed, 1 a finding, 2 could not run.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMain } from '../project/.claude/cli.mjs';

// The kit's own installer, and the name a test repo gives its one.
const INSTALLERS = ['scripts/kit.mjs', 'scripts/install.mjs'];
// A quoted path under a shipped folder, or one that climbs out of the repo.
const INSTALL_REF = /(['"])((?:\.\.[\\/]|(?:project|user|scripts)\/)[A-Za-z0-9_.\\/ -]*[A-Za-z0-9_-]\.[A-Za-z0-9]+)\1/g;

const verdict = (findings) => ({ ok: findings.length === 0, findings });

const textOf = (file) => {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return null;
	}
};

const inside = (root, rel) => {
	const r = path.relative(root, path.resolve(root, rel));
	return r !== '' && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r);
};

/**
 * Every file the installer names is in the repo.
 *
 * Args:
 *     opts: { repoDir }
 *
 * Returns:
 *     { ok, findings }; a repo with no installer is a finding, never a vacuous pass.
 */
export function checkInstallClosure({ repoDir }) {
	const findings = [];
	let read = 0;
	for (const installer of INSTALLERS) {
		const text = textOf(path.join(repoDir, installer));
		if (text === null) continue;
		read++;
		for (const m of text.matchAll(INSTALL_REF)) {
			const rel = m[2];
			// A module's own relative import is not an install target.
			const lineStart = text.lastIndexOf('\n', m.index) + 1;
			if (/\b(?:import|from|require)\b[^\n]*$/.test(text.slice(lineStart, m.index))) continue;
			if (!inside(repoDir, rel)) findings.push(`${installer}: ${rel} leaves the repo`);
			else if (!fs.existsSync(path.join(repoDir, rel))) findings.push(`${installer}: ${rel} is missing`);
		}
	}
	if (!read) findings.push(`install closure: no installer to read (${INSTALLERS.join(' or ')})`);
	return verdict(findings);
}

/**
 * Every artifact is written by someone, read by someone and listed in its fence file.
 *
 * Args:
 *     opts: { repoDir, artifacts: [{ name, producers, consumers, fence }] }
 *
 * Returns:
 *     { ok, findings }
 */
export function checkProducerConsumer({ repoDir, artifacts = [] }) {
	const findings = [];
	for (const a of artifacts) {
		const name = a && a.name;
		if (!name) {
			findings.push('an artifact has no name');
			continue;
		}
		for (const [role, files] of [['producer', a.producers], ['consumer', a.consumers]]) {
			const list = Array.isArray(files) ? files : [];
			if (!list.length) findings.push(`${name}: no ${role}`);
			for (const rel of list) {
				const text = inside(repoDir, rel) ? textOf(path.join(repoDir, rel)) : null;
				if (text === null) findings.push(`${name}: ${role} ${rel} cannot be read`);
			}
		}
		const fence = a.fence && inside(repoDir, a.fence) ? textOf(path.join(repoDir, a.fence)) : null;
		let listed = false;
		try {
			const parsed = JSON.parse(fence);
			listed = Array.isArray(parsed?.artifacts) && parsed.artifacts.includes(name);
		} catch {
			listed = false;
		}
		if (!listed) findings.push(`${name}: not listed in the fence file ${a.fence || '(none named)'}`);
	}
	return verdict(findings);
}

/**
 * The closeout names the exact head.
 *
 * Args:
 *     opts: { closeout: { head }, headSha }
 *
 * Returns:
 *     { ok, findings }
 */
export function checkCloseoutHead({ closeout, headSha }) {
	if (!headSha) return verdict(['closeout: no head commit to compare with']);
	if (!closeout || !closeout.head) return verdict(['closeout: it names no head commit']);
	if (closeout.head !== headSha) return verdict([`closeout: written for ${String(closeout.head).slice(0, 12)}, the head is ${String(headSha).slice(0, 12)}`]);
	return verdict([]);
}

/**
 * Every claim holds at least one command that ran red (a whole, non-zero exit code).
 *
 * Args:
 *     receipts: [{ claim, commands: [{ command, exitCode }] }]
 *
 * Returns:
 *     { ok, findings }
 */
export function verifyClaimReceipts(receipts) {
	if (!Array.isArray(receipts) || receipts.length === 0) return verdict(['receipts: no claim holds a receipt']);
	const findings = [];
	for (const r of receipts) {
		const commands = Array.isArray(r?.commands) ? r.commands : [];
		const red = commands.some((c) => c && c.command && Number.isInteger(c.exitCode) && c.exitCode !== 0);
		if (!red) findings.push(`receipts: claim ${r?.claim ?? '(unnamed)'} has no red command with a whole exit code`);
	}
	return verdict(findings);
}

/**
 * All four checks, every finding together.
 *
 * Args:
 *     opts: { repoDir, artifacts, closeout, headSha, receipts }
 *
 * Returns:
 *     { ok, findings }
 */
export function runClosureCheck({ repoDir, artifacts, closeout, headSha, receipts }) {
	return verdict([
		...checkInstallClosure({ repoDir }).findings,
		...checkProducerConsumer({ repoDir, artifacts }).findings,
		...checkCloseoutHead({ closeout, headSha }).findings,
		...verifyClaimReceipts(receipts).findings,
	]);
}

function main(argv) {
	const git = (...a) => spawnSync('git', ['--no-optional-locks', '-C', process.cwd(), '-c', 'core.fsmonitor=false', ...a], { cwd: path.dirname(process.execPath), encoding: 'utf8', timeout: 60000 });
	const top = git('rev-parse', '--show-toplevel');
	if (top.status !== 0) {
		console.error('pre-pr-closure could not run: not in a git checkout');
		return 2;
	}
	const repoDir = path.resolve(top.stdout.trim());
	let input = {};
	const at = argv.indexOf('--input');
	if (at >= 0) {
		try {
			input = JSON.parse(fs.readFileSync(path.resolve(argv[at + 1] || ''), 'utf8'));
		} catch (e) {
			console.error(`pre-pr-closure could not run: the input file cannot be read: ${e.message}`);
			return 2;
		}
	}
	const findings = [...checkInstallClosure({ repoDir }).findings];
	if (input.artifacts) findings.push(...checkProducerConsumer({ repoDir, artifacts: input.artifacts }).findings);
	if (input.closeout !== undefined) {
		const head = git('rev-parse', 'HEAD');
		findings.push(...checkCloseoutHead({ closeout: input.closeout, headSha: input.headSha || (head.status === 0 ? head.stdout.trim() : '') }).findings);
	}
	if (input.receipts !== undefined) findings.push(...verifyClaimReceipts(input.receipts).findings);
	const out = verdict(findings);
	if (argv.includes('--json')) console.log(JSON.stringify(out));
	else {
		for (const f of findings) console.log(`FAIL  ${f}`);
		console.log(`pre-pr-closure: ${out.ok ? 'pass' : 'FAIL'}`);
	}
	return out.ok ? 0 : 1;
}

if (isMain(import.meta.url, process.argv[1])) process.exitCode = main(process.argv.slice(2));
