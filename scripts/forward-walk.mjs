#!/usr/bin/env node
// scripts/forward-walk.mjs: <5s all-size PR -> push/main -> tag(v*) forward-walk verifier (Intake #196 Inc 0).
// Zero size exemptions: runs on 1-line hotfixes (including C7 HOTFIX_MAX_FILES escapes) through 200-file builds.
// Shadow-mode hard-block until 10-run soak (shadow-intake-196-ci-parity-forward-walk, rollbackLatchPath: null).
//
// Usage:
//   node scripts/forward-walk.mjs [--base <sha>] [--head <ref>] [--root <dir>] [--mode <shadow|enforce>]
//                                 [--surface <cli|hook>] [--check-main-health] [--repo <owner/repo>]
//                                 [--pr <num>] [--shadow-log <path>] [--json]
// Exit codes:
//   0 : clean OR shadow-mode warning recorded
//   1 : enforce-mode walk fault (emits sb.v1 springboard within 250 B CLI / 128 B hook)
//   2 : bad arguments
//   3 : INFRA (GitHub API 5xx / network failure when checking live main health)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { formatSpringboard } from '../user/kit-tools/springboard-core.mjs';

export const SHADOW_ID = 'shadow-intake-196-ci-parity-forward-walk';
export const SHADOW_REL_PATH = `shadow/${SHADOW_ID}.jsonl`;
export const ROLLBACK_LATCH_PATH = null;
export const SHADOW_MAX_BYTES = 400;
export const EXIT_INFRA = 3;

const INFRA_RE = /\b(500|502|503|504|429)\b|HTTP\s+5\d\d|Bad Gateway|Service Unavailable|Gateway Timeout|rate limit|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up/i;
const USAGE = 'usage: node scripts/forward-walk.mjs [--base <sha>] [--head <ref>] [--root <dir>] [--mode <shadow|enforce>] [--surface <cli|hook>] [--check-main-health] [--repo <owner/repo>] [--pr <num>] [--shadow-log <path>] [--json]';

export function parseArgs(args) {
	const opts = {
		base: '',
		head: 'HEAD',
		root: process.cwd(),
		mode: 'shadow',
		surface: 'cli',
		checkMainHealth: false,
		repo: process.env.REPO || process.env.GITHUB_REPOSITORY || '',
		pr: '',
		shadowLog: '',
		json: false,
	};
	for (let i = 0; i < args.length; i++) {
		const f = args[i];
		if (f === '--check-main-health') { opts.checkMainHealth = true; continue; }
		if (f === '--json') { opts.json = true; continue; }
		const v = args[i + 1];
		if (v === undefined || v === '' || v.startsWith('--')) throw new Error(USAGE);
		if (f === '--base') opts.base = v;
		else if (f === '--head') opts.head = v;
		else if (f === '--root') opts.root = path.resolve(v);
		else if (f === '--mode') opts.mode = v;
		else if (f === '--surface') opts.surface = v;
		else if (f === '--repo') opts.repo = v;
		else if (f === '--pr') opts.pr = v;
		else if (f === '--shadow-log') opts.shadowLog = path.resolve(v);
		else throw new Error(USAGE);
		i++;
	}
	if (opts.mode !== 'shadow' && opts.mode !== 'enforce') throw new Error(`--mode must be shadow or enforce, got ${opts.mode}`);
	if (opts.surface !== 'cli' && opts.surface !== 'hook') throw new Error(`--surface must be cli or hook, got ${opts.surface}`);
	if (opts.pr && !/^[1-9]\d*$/.test(opts.pr)) throw new Error(`--pr must be a positive integer, got ${opts.pr}`);
	return opts;
}

function defaultExec(cmd, args, cwd) {
	const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 4500, maxBuffer: 8 * 1024 * 1024 });
	return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || (r.error ? r.error.message : '') };
}

export function computeRowSha256(row) {
	const keys = Object.keys(row || {}).filter((k) => k !== 'rowSha256').sort();
	const canon = {};
	for (const k of keys) canon[k] = row[k];
	return crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}

