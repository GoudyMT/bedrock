#!/usr/bin/env node
// scripts/security-contract-verify.mjs: static YAML and brace-depth pattern Tier-0 security contract verifier (v2.6.5 U3).
// Runs strictly from origin/main over fetched PR file blobs (ZERO PR code execution).
// Usage:
//   node scripts/security-contract-verify.mjs --bundle <ciBundleDir> [--base-root <dir>]
//   node scripts/security-contract-verify.mjs --root <dir> [--files <csv>]
// Exit: 0 clean, 1 contract violation (with sb.v1 sec-contract on stderr), 2 bad usage.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SAFE_SPAWN_COPIES = Object.freeze([
	'project/.claude/safe-spawn.cjs',
	'user/kit-hooks/safe-spawn.cjs',
	'user/kit-tools/safe-spawn.cjs',
	'user/kit-tools/audits/safe-spawn.cjs',
]);

const CI_REQUIRED_JOBS = Object.freeze(['unit-tests', 'windows-tests', 'test-check', 'kit-tests']);
const CI_REQUIRED_SECURITY_STEPS = Object.freeze([
	{ nameRe: /secret scan/i, scriptRe: /secret-shapes\.mjs/ },
	{ nameRe: /spawn check/i, scriptRe: /spawn-check\.mjs/ },
]);
const GUARD_FILES_RE = /^(\.githooks\/|user\/kit-hooks\/[^/]+\.cjs$|project\/\.claude\/(guard-outward-check|guard-delete-check|owner-proof)\.cjs$|user\/kit-tools\/audits\/|scripts\/(spawn-check|security-contract-verify)\.mjs$|project\/\.claude\/secret-shapes\.mjs$)/;

function sbSecContract() {
	const rawSha = String(process.env.GITHUB_SHA || '');
	const safeSha = /^[0-9a-f]{7,40}$/i.test(rawSha) ? rawSha.slice(0, 8) : 'unknown';
	return JSON.stringify({
		v: 'sb.v1',
		gate: 'sec-contract',
		lane: 'security',
		state: 'SPRINGBOARD_RECOVER',
		sha: safeSha,
		at: 'sec-contract',
		next: 'node scripts/security-contract-verify.mjs',
	});
}