function safeAppendShadowRow(logPath, rowObj) {
	if (!logPath) return { ok: true };
	const dir = path.dirname(logPath);
	try {
		if (fs.existsSync(dir)) {
			const ds = fs.lstatSync(dir);
			if (ds.isSymbolicLink() || !ds.isDirectory()) return { ok: false, fault: `shadow dir is symlink/non-dir: ${dir}` };
		} else {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		if (fs.existsSync(logPath)) {
			const st = fs.lstatSync(logPath);
			if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
				return { ok: false, fault: `shadow log refused (symlink or nlink!=1): ${logPath}` };
			}
		}
		const withHash = { ...rowObj, rowSha256: computeRowSha256(rowObj) };
		const line = JSON.stringify(withHash);
		if (Buffer.byteLength(line, 'utf8') > SHADOW_MAX_BYTES || !/^[\x20-\x7e]+$/.test(line)) {
			return { ok: false, fault: 'shadow row exceeds 400 B or non-ASCII' };
		}
		fs.appendFileSync(logPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
		return { ok: true };
	} catch (e) {
		return { ok: false, fault: `cannot write shadow log: ${e.code || e.message}` };
	}
}

function readText(file) {
	try { return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); } catch { return null; }
}

/** Check whether live main CI is green, or if red, whether this head is a pure revert or head-pinned owner main-fix PR. */
function checkLiveMainHealth(opts, exec) {
	if (!opts.repo) return { ok: true, state: 'skipped', faults: [] };
	const r = exec('gh', ['api', `repos/${opts.repo}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=5`], opts.root);
	if (r.status !== 0) {
		const msg = `${r.stderr}\n${r.stdout}`;
		if (INFRA_RE.test(msg)) return { ok: false, infra: true, state: 'infra', faults: [`main health API INFRA error: ${msg.trim().slice(0, 120)}`] };
		return { ok: false, state: 'error', faults: [`cannot query live main CI health: ${msg.trim().slice(0, 120)}`] };
	}
	let doc;
	try { doc = JSON.parse(r.stdout || '{}'); } catch {
		return { ok: false, infra: true, state: 'infra', faults: ['live main CI health returned non-JSON'] };
	}
	const latest = Array.isArray(doc?.workflow_runs) ? doc.workflow_runs[0] : null;
	if (!latest || latest.conclusion === 'success') return { ok: true, state: 'green', faults: [] };

	// Main is red: allow ONLY pure revert OR head-pinned owner `main-fix` label.
	const subj = exec('git', ['log', '-1', '--format=%s', opts.head], opts.root);
	const isPureRevert = subj.status === 0 && /^Revert\s+"/.test(subj.stdout.trim());
	if (isPureRevert) return { ok: true, state: 'red-revert-allowed', faults: [] };

	if (opts.pr) {
		const prRes = exec('gh', ['api', `repos/${opts.repo}/pulls/${opts.pr}`], opts.root);
		const headRes = exec('git', ['rev-parse', '--verify', '--quiet', `${opts.head}^{commit}`], opts.root);
		const headSha = headRes.status === 0 ? headRes.stdout.trim() : '';
		if (prRes.status === 0 && headSha) {
			try {
				const prDoc = JSON.parse(prRes.stdout || '{}');
				const labels = Array.isArray(prDoc?.labels) ? prDoc.labels.map((l) => l?.name) : [];
				if (labels.includes('main-fix') && prDoc?.head?.sha === headSha) {
					return { ok: true, state: 'red-main-fix-allowed', faults: [] };
				}
			} catch { /* fall through to fault */ }
		}
	}
	return {
		ok: false,
		state: 'red',
		faults: [`live main CI is red (run ${latest.id} ${latest.conclusion}); only a pure revert or head-pinned owner main-fix label may proceed`],
	};
}

/**
 * Run the <5s 3-stage forward-walk check (PR -> push/main -> tag(v*)) with zero size exemptions.
 */
export function runForwardWalk(opts, deps = {}) {
	const t0 = Date.now();
	const exec = deps.exec || defaultExec;
	const root = opts.root;
	const faults = [];
	const stages = { pr: 'pass', main: 'pass', tag: 'pass', mainHealth: 'skipped' };

	// Stage 1: pull_request (ci.yml triggers, PR-only cancel, K128 inline base unpacks).
	const ciPath = path.join(root, '.github', 'workflows', 'ci.yml');
	const ci = readText(ciPath);
	if (ci === null) {
		stages.pr = 'fail';
		faults.push('PR stage: .github/workflows/ci.yml is missing');
	} else {
		if (!/pull_request:/.test(ci)) {
			stages.pr = 'fail';
			faults.push('PR stage: ci.yml missing pull_request trigger');
		}
		if (/cancel-in-progress:\s*\$\{\{\s*github\.event_name\s*!=\s*'pull_request'/.test(ci)) {
			stages.pr = 'fail';
			faults.push('PR stage: ci.yml cancels main push runs (must be PR-only cancel)');
		}
		const k128Count = (ci.match(/- name: The base commit's scripts/g) || []).length;
		if (k128Count < 5) {
			stages.pr = 'fail';
			faults.push(`PR stage: K128 inline base-script blocks dropped (${k128Count} < 5)`);
		}
	}

	// Stage 2: push/main parity (ci.yml push main + map-merge + ci-map-resolve.mjs).
	if (ci === null || !/\bpush:\s*\n\s+branches:\s*\[main\]/.test(ci) || !/^  map-merge:$/m.test(ci)) {
		stages.main = 'fail';
		faults.push('main stage: ci.yml missing push/main trigger or map-merge job');
	}
	if (!fs.existsSync(path.join(root, 'scripts', 'ci-map-resolve.mjs'))) {
		stages.main = 'fail';
		faults.push('main stage: scripts/ci-map-resolve.mjs is missing');
	}

	// Stage 3: tag(v*) parity (release-tag-install.yml + release-tag-verify.mjs + valid VERSION).
	const rti = readText(path.join(root, '.github', 'workflows', 'release-tag-install.yml'));
	if (rti === null || !/tags:\s*\n\s*-\s*['"]v\*['"]/.test(rti)) {
		stages.tag = 'fail';
		faults.push('tag stage: .github/workflows/release-tag-install.yml missing v* tag trigger');
	}
	if (!fs.existsSync(path.join(root, 'scripts', 'release-tag-verify.mjs'))) {
		stages.tag = 'fail';
		faults.push('tag stage: scripts/release-tag-verify.mjs is missing');
	}
	const ver = (readText(path.join(root, 'VERSION')) || '').trim();
	if (!/^\d+\.\d+\.\d+$/.test(ver)) {
		stages.tag = 'fail';
		faults.push(`tag stage: VERSION "${ver}" is not plain x.y.z semver`);
	}

	// Optional live main health check via GitHub API.
	let infra = false;
	if (opts.checkMainHealth) {
		const health = checkLiveMainHealth(opts, exec);
		stages.mainHealth = health.state;
		if (health.infra) infra = true;
		if (!health.ok) faults.push(...health.faults);
	}

	const durationMs = Date.now() - t0;
	const ok = faults.length === 0;
	let springboard = '';
	if (!ok) {
		const baseSha = /^[0-9a-f]{40}$/i.test(opts.base) ? opts.base : undefined;
		const sb = formatSpringboard({
			lane: 'mechanical',
			surface: opts.surface,
			gate: 'forward-walk',
			nextArgs: baseSha ? { sha: baseSha } : {},
			escalate: infra,
			what: faults[0],
			where: 'forward-walk',
			fix: 'align PR, main, and tag stages',
		});
		springboard = sb.text;
	}

	// Append shadow soak row when shadowLog is provided or git common dir exists in shadow mode.
	let shadowPath = opts.shadowLog;
	if (!shadowPath && opts.mode === 'shadow') {
		const common = exec('git', ['rev-parse', '--git-common-dir'], root);
		if (common.status === 0 && common.stdout.trim()) {
			shadowPath = path.resolve(root, common.stdout.trim(), SHADOW_REL_PATH);
		}
	}
	if (shadowPath) {
		safeAppendShadowRow(shadowPath, {
			at: new Date().toISOString(),
			shadowId: SHADOW_ID,
			mode: opts.mode,
			ok,
			ms: durationMs,
			faultCount: faults.length,
			rollbackLatchPath: ROLLBACK_LATCH_PATH,
		});
	}

	const code = infra ? EXIT_INFRA : (ok ? 0 : (opts.mode === 'enforce' ? 1 : 0));
	return {
		code,
		ok,
		infra,
		mode: opts.mode,
		rollbackLatchPath: ROLLBACK_LATCH_PATH,
		durationMs,
		stages,
		faults,
		springboard,
	};
}

export function main(args, deps = {}) {
	let opts;
	try {
		opts = parseArgs(args);
	} catch (e) {
		process.stderr.write(`forward-walk: ${e.message}\n`);
		return 2;
	}
	const r = runForwardWalk(opts, deps);
	if (opts.json) {
		process.stdout.write(`${JSON.stringify(r)}\n`);
	} else if (!r.ok) {
		const prefix = r.mode === 'shadow' && !r.infra ? 'forward-walk (shadow): ' : 'forward-walk: ';
		process.stderr.write(`${prefix}${r.springboard}\n`);
	} else {
		process.stdout.write(`forward-walk: clean (${r.durationMs} ms, mode=${r.mode})\n`);
	}
	return r.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