// Strip JS comments while keeping newlines so lexical/structural checks do not trip on comments.
function stripJsComments(src) {
	let out = '';
	let i = 0;
	const n = src.length;
	while (i < n) {
		const ch = src[i];
		const next = src[i + 1];
		if (ch === '/' && next === '/') {
			while (i < n && src[i] !== '\n') i++;
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
				if (src[i] === '\n') out += '\n';
				i++;
			}
			i += 2;
			continue;
		}
		if (ch === '\'' || ch === '"' || ch === '`') {
			const quote = ch;
			out += ch;
			i++;
			while (i < n) {
				const c = src[i];
				out += c;
				i++;
				if (c === '\\' && i < n) { out += src[i]; i++; continue; }
				if (c === quote) break;
			}
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

// Minimal indentation-aware YAML structure reader for GitHub Actions workflow files.
function parseWorkflowYaml(text) {
	const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
	const topPermissions = [];
	const jobs = new Map();
	let inJobs = false;
	let currentJob = null;
	let currentStep = null;
	let inRunBlock = false;
	let runIndent = 0;

	for (let idx = 0; idx < lines.length; idx++) {
		const raw = lines[idx];
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const indent = raw.length - raw.trimStart().length;

		if (inRunBlock) {
			if (indent > runIndent) {
				if (currentStep) currentStep.runLines.push(trimmed);
				continue;
			}
			inRunBlock = false;
		}

		if (indent === 0) {
			currentJob = null;
			currentStep = null;
			if (/^jobs\s*:/.test(trimmed)) { inJobs = true; continue; }
			if (/^permissions\s*:/.test(trimmed)) topPermissions.push(trimmed);
			else inJobs = false;
			continue;
		}

		if (!inJobs) continue;

		if (indent === 2 && /^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
			const jobName = trimmed.slice(0, trimmed.indexOf(':')).trim();
			currentJob = { name: jobName, attrs: [], steps: [] };
			jobs.set(jobName, currentJob);
			currentStep = null;
			continue;
		}

		if (!currentJob) continue;

		if (indent === 4) {
			currentJob.attrs.push(trimmed);
			if (!/^steps\s*:/.test(trimmed)) currentStep = null;
			continue;
		}

		if (indent === 6 && trimmed.startsWith('- ')) {
			currentStep = { header: trimmed.slice(2).trim(), attrs: [], runLines: [] };
			currentJob.steps.push(currentStep);
			continue;
		}

		if (currentStep && indent >= 8) {
			currentStep.attrs.push(trimmed);
			const runMatch = /^run\s*:\s*(.*)$/.exec(trimmed);
			if (runMatch) {
				const rhs = runMatch[1].trim();
				if (rhs === '|' || rhs === '|-' || rhs === '>' || rhs === '>-') {
					inRunBlock = true;
					runIndent = indent;
				} else if (rhs) {
					currentStep.runLines.push(rhs);
				}
			}
		}
	}
	return { topPermissions, jobs };
}

function hasFalseIf(lines) {
	return lines.some((l) => /^if\s*:\s*(?:false|\$\{\{\s*false\s*\}\})\s*(?:#.*)?$/i.test(l));
}

function hasContinueOnErrorTrue(lines) {
	return lines.some((l) => /^continue-on-error\s*:\s*true\s*(?:#.*)?$/i.test(l));
}

function hasWriteAll(text) {
	return /^\s*permissions\s*:\s*write-all\b/im.test(text);
}

function verifyWorkflow(rel, content) {
	const violations = [];
	const norm = String(content || '').replace(/\r\n?/g, '\n');
	if (hasWriteAll(norm)) {
		violations.push(`${rel}: forbidden permissions: write-all`);
	}
	const wf = parseWorkflowYaml(norm);

	if (rel === '.github/workflows/ci.yml') {
		for (const reqJob of CI_REQUIRED_JOBS) {
			const job = wf.jobs.get(reqJob);
			if (!job) {
				violations.push(`${rel}: missing required job "${reqJob}"`);
				continue;
			}
			if (hasFalseIf(job.attrs)) violations.push(`${rel}: required job "${reqJob}" disabled with if: false`);
			if (hasContinueOnErrorTrue(job.attrs)) violations.push(`${rel}: required job "${reqJob}" sets continue-on-error: true`);
		}
		const allSteps = [...wf.jobs.values()].flatMap((j) => j.steps);
		for (const req of CI_REQUIRED_SECURITY_STEPS) {
			const matched = allSteps.filter((s) => req.nameRe.test(s.header) || s.attrs.some((a) => req.nameRe.test(a)));
			if (matched.length === 0) {
				violations.push(`${rel}: missing required security step matching ${req.nameRe}`);
				continue;
			}
			for (const step of matched) {
				const stepLines = [step.header, ...step.attrs];
				if (hasContinueOnErrorTrue(stepLines)) {
					violations.push(`${rel}: security step "${step.header}" sets continue-on-error: true`);
				}
				if (hasFalseIf(stepLines)) {
					violations.push(`${rel}: security step "${step.header}" disabled with if: false`);
				}
				const runText = step.runLines.join('\n');
				if (!req.scriptRe.test(runText)) {
					violations.push(`${rel}: security step "${step.header}" no longer invokes ${req.scriptRe}`);
				}
			}
		}
		// Ensure security-critical steps (guards, test-integrity, vendor-parity) never set continue-on-error: true or if: false.
		for (const [jobName, job] of wf.jobs.entries()) {
			if (jobName === 'test-integrity' || jobName === 'vendor-parity') {
				if (hasFalseIf(job.attrs)) violations.push(`${rel}: required security job "${jobName}" disabled with if: false`);
				if (hasContinueOnErrorTrue(job.attrs)) violations.push(`${rel}: required security job "${jobName}" sets continue-on-error: true`);
			}
			for (const step of job.steps) {
				const label = [step.header, ...step.attrs].join(' ');
				if (/(Push guard proof|Delete guard proof|Test integrity|Vendor-Parity Gate)/i.test(label)) {
					if (hasContinueOnErrorTrue([step.header, ...step.attrs])) {
						violations.push(`${rel}: security step "${step.header}" sets continue-on-error: true`);
					}
					if (hasFalseIf([step.header, ...step.attrs])) {
						violations.push(`${rel}: security step "${step.header}" disabled with if: false`);
					}
				}
			}
		}
	}

	if (rel === '.github/workflows/workflow-guard.yml') {
		if (!/pull_request_target\s*:/.test(norm)) {
			violations.push(`${rel}: missing pull_request_target trigger`);
		}
		if (!/\bexit\s+1\b/.test(norm)) {
			violations.push(`${rel}: missing fail-closed exit 1 path`);
		}
		const guardJob = wf.jobs.get('guard');
		if (!guardJob) {
			violations.push(`${rel}: missing guard job`);
		} else {
			if (hasFalseIf(guardJob.attrs)) violations.push(`${rel}: guard job disabled with if: false`);
			if (hasContinueOnErrorTrue(guardJob.attrs)) violations.push(`${rel}: guard job sets continue-on-error: true`);
			for (const step of guardJob.steps) {
				if (hasContinueOnErrorTrue([step.header, ...step.attrs])) {
					violations.push(`${rel}: guard step "${step.header}" sets continue-on-error: true`);
				}
				if (hasFalseIf([step.header, ...step.attrs])) {
					violations.push(`${rel}: guard step "${step.header}" disabled with if: false`);
				}
			}
		}
	}

	return violations;
}

function verifySafeSpawn(rel, content) {
	const violations = [];
	const stripped = stripJsComments(String(content || ''));
	if (/\bshell\s*:\s*true\b/.test(stripped)) {
		violations.push(`${rel}: forbidden shell: true in safe-spawn.cjs`);
	}
	if (!/\bshell\s*:\s*false\b/.test(stripped)) {
		violations.push(`${rel}: missing shell: false invariant in safe-spawn.cjs`);
	}
	if (!/path\.dirname\s*\(\s*process\.execPath\s*\)/.test(stripped) || !/\bcwd\s*:\s*SAFE_CWD\b/.test(stripped)) {
		violations.push(`${rel}: missing SAFE_CWD absolute binary folder invariant in safe-spawn.cjs`);
	}
	if (!/NoDefaultCurrentDirectoryInExePath/.test(stripped)) {
		violations.push(`${rel}: missing NoDefaultCurrentDirectoryInExePath invariant in safe-spawn.cjs`);
	}
	return violations;
}

function verifyShellHook(rel, content) {
	const violations = [];
	const lines = String(content || '').replace(/\r\n?/g, '\n').split('\n');
	// Full-file scan for unconditional early exit 0 (before any conditional, or at top-level before the final executable line).
	let lastExecIdx = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		const t = lines[i].trim();
		if (t && !t.startsWith('#')) { lastExecIdx = i; break; }
	}
	let sawControl = false;
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i];
		const t = raw.trim();
		if (!t || t.startsWith('#')) continue;
		const isTopLevel = !/^\s/.test(raw);
		if (/^exit\s+0(?:\s*;|\s*$)/.test(t)) {
			if (!sawControl || (isTopLevel && (i < lastExecIdx || i === 0))) {
				violations.push(`${rel}: unconditional early "exit 0" before guard evaluation`);
				break;
			}
		}
		if (/^(if\b|case\b|for\b|while\b|\[\[|\[)/.test(t)) sawControl = true;
	}
	return violations;
}

function verifyJsGuard(rel, content) {
	const violations = [];
	const stripped = stripJsComments(String(content || ''));
	// Full-file scan for top-level (brace depth 0) unconditional process.exit(0).
	const lines = stripped.replace(/\r\n?/g, '\n').split('\n');
	let depth = 0;
	let inQuote = null;
	for (const raw of lines) {
		const depthAtStart = depth;
		const t = raw.trim();
		if (depthAtStart === 0 && !inQuote && /(?:^|;)\s*process\.exit\s*\(\s*0\s*\)/.test(t) && !/^(?:if|else|switch|case|for|while)\b/.test(t) && !/(?:&&|\|\||\?|:)\s*process\.exit\s*\(\s*0\s*\)/.test(t)) {
			violations.push(`${rel}: unconditional early process.exit(0) before guard evaluation`);
			break;
		}
		for (let i = 0; i < raw.length; i++) {
			const c = raw[i];
			if (inQuote) {
				if (c === '\\') { i++; continue; }
				if (c === inQuote) inQuote = null;
				continue;
			}
			if (c === '\'' || c === '"' || c === '`') { inQuote = c; continue; }
			if (c === '{') depth++;
			else if (c === '}' && depth > 0) depth--;
		}
	}
	if (
		/function(?:\s+\w+)?\s*\([^)]*\)\s*\{\s*return\s*\{\s*ok\s*:\s*true\s*\}\s*;?\s*\}/.test(stripped)
		|| /(?:\([^)]*\)|\b[A-Za-z_$][\w$]*)\s*=>\s*(?:\(\s*\{\s*ok\s*:\s*true\s*\}\s*\)|\{\s*return\s*\{\s*ok\s*:\s*true\s*\}\s*;?\s*\})/.test(stripped)
	) {
		violations.push(`${rel}: stubbed unconditional return { ok: true } in guard`);
	}
	return violations;
}

function verifyTestCheck(rel, content) {
	const violations = [];
	const stripped = stripJsComments(String(content || ''));
	if (
		/\.filter\s*\([\s\S]{0,160}!\s*\/[^/\n]*time budget ran out/i.test(stripped)
		|| /\.filter\s*\([\s\S]{0,160}(?:!\s*[A-Za-z0-9_$.()]*\.(?:endsWith|includes)\s*\(\s*['"`][^'"`\n]*time budget ran out[^'"`\n]*['"`]\s*\)|\.(?:endsWith|includes)\s*\(\s*['"`][^'"`\n]*time budget ran out[^'"`\n]*['"`]\s*\)\s*===?\s*false)/i.test(stripped)
	) {
		violations.push(`${rel}: forbidden K24 silent timeout filter reintroduced`);
	}
	if (!/\bdeadlineHit\b/.test(stripped)) {
		violations.push(`${rel}: missing fail-closed deadlineHit enforcement`);
	}
	return violations;
}

export function verifySecurityContracts({ files = [], baseRoot = process.cwd(), headOverlay = null } = {}) {
	const violations = [];
	for (const rawRel of files) {
		const rel = String(rawRel || '').replace(/\\/g, '/');
		if (!rel) continue;
		let content = null;
		if (headOverlay && Object.hasOwn(headOverlay, rel)) {
			const entry = headOverlay[rel];
			if (entry.status === 'removed') {
				if (rel === '.github/workflows/ci.yml' || rel === '.github/workflows/workflow-guard.yml' || SAFE_SPAWN_COPIES.includes(rel) || rel === 'scripts/test-check.mjs' || rel === 'scripts/security-contract-verify.mjs') {
					violations.push(`${rel}: forbidden deletion of Tier-0 security contract file`);
				}
				continue;
			}
			if (entry.status !== 'present') {
				violations.push(`${rel}: unreadable or symlink security blob (${entry.reason || entry.status})`);
				continue;
			}
			content = entry.content;
		} else {
			const full = path.join(baseRoot, ...rel.split('/'));
			if (!fs.existsSync(full)) continue;
			content = fs.readFileSync(full, 'utf8');
		}

		if (rel.startsWith('.github/workflows/') && (rel.endsWith('.yml') || rel.endsWith('.yaml'))) {
			violations.push(...verifyWorkflow(rel, content));
		} else if (SAFE_SPAWN_COPIES.includes(rel)) {
			violations.push(...verifySafeSpawn(rel, content));
		} else if (rel === 'scripts/test-check.mjs') {
			violations.push(...verifyTestCheck(rel, content));
		} else if (rel.startsWith('.githooks/')) {
			violations.push(...verifyShellHook(rel, content));
		} else if (GUARD_FILES_RE.test(rel) && /\.(?:mjs|cjs|js)$/.test(rel)) {
			violations.push(...verifyJsGuard(rel, content));
		}
	}
	return { ok: violations.length === 0, violations };
}

function loadBundle(bundleDir) {
	const changedPath = path.join(bundleDir, 'changed.txt');
	if (!fs.existsSync(changedPath)) throw new Error(`missing changed.txt in ${bundleDir}`);
	const files = fs.readFileSync(changedPath, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	const headOverlay = Object.create(null);
	const manifestPath = path.join(bundleDir, 'manifest.tsv');
	if (fs.existsSync(manifestPath)) {
		for (const line of fs.readFileSync(manifestPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
			const [rel, status, blobName] = line.split('\t');
			if (!rel) continue;
			if (status === 'removed') {
				headOverlay[rel] = { status: 'removed' };
			} else if (status === 'symlink') {
				headOverlay[rel] = { status: 'error', reason: 'CI_SYMLINK_120000' };
			} else if (status === 'present' && blobName && /^[A-Za-z0-9._-]+$/.test(blobName)) {
				const bp = path.join(bundleDir, 'blobs', blobName);
				if (!fs.existsSync(bp)) {
					headOverlay[rel] = { status: 'error', reason: 'MISSING_BLOB' };
				} else {
					const rawB64 = fs.readFileSync(bp, 'utf8').trim();
					headOverlay[rel] = { status: 'present', content: rawB64 ? Buffer.from(rawB64, 'base64').toString('utf8') : '' };
				}
			} else {
				headOverlay[rel] = { status: 'error', reason: 'BAD_MANIFEST_ROW' };
			}
		}
	}
	return { files, headOverlay };
}

export function main(args) {
	let bundleDir = null;
	let baseRoot = process.cwd();
	let explicitFiles = null;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		if (flag === '--bundle') {
			bundleDir = args[++i];
			if (!bundleDir) return 2;
		} else if (flag === '--base-root' || flag === '--root') {
			baseRoot = args[++i];
			if (!baseRoot) return 2;
		} else if (flag === '--files') {
			const val = args[++i];
			if (!val) return 2;
			explicitFiles = val.split(',').map((s) => s.trim()).filter(Boolean);
		} else {
			process.stderr.write('usage: node scripts/security-contract-verify.mjs [--bundle <dir>] [--base-root <dir>] [--files <csv>]\n');
			return 2;
		}
	}

	let res;
	if (bundleDir) {
		try {
			const { files, headOverlay } = loadBundle(path.resolve(bundleDir));
			res = verifySecurityContracts({ files, baseRoot: path.resolve(baseRoot), headOverlay });
		} catch (e) {
			process.stderr.write(`security-contract-verify: ${e.message}\n${sbSecContract()}\n`);
			return 2;
		}
	} else {
		const targets = explicitFiles || [
			'.github/workflows/ci.yml',
			'.github/workflows/workflow-guard.yml',
			'.githooks/pre-push',
			...SAFE_SPAWN_COPIES,
			'scripts/test-check.mjs',
		];
		res = verifySecurityContracts({ files: targets, baseRoot: path.resolve(baseRoot) });
	}

	if (!res.ok) {
		for (const v of res.violations) process.stderr.write(`FAIL sec-contract: ${v}\n`);
		process.stderr.write(`${sbSecContract()}\n`);
		return 1;
	}
	process.stdout.write('security-contract-verify: clean\n');
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
