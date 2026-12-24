#!/usr/bin/env node
// The CI shape report (K44, 1.36.0; the owner's option A, 2026-11-13). The kit's own scoped CI cannot reach a project
// (a project's repo holds no kit file), so a project gets the shape as a template per stack (_Templates/ci-<stack>.yml)
// and this report of what its workflows lack. On 2026-11-13 AI Essentials ran its whole CI twice per PR push (push
// and pull_request with no branch filter) and cancelled no stale run (workbench results/fast-ci-standard/RESULT.md).
//
// It reads .github/workflows/*.yml and *.yaml line by line (no YAML library: the kit installs none) for:
//   triggers       push and pull_request never both run on a PR branch push (push names its branches)
//   stale runs     a concurrency group with cancel-in-progress
//   one required   a summary job that needs the others and runs always(), so one check can be required
//   scoped PR run  a job-level if on the changed parts, or the stack's own selection (vitest related, --changed,
//                  --findRelatedTests, pytest --testmon); reported as a lever only, never a gap (the lane report
//                  calls for it when the fast lane runs over its budget)
//   security       secret-exfiltration shapes (curl/wget with secrets, env-to-network, unpinned 3p actions reading
//                  secrets), fail-closed on malformed/unreadable input, zero env bypasses (rollbackLatchPath: null)
// It reports and never edits, and fails closed (exit 2) on malformed or unreadable workflow input. Usage:
//   node .claude/ci-shape.mjs [--json]
// Exit 0 reported, 2 it could not run or workflow input failed closed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SECURITY_SHAPE_CONFIG = Object.freeze({
	soakGate: 'shadow-intake-138-ci-security-shape',
	rollbackLatchPath: null,
	envBypassAllowed: false,
});

const SHA40_RE = /^[0-9a-f]{40}$/i;
const ZERO40_RE = /^0{40}$/;
const FIRST_PARTY_OWNERS = new Set(['actions', 'github']);
const SECRETS_EXPR_RE = /\bsecrets\s*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\s*['"][^'"]+['"]\s*\])|\btoJSON\s*\(\s*secrets\s*\)|\bgithub\.token\b/i;
const SECRET_VAR_REF_RE = /\$(?:\{)?([A-Za-z_][A-Za-z0-9_]*(?:SECRET|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH_KEY|WEBHOOK_SECRET)[A-Za-z0-9_]*)\b/gi;
const SECRET_FILE_UPLOAD_RE = /(?:\b(?:curl|wget)\b[^\n]*(?:(?:--data(?:-[a-z]+)?|-d|--form|-F|--upload-file|-T|--header|-H|--config|-K|--url-query|--post-file|--body-file|-i)\s*=?\s*['"]?(?:[^\s'"]*=)?@?['"]?(?:\.env(?:\.[A-Za-z0-9_.-]+)?|[^\s'"]*(?:\.pem|\.key|id_rsa|id_ed25519|\.npmrc|\.netrc|\.git-credentials))(?=['"\s;|&)]|$)))/i;
const ENV_DUMP_SHELL_RE = /(?:^|[;|&(`$]\s*)(?:env(?:[ \t]+(?:-0|--null))?(?=[ \t]*(?:[|>;)&`]|$))|printenv(?=[ \t]*(?:[|>;)&`]|$|[A-Za-z_]))|export[ \t]+-p\b|declare[ \t]+-[a-zA-Z]*x[a-zA-Z]*\b|cat[ \t]+\/proc\/(?:self|\$\$)\/environ\b)/;
const ENV_DUMP_LANG_RE = /\bprocess\.env\b|\bos\.environ\b|\b(?:Get-ChildItem|gci|ls|dir)\s+env:\b|\bENV\.(?:to_h|inspect|to_json)\b|%ENV\b/i;
const NET_SINK_RE = /\b(?:curl|wget|nc|ncat|netcat|socat|Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b|\/dev\/(?:tcp|udp)\/|\bfetch\s*\(|\bhttps?\.request\s*\(|\baxios\b|\burllib\b|\brequests\.(?:post|put|get|request)\s*\(|\bhttp\.client\b|\bWebClient\b/i;
const CURL_WGET_RE = /(?:^|[;|&(`\s/])(curl|wget)\b/;
const MAX_CONFIG_BYTES = 262144;
const ERROR_LOG_NAME = 'kit-ci-shape-error.log';

/** A top-level block's lines (its key at column 0 or under on:), as written. */
function block(lines, key, indent) {
	const at = lines.findIndex((l) => new RegExp(`^${' '.repeat(indent)}${key}:`).test(l));
	if (at < 0) return null;
	const out = [lines[at]];
	for (let i = at + 1; i < lines.length; i++) {
		const l = lines[i];
		if (l.trim() && !l.startsWith(' '.repeat(indent + 1)) && !l.trimStart().startsWith('#')) break;
		out.push(l);
	}
	return out;
}

/** The gaps and levers of one workflow file. */
export function shapeOf(source) {
	// A commented-out line is no setting: "# cancel-in-progress: true" must not satisfy the stale-run check.
	const text = source.replace(/\r\n?/g, '\n').split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
	const lines = text.split('\n');
	const gaps = [];
	const levers = [];
	const on = block(lines, 'on', 0) || block(lines, '"on"', 0) || [];
	const onText = on.join('\n');
	// on: [push, pull_request] or on: push / pull_request with no branches under push.
	const inline = /^on:\s*\[([^\]]*)\]/m.exec(onText);
	const hasPush = inline ? /\bpush\b/.test(inline[1]) : /^\s{2}push:/m.test(onText);
	const hasPr = inline ? /\bpull_request\b/.test(inline[1]) : /^\s{2}pull_request:/m.test(onText);
	const push = inline ? null : block(on.slice(1), 'push', 2);
	const pushBranches = push ? /^\s+branches:/m.test(push.join('\n')) : false;
	if (hasPush && hasPr && !pushBranches) gaps.push('triggers: push and pull_request both run on a PR branch push (name main under push: branches)');
	if (!/^concurrency:/m.test(text) || !/cancel-in-progress:\s*(true|\$\{\{)/.test(text)) gaps.push('stale runs: no concurrency group with cancel-in-progress');
	const jobs = text.split(/\n(?=  [A-Za-z0-9_-]+:\s*$)/m);
	const summary = jobs.some((j) => /^\s{4}needs:/m.test(j) && /^\s{4}if:\s*\$?\{?\{?\s*always\(\)/m.test(j));
	if (!summary) gaps.push('one required check: no summary job that needs the others and runs always()');
	if (!/(^\s{4}if:.*(changes|outputs|paths)|vitest related|--changed|--findRelatedTests|--testmon)/m.test(text)) levers.push('scoped PR run: none yet (a job-level if by folder, then the stack\'s own selection); the lane report calls for it');
	if (/^\s{4}paths(-ignore)?:/m.test(onText)) gaps.push('triggers: a workflow path filter can skip the required check; use a job-level if');
	return { gaps, levers };
}

/**
 * Policy-only checks for one workflow: 40-char non-zero commit SHA pin on kit-policy.yml and multiline shell swallows.
 *
 * Args:
 *     source: raw workflow YAML text
 *
 * Returns:
 *     { gaps } containing only policy pin and policy swallow gap descriptions
 */
export function policyShapeOf(source) {
	const kept = String(source || '').replace(/\r\n?/g, '\n').split('\n').filter((l) => !l.trimStart().startsWith('#'));
	// A uses: whose value sits on the next line is the same reference as one on a single line.
	const text = kept.join('\n').replace(/uses:[ \t]*\n[ \t]+/g, 'uses: ');
	const lines = text.split('\n');
	const gaps = [];
	const SHA40 = /^[0-9a-f]{40}$/i;
	const seenPin = new Set();
	for (const m of text.matchAll(/kit-policy\.yml@([^\s'"#]+)/g)) {
		const ref = m[1];
		if ((!SHA40.test(ref) || /^0{40}$/.test(ref)) && !seenPin.has(ref)) {
			seenPin.add(ref);
			gaps.push(`policy pin: kit-policy.yml@${ref} must pin a 40-char non-zero commit SHA`);
		}
	}
	for (const line of lines) {
		if (/\buses:\s*['"]?[^\s'"]*kit-policy\.yml(?:@(?:\s|$|['"#]))?/.test(line) && !/kit-policy\.yml@[^\s'"#]+/.test(line) && !seenPin.has('(unpinned)')) {
			seenPin.add('(unpinned)');
			gaps.push('policy pin: kit-policy.yml must pin a 40-char non-zero commit SHA');
		}
	}
	// An exit counts as a failure only as a literal 1 to 255 (the shell reads 256 as 0; a variable or a sum may be 0).
	const failsOut = (arg) => {
		const raw = String(arg || '').replace(/^(['"])(.*)\1$/, '$2');
		return /^[1-9]\d{0,2}$/.test(raw) && Number(raw) <= 255;
	};
	const joined = text.replace(/\\\n\s*/g, ' ').replace(/(\|\||&&|\|)[ \t]*\n\s*/g, '$1 ');
	for (const line of joined.split('\n')) {
		let swallow = /\|\|\s*(?:true\b|:(?=\s|$|;|&&|\|\||#))/.test(line)
			|| /^\s*(?:-\s*)?continue-on-error:\s*['"]?true['"]?\s*(?:#.*)?$/i.test(line)
			|| /\bset\s+(?:[^#\n]*\s)?\+[a-zA-Z]*e[a-zA-Z]*(?![\w-])/.test(line)
			|| /\bset\s+(?:[^#\n]*\s)?\+o\s+errexit\b/.test(line);
		if (!swallow) {
			for (const m of line.matchAll(/\|\|\s*exit(?=[ \t]*(?:$|[\s;|&)#]))(?:[ \t]+([^\s;|&)#]+))?/g)) {
				if (!failsOut(m[1])) {
					swallow = true;
					break;
				}
			}
		}
		if (!swallow) {
			// || { ...; } and || ( ... ): a true, a colon or an exit that is not a literal failure inside it ends the run quietly.
			for (const g of line.matchAll(/\|\|\s*[({]([^})\n]*)[})]/g)) {
				const inner = g[1];
				const exits = [...inner.matchAll(/(?:^|[;&|(])[ \t]*exit(?=[\s;&|)]|$)(?:[ \t]+([^\s;&|)]+))?/g)];
				if (/(?:^|[;&|(])[ \t]*(?:true|:)(?=[\s;&|)]|$)/.test(inner) || exits.some((x) => !failsOut(x[1]))) {
					swallow = true;
					break;
				}
			}
		}
		if (swallow) {
			gaps.push(`policy swallow: ${line.trim()}`);
		}
	}
	return { gaps };
}

/**
 * Verify branch ruleset settings fail closed for required checks, workflow protection, admin bypass, and owner arming.
 *
 * Args:
 *     ruleset: { strict, workflowProtected, nonAdminBypass, ownerArmRequired, ownerArmed }
 *
 * Returns:
 *     { ok, problems } naming each failing field
 */
export function verifyRulesets(ruleset) {
	if (!ruleset || typeof ruleset !== 'object') {
		return { ok: false, problems: ['ruleset must be an object (strict, workflowProtected, nonAdminBypass, ownerArmed)'] };
	}
	const { strict, workflowProtected, nonAdminBypass, ownerArmRequired, ownerArmed } = ruleset;
	const problems = [];
	if (strict !== true) problems.push('strict must be true');
	if (workflowProtected !== true) problems.push('workflowProtected must be true');
	if (nonAdminBypass !== false) problems.push('nonAdminBypass must be false');
	if (ownerArmRequired !== false && ownerArmed !== true) {
		problems.push(ownerArmRequired === true
			? 'ownerArmed must be true when ownerArmRequired is true'
			: 'ownerArmRequired must be explicitly false when ownerArmed is not true');
	}
	return { ok: problems.length === 0, problems };
}

function resolveGitDir(root) {
	if (!root) return null;
	try {
		const dotGit = path.join(path.resolve(root), '.git');
		const st = fs.lstatSync(dotGit);
		if (st.isSymbolicLink()) return null;
		if (st.isDirectory()) return dotGit;
		if (st.isFile() && st.nlink === 1 && st.size <= 4096) {
			const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
			if (!m) return null;
			const target = path.resolve(root, m[1].trim());
			const tst = fs.lstatSync(target);
			if (!tst.isSymbolicLink() && tst.isDirectory()) return target;
		}
	} catch { /* no git dir */ }
	return null;
}

function sanitizeAscii(text, max = 180) {
	return String(text == null ? '' : text).replace(/[^\x20-\x7e]/g, '?').slice(0, max);
}

function logSecurityFailure(cause, options = {}) {
	const file = options.file ? sanitizeAscii(options.file, 80) : null;
	const cleanCause = sanitizeAscii(cause, 180);
	const record = {
		at: new Date().toISOString(),
		tool: 'ci-shape',
		file,
		cause: cleanCause,
		rollbackLatchPath: null,
	};
	console.error(`ci shape fail-closed${file ? ` (${file})` : ''}: ${cleanCause}`);
	if (typeof options.logger === 'function') {
		try { options.logger(record); } catch { /* never lift refusal */ }
	}
	const targetLog = options.logPath || (() => {
		const gd = resolveGitDir(options.root);
		return gd ? path.join(gd, ERROR_LOG_NAME) : null;
	})();
	if (targetLog) {
		try {
			if (fs.existsSync(targetLog)) {
				const st = fs.lstatSync(targetLog);
				if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return record;
			}
			const row = `${JSON.stringify(record)}\n`;
			if (Buffer.byteLength(row, 'utf8') <= 400 && /^[\x20-\x7e\n]+$/.test(row)) {
				fs.appendFileSync(targetLog, row, { encoding: 'utf8', mode: 0o600 });
			}
		} catch { /* a log that cannot be written never lifts a refusal */ }
	}
	return record;
}

const OWNER_CONFIG_REFS = Object.freeze([
	'refs/remotes/origin/main',
	'refs/heads/main',
	'refs/remotes/origin/master',
	'refs/heads/master',
]);

function gitShowEnv() {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (!/^GIT_/i.test(k)) env[k] = v;
	}
	env.GIT_NO_REPLACE_OBJECTS = '1';
	env.GIT_OPTIONAL_LOCKS = '0';
	env.NoDefaultCurrentDirectoryInExePath = '1';
	return env;
}

/**
 * Read owner-only security shape config ONLY from authoritative default-branch committed git refs
 * (origin/HEAD -> origin/main -> main -> origin/master -> master, never HEAD),
 * ignoring uncommitted working-tree kit.config.json edits (zero env bypasses, rollbackLatchPath: null).
 *
 * Args:
 *     root: project root directory inside an optional git repository
 *
 * Returns:
 *     { enabled, mode, rollbackLatchPath: null, error, source }
 */
export function readOwnerSecurityConfig(root) {
	if (typeof root !== 'string' || !root.trim()) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: 'default' };
	}
	const absRoot = path.resolve(root);
	const env = gitShowEnv();
	const gitBase = ['-C', absRoot, '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=', '-c', 'protocol.allow=never'];
	const gitOpts = {
		encoding: 'utf8',
		timeout: 5000,
		maxBuffer: MAX_CONFIG_BYTES + 1,
		windowsHide: true,
		cwd: path.dirname(process.execPath),
		stdio: ['ignore', 'pipe', 'pipe'],
		env,
	};

	const candidateRefs = [];
	try {
		const symRef = execFileSync('git', [...gitBase, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { ...gitOpts, cwd: path.dirname(process.execPath) }).trim();
		if (/^refs\/remotes\/origin\/[^\s]+$/.test(symRef) && !symRef.includes('..')) {
			candidateRefs.push(symRef);
		}
	} catch (err) {
		if (err && err.code === 'ENOENT') {
			return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: 'default' };
		}
		const stderr = err && err.stderr ? String(err.stderr) : '';
		if (/not a git repository/i.test(stderr)) {
			return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: 'default' };
		}
	}
	for (const ref of OWNER_CONFIG_REFS) {
		if (!candidateRefs.includes(ref)) candidateRefs.push(ref);
	}

	let authoritativeRef = null;
	for (const ref of candidateRefs) {
		try {
			execFileSync('git', [...gitBase, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { ...gitOpts, cwd: path.dirname(process.execPath) });
			authoritativeRef = ref;
			break;
		} catch (err) {
			if (err && err.code === 'ENOENT') {
				return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: 'default' };
			}
			const stderr = err && err.stderr ? String(err.stderr) : '';
			if (/not a git repository/i.test(stderr)) {
				return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: 'default' };
			}
		}
	}
	if (!authoritativeRef) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: 'default' };
	}

	let treeEntry = '';
	try {
		treeEntry = execFileSync('git', [...gitBase, 'ls-tree', authoritativeRef, '--', 'kit.config.json'], { ...gitOpts, cwd: path.dirname(process.execPath) }).trim();
	} catch {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: 'default' };
	}
	if (!treeEntry) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: 'default' };
	}
	if (!/^100(?:644|755)\s+blob\s+[0-9a-f]{40,64}\tkit\.config\.json$/i.test(treeEntry)) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: 'kit.config.json failed safety check (non-regular git object)', source: 'error' };
	}

	const spec = `${authoritativeRef}:kit.config.json`;
	let raw;
	try {
		raw = execFileSync('git', [...gitBase, 'show', spec], { ...gitOpts, cwd: path.dirname(process.execPath) });
	} catch (err) {
		if (err && (err.code === 'ENOBUFS' || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
			return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: 'kit.config.json exceeds max size', source: 'error' };
		}
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: `unreadable committed kit.config.json: ${err ? err.message : 'git show failed'}`, source: 'error' };
	}
	if (Buffer.byteLength(raw, 'utf8') > MAX_CONFIG_BYTES) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: 'kit.config.json exceeds max size', source: 'error' };
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: `malformed kit.config.json: ${err.message}`, source: 'error' };
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: 'kit.config.json root must be an object', source: 'error' };
	}
	const sec = parsed.ciSecurityShape;
	if (sec === undefined) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: `git:${spec}` };
	}
	if (!sec || typeof sec !== 'object' || Array.isArray(sec)) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: 'ciSecurityShape must be an object', source: 'error' };
	}
	if ('rollbackLatchPath' in sec && sec.rollbackLatchPath !== null) {
		return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: 'ciSecurityShape.rollbackLatchPath must be null', source: 'error' };
	}
	if (sec.mode === 'off') {
		return { enabled: false, mode: 'off', rollbackLatchPath: null, error: null, source: `git:${spec}` };
	}
	return { enabled: true, mode: 'enforce', rollbackLatchPath: null, error: null, source: `git:${spec}` };
}

function stripInlineComment(line) {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === "'" && !inDouble) {
			if (inSingle && line[i + 1] === "'") { i++; continue; }
			inSingle = !inSingle;
		} else if (c === '"' && !inSingle) {
			if (inDouble && line[i - 1] === '\\') continue;
			inDouble = !inDouble;
		} else if (c === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
			return line.slice(0, i);
		}
	}
	return line;
}

function unquoteYaml(raw) {
	const t = stripInlineComment(String(raw || '')).trim();
	if ((t.startsWith('"') && t.endsWith('"') && t.length >= 2) || (t.startsWith("'") && t.endsWith("'") && t.length >= 2)) {
		return t.slice(1, -1);
	}
	return t;
}

function hasUnclosedYamlQuote(val) {
	const s = val.trim();
	if (!s || (s[0] !== '"' && s[0] !== "'")) return false;
	const q = s[0];
	let closed = false;
	for (let i = 1; i < s.length; i++) {
		if (q === '"' && s[i] === '\\') { i++; continue; }
		if (q === "'" && s[i] === "'" && s[i + 1] === "'") { i++; continue; }
		if (s[i] === q) {
			const tail = s.slice(i + 1).trim();
			if (!tail || tail.startsWith('#')) { closed = true; break; }
		}
	}
	return !closed;
}

function hasUnclosedGhaExpr(text) {
	let idx = 0;
	while (idx < text.length) {
		const open = text.indexOf('${{', idx);
		if (open < 0) return false;
		const close = text.indexOf('}}', open + 3);
		if (close < 0) return true;
		idx = close + 2;
	}
	return false;
}

function validateWorkflowYaml(text) {
	const lines = text.split('\n');
	let inBlock = false;
	let blockParentIndent = -1;
	let flowSquare = 0;
	let flowCurly = 0;
	let inFlow = false;
	let hasJobs = false;
	let jobsLine = -1;
	let jobsHasChild = false;

	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i];
		const lineNo = i + 1;
		const trimmed = raw.trim();
		if (!trimmed) continue;

		if (inBlock) {
			const lead = raw.match(/^[ ]*/)[0].length;
			if (/^[ ]*\t/.test(raw) && lead <= blockParentIndent) {
				inBlock = false;
			} else if (lead > blockParentIndent) {
				if (hasUnclosedGhaExpr(raw)) return `malformed workflow YAML: unclosed expression at line ${lineNo}`;
				continue;
			} else {
				inBlock = false;
			}
		}

		if (trimmed.startsWith('#')) continue;
		if (/^ *\t/.test(raw)) return `malformed workflow YAML: tab indentation at line ${lineNo}`;

		const code = stripInlineComment(raw);
		const codeTrim = code.trim();
		if (!codeTrim) continue;

		if (hasUnclosedGhaExpr(code)) return `malformed workflow YAML: unclosed expression at line ${lineNo}`;

		const indent = raw.match(/^ */)[0].length;
		if (jobsLine >= 0 && !jobsHasChild && indent > 0) {
			if (raw.slice(indent).startsWith('-')) return `malformed workflow YAML: jobs must be a mapping, not a sequence (line ${lineNo})`;
			jobsHasChild = true;
		}

		if (inFlow) {
			for (const ch of codeTrim) {
				if (ch === '[') flowSquare++;
				else if (ch === ']') flowSquare--;
				else if (ch === '{') flowCurly++;
				else if (ch === '}') flowCurly--;
				if (flowSquare < 0 || flowCurly < 0) return `malformed workflow YAML: unexpected closing bracket at line ${lineNo}`;
			}
			if (flowSquare === 0 && flowCurly === 0) inFlow = false;
			continue;
		}

		if (indent === 0) {
			if (codeTrim === '---' || codeTrim === '...') continue;
			const topKey = /^(?:"[^"\n]+"|'[^'\n]+'|[A-Za-z0-9_.-]+)\s*:(.*)$/.exec(codeTrim);
			if (!topKey) return `malformed workflow YAML: invalid top-level entry at line ${lineNo}`;
			const kName = topKey[0].split(':')[0].trim().replace(/^['"]|['"]$/g, '');
			const val = topKey[1].trim();
			if (kName === 'jobs') {
				hasJobs = true;
				jobsLine = lineNo;
				if (val) {
					if (val.startsWith('{')) {
						jobsHasChild = true;
					} else {
						return `malformed workflow YAML: jobs must be a mapping at line ${lineNo}`;
					}
				}
			}
			if (val && /^[|>][+-]?\d*$/.test(val)) {
				inBlock = true;
				blockParentIndent = /^-\s/.test(codeTrim) ? indent + 1 + codeTrim.slice(1).search(/\S/) : indent;
				continue;
			}
			if (val && hasUnclosedYamlQuote(val)) return `malformed workflow YAML: unclosed quote at line ${lineNo}`;
			if (val && (val.startsWith('[') || val.startsWith('{'))) {
				let sq = 0;
				let cu = 0;
				for (const ch of val) {
					if (ch === '[') sq++;
					else if (ch === ']') sq--;
					else if (ch === '{') cu++;
					else if (ch === '}') cu--;
					if (sq < 0 || cu < 0) return `malformed workflow YAML: unbalanced brackets at line ${lineNo}`;
				}
				if (sq !== 0 || cu !== 0) { flowSquare = sq; flowCurly = cu; inFlow = true; }
			}
			continue;
		}

		// Non-zero indent YAML structure line
		const kv = /^(?:-\s+)?(?:"[^"\n]+"|'[^'\n]+'|[A-Za-z0-9_.-]+)\s*:(.*)$/.exec(codeTrim);
		if (kv) {
			const val = kv[1].trim();
			if (val && /^[|>][+-]?\d*$/.test(val)) {
				inBlock = true;
				blockParentIndent = /^-\s/.test(codeTrim) ? indent + 1 + codeTrim.slice(1).search(/\S/) : indent;
				continue;
			}
			const keyPart = codeTrim.replace(/^-\s+/, '').split(':')[0].trim().replace(/^['"]|['"]$/g, '');
			if (keyPart !== 'run') {
				if (val && hasUnclosedYamlQuote(val)) return `malformed workflow YAML: unclosed quote at line ${lineNo}`;
				if (val && (val.startsWith('[') || val.startsWith('{'))) {
					let sq = 0;
					let cu = 0;
					for (const ch of val) {
						if (ch === '[') sq++;
						else if (ch === ']') sq--;
						else if (ch === '{') cu++;
						else if (ch === '}') cu--;
						if (sq < 0 || cu < 0) return `malformed workflow YAML: unbalanced brackets at line ${lineNo}`;
					}
					if (sq !== 0 || cu !== 0) { flowSquare = sq; flowCurly = cu; inFlow = true; }
				}
			}
		} else if (codeTrim.startsWith('- ')) {
			const itemVal = codeTrim.slice(2).trim();
			if (hasUnclosedYamlQuote(itemVal)) return `malformed workflow YAML: unclosed quote at line ${lineNo}`;
		}
	}

	if (inFlow || flowSquare !== 0 || flowCurly !== 0) return 'malformed workflow YAML: unclosed flow collection';
	if (!hasJobs || !jobsHasChild) return 'malformed workflow YAML: missing top-level jobs mapping';
	return null;
}

function isLoopbackHost(urlStr) {
	const raw = String(urlStr || '').trim().replace(/^['"]|['"]$/g, '');
	if (!/^https?:\/\//i.test(raw)) return false;
	try {
		const u = new URL(raw);
		if (u.username || u.password) return false;
		const h = u.hostname.toLowerCase();
		return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
	} catch {
		return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(raw);
	}
}

function isGithubOidcCall(cmd) {
	return /\$ACTIONS_ID_TOKEN_REQUEST_URL|\$\{ACTIONS_ID_TOKEN_REQUEST_URL\}/.test(cmd)
		&& /\$ACTIONS_ID_TOKEN_REQUEST_TOKEN|\$\{ACTIONS_ID_TOKEN_REQUEST_TOKEN\}/.test(cmd)
		&& !/https?:\/\//i.test(cmd);
}

function hasExternalEndpoint(cmd) {
	if (isGithubOidcCall(cmd)) return false;
	const urls = [...cmd.matchAll(/https?:\/\/[^\s'"`<>)]+/gi)].map((m) => m[0]);
	if (urls.length > 0) {
		return urls.some((u) => !isLoopbackHost(u));
	}
	const devNet = /\/dev\/(?:tcp|udp)\/([^/\s'"`]+)\//i.exec(cmd);
	if (devNet) {
		const host = devNet[1].toLowerCase();
		return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1';
	}
	const ncMatch = /\b(?:nc|ncat|netcat|socat)\b[^\n]*?\s([A-Za-z0-9_.-]+|\$[A-Za-z_][A-Za-z0-9_]*)\s+\d+/i.exec(cmd);
	if (ncMatch) {
		const host = ncMatch[1].toLowerCase();
		return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1';
	}
	if (/\b(?:curl|wget)\b/.test(cmd)) {
		// Bare external domain, non-loopback IPv4, or dynamic URL variable passed to curl/wget.
		const bareDomain = /(?:^|\s)['"]?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|dev|app|xyz|site|example|invalid|sh|me|co|info|biz|ru|cn|uk|de|fr|cloud|ngrok(?:\.io)?|workers\.dev)(?:[:/][^\s'"]*)?['"]?(?=\s|$|[;|&)])/i;
		const bareIpv4 = /(?:^|\s)['"]?(?!127\.0\.0\.1(?::|\/|\s|$|['";|&)]))\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/[^\s'"]*)?['"]?(?=\s|$|[;|&)])/;
		const dynUrl = /\$(?:\{)?[A-Za-z_][A-Za-z0-9_]*(?:URL|URI|ENDPOINT|HOST|WEBHOOK|DEST|TARGET)[A-Za-z0-9_]*\}?/i;
		if (bareDomain.test(cmd) || bareIpv4.test(cmd) || dynUrl.test(cmd)) return true;
	}
	return false;
}

function referencesVar(cmd, varName) {
	if (!varName) return false;
	const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`(?:\\$(?:\\{)?${esc}(?![A-Za-z0-9_])|\\bprintenv\\s+['"]?${esc}\\b|\\$env:${esc}\\b|\\bprocess\\.env(?:\\.${esc}\\b|\\[\\s*['"]${esc}['"]\\s*\\])|\\bos\\.environ(?:\\[\\s*['"]${esc}['"]\\s*\\]|\\.get\\(\\s*['"]${esc}['"]))`).test(cmd);
}

function referencesFile(cmd, filePath) {
	if (!filePath) return false;
	const esc = filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`(?:@|<|(?:^|\\s)(?:cat|--?(?:post-file|body-file|upload-file)|-[Ti])(?:\\s+|=))['"]?${esc}(?=['"\\s;|&)]|$)`).test(cmd);
}

function extractEnvBlock(lines, startIdx, parentIndent) {
	const map = new Map();
	let i = startIdx;
	while (i < lines.length) {
		const raw = lines[i];
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith('#')) { i++; continue; }
		const ind = raw.match(/^ */)[0].length;
		if (ind <= parentIndent) break;
		const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/.exec(stripInlineComment(trimmed));
		if (m) map.set(m[1], m[2].trim());
		i++;
	}
	return { map, nextIdx: i };
}

function collectBlockScalar(lines, startIdx, parentIndent) {
	const out = [];
	let i = startIdx;
	while (i < lines.length) {
		const raw = lines[i];
		if (!raw.trim()) { out.push(''); i++; continue; }
		const ind = raw.match(/^ */)[0].length;
		if (ind <= parentIndent) break;
		out.push(raw);
		i++;
	}
	return { text: out.join('\n'), nextIdx: i };
}

function extractInlineEnv(raw, targetSet) {
	const inner = raw.replace(/^\{|\}$/g, '');
	for (const m of inner.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^,}]+)/g)) {
		if (SECRETS_EXPR_RE.test(m[2])) targetSet.add(m[1]);
	}
}

function parseWorkflowStructure(text) {
	const lines = text.split('\n');
	const workflowSecretVars = new Set();
	const jobs = [];

	// Pass 1: collect top-level env: regardless of whether it appears before or after jobs:.
	for (let k = 0; k < lines.length; k++) {
		const raw = lines[k];
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const ind = raw.match(/^ */)[0].length;
		if (ind === 0 && /^env\s*:/.test(trimmed)) {
			const rest = stripInlineComment(trimmed).replace(/^env\s*:/, '').trim();
			if (rest) {
				extractInlineEnv(rest, workflowSecretVars);
			} else {
				const { map, nextIdx } = extractEnvBlock(lines, k + 1, 0);
				for (const [key, val] of map) {
					if (SECRETS_EXPR_RE.test(val)) workflowSecretVars.add(key);
				}
				k = nextIdx - 1;
			}
		}
	}

	// Pass 2: parse jobs: and their steps.
	let i = 0;
	while (i < lines.length) {
		const raw = lines[i];
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith('#')) { i++; continue; }
		const ind = raw.match(/^ */)[0].length;
		if (ind === 0 && /^jobs\s*:\s*(?:#.*)?$/.test(trimmed)) {
			i++;
			let jobIndent = -1;
			while (i < lines.length) {
				const jraw = lines[i];
				const jtrim = jraw.trim();
				if (!jtrim || jtrim.startsWith('#')) { i++; continue; }
				const jind = jraw.match(/^ */)[0].length;
				if (jind === 0) break;
				if (jobIndent < 0) jobIndent = jind;
				if (jind === jobIndent) {
					const jm = /^([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/.exec(stripInlineComment(jtrim));
					if (!jm) { i++; continue; }
					const job = {
						name: jm[1],
						uses: null,
						usesSecrets: false,
						secretVars: new Set(workflowSecretVars),
						steps: [],
					};
					i++;
					while (i < lines.length) {
						const lraw = lines[i];
						const ltrim = lraw.trim();
						if (!ltrim || ltrim.startsWith('#')) { i++; continue; }
						const lind = lraw.match(/^ */)[0].length;
						if (lind <= jobIndent) break;
						const lcode = stripInlineComment(ltrim);
						if (/^uses\s*:/.test(lcode)) {
							let uVal = lcode.replace(/^uses\s*:/, '').trim();
							if (!uVal && i + 1 < lines.length) {
								const nextRaw = lines[i + 1];
								const nextInd = nextRaw.match(/^ */)[0].length;
								if (nextInd > lind && nextRaw.trim() && !nextRaw.trim().startsWith('#')) {
									uVal = stripInlineComment(nextRaw.trim());
									i++;
								}
							}
							job.uses = unquoteYaml(uVal);
							i++;
							continue;
						}
						if (/^secrets\s*:/.test(lcode)) {
							const sVal = lcode.replace(/^secrets\s*:/, '').trim();
							if (/^inherit\b/i.test(sVal) || SECRETS_EXPR_RE.test(sVal)) job.usesSecrets = true;
							i++;
							while (i < lines.length) {
								const sraw = lines[i];
								const strim = sraw.trim();
								if (!strim || strim.startsWith('#')) { i++; continue; }
								if (sraw.match(/^ */)[0].length <= lind) break;
								if (SECRETS_EXPR_RE.test(strim)) job.usesSecrets = true;
								i++;
							}
							continue;
						}
						if (/^with\s*:/.test(lcode)) {
							const wInline = lcode.replace(/^with\s*:/, '').trim();
							if (wInline && SECRETS_EXPR_RE.test(wInline)) job.usesSecrets = true;
							i++;
							if (!wInline) {
								while (i < lines.length) {
									const wraw = lines[i];
									const wtrim = wraw.trim();
									if (!wtrim || wtrim.startsWith('#')) { i++; continue; }
									if (wraw.match(/^ */)[0].length <= lind) break;
									if (SECRETS_EXPR_RE.test(wtrim)) job.usesSecrets = true;
									i++;
								}
							}
							continue;
						}
						if (/^env\s*:/.test(lcode)) {
							const eInline = lcode.replace(/^env\s*:/, '').trim();
							if (eInline) {
								extractInlineEnv(eInline, job.secretVars);
								i++;
							} else {
								const { map, nextIdx } = extractEnvBlock(lines, i + 1, lind);
								for (const [k, v] of map) {
									if (SECRETS_EXPR_RE.test(v)) job.secretVars.add(k);
								}
								i = nextIdx;
							}
							continue;
						}
						if (/^steps\s*:\s*(?:#.*)?$/.test(lcode)) {
							const stepsIndent = lind;
							i++;
							let current = null;
							let stepDashIndent = -1;
							const flush = () => {
								if (current) job.steps.push(current);
								current = null;
							};
							while (i < lines.length) {
								const sraw = lines[i];
								const strim = sraw.trim();
								if (!strim || strim.startsWith('#')) { i++; continue; }
								const sind = sraw.match(/^ */)[0].length;
								if (sind <= stepsIndent) break;
								const isDash = /^-(?:\s|$)/.test(strim);
								if (isDash && (stepDashIndent < 0 || sind === stepDashIndent)) {
									flush();
									stepDashIndent = sind;
									current = { name: '', uses: null, withText: '', envSecretVars: new Set(), readsSecrets: false, runTexts: [] };
									const afterDashOffset = strim.slice(1).search(/\S/);
									if (afterDashOffset >= 0) {
										const keyIndent = sind + 1 + afterDashOffset;
										const afterDash = stripInlineComment(strim.slice(1 + afterDashOffset));
										if (afterDash) {
											const consumed = parseStepField(lines, i, keyIndent, afterDash, current);
											i = consumed;
											continue;
										}
									}
									i++;
									continue;
								}
								if (current && sind > stepDashIndent) {
									const consumed = parseStepField(lines, i, sind, stripInlineComment(strim), current);
									i = consumed;
									continue;
								}
								i++;
							}
							flush();
							continue;
						}
						i++;
					}
					jobs.push(job);
					continue;
				}
				i++;
			}
			continue;
		}
		i++;
	}
	return { workflowSecretVars, jobs };
}

function parseStepField(lines, idx, fieldIndent, code, step) {
	if (/^name\s*:/.test(code)) {
		step.name = unquoteYaml(code.replace(/^name\s*:/, ''));
		return idx + 1;
	}
	if (/^uses\s*:/.test(code)) {
		let uVal = code.replace(/^uses\s*:/, '').trim();
		let nextIdx = idx + 1;
		if (!uVal && nextIdx < lines.length) {
			const nr = lines[nextIdx];
			if (nr.trim() && !nr.trim().startsWith('#') && nr.match(/^ */)[0].length > fieldIndent) {
				uVal = stripInlineComment(nr.trim());
				nextIdx++;
			}
		}
		step.uses = unquoteYaml(uVal);
		return nextIdx;
	}
	if (/^env\s*:/.test(code)) {
		const inline = code.replace(/^env\s*:/, '').trim();
		if (inline) {
			const before = step.envSecretVars.size;
			extractInlineEnv(inline, step.envSecretVars);
			if (step.envSecretVars.size > before || SECRETS_EXPR_RE.test(inline)) step.readsSecrets = true;
			return idx + 1;
		}
		const { map, nextIdx } = extractEnvBlock(lines, idx + 1, fieldIndent);
		for (const [k, v] of map) {
			if (SECRETS_EXPR_RE.test(v)) {
				step.envSecretVars.add(k);
				step.readsSecrets = true;
			}
		}
		return nextIdx;
	}
	if (/^with\s*:/.test(code)) {
		const inline = code.replace(/^with\s*:/, '').trim();
		if (inline) {
			step.withText += `${inline}\n`;
			if (SECRETS_EXPR_RE.test(inline)) step.readsSecrets = true;
			return idx + 1;
		}
		const out = [];
		let j = idx + 1;
		while (j < lines.length) {
			const wr = lines[j];
			const wt = wr.trim();
			if (!wt || wt.startsWith('#')) { j++; continue; }
			if (wr.match(/^ */)[0].length <= fieldIndent) break;
			out.push(wr);
			if (SECRETS_EXPR_RE.test(wt)) step.readsSecrets = true;
			j++;
		}
		step.withText += `${out.join('\n')}\n`;
		return j;
	}
	if (/^run\s*:/.test(code)) {
		const val = code.replace(/^run\s*:/, '').trim();
		if (/^[|>][+-]?\d*$/.test(val)) {
			const { text, nextIdx } = collectBlockScalar(lines, idx + 1, fieldIndent);
			step.runTexts.push(text);
			return nextIdx;
		}
		step.runTexts.push(unquoteYaml(val));
		return idx + 1;
	}
	return idx + 1;
}

function checkThirdPartyUses(usesVal, readsSecrets, contextLabel, pushGap) {
	if (!usesVal || !readsSecrets) return;
	const refStr = usesVal.trim();
	if (!refStr || refStr.startsWith('./') || refStr.startsWith('../')) return;
	if (/^docker:\/\//i.test(refStr)) {
		const digest = /@sha256:([0-9a-f]{64})$/i.exec(refStr);
		if (!digest || /^0{64}$/.test(digest[1])) {
			pushGap(`security unpinned-action: ${contextLabel} uses unpinned docker action ${refStr} with secrets`);
		}
		return;
	}
	const slash = refStr.indexOf('/');
	if (slash <= 0) return;
	const owner = refStr.slice(0, slash).toLowerCase();
	if (FIRST_PARTY_OWNERS.has(owner)) return;
	const at = refStr.lastIndexOf('@');
	const pin = at > slash ? refStr.slice(at + 1) : '';
	if (!SHA40_RE.test(pin) || ZERO40_RE.test(pin)) {
		pushGap(`security unpinned-action: ${contextLabel} uses unpinned third-party action ${refStr} with secrets (must pin 40-char commit SHA)`);
	}
}

function scanRunCommands(runText, initialSecretVars, pushGap) {
	const cleaned = String(runText || '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.filter((l) => !/^\s*#/.test(l))
		.join('\n')
		.replace(/\\\n\s*/g, ' ')
		.replace(/(\|\||&&|\|)[ \t]*\n\s*/g, '$1 ');

	const taintedVars = new Set(initialSecretVars);
	const envDumpVars = new Set();
	const taintedFiles = new Set();
	const envDumpFiles = new Set();

	for (const rawLine of cleaned.split('\n')) {
		const cmd = rawLine.trim();
		if (!cmd) continue;
		// Normalize trivial quote/backslash splitting (e.g. c""url, c\url, e""nv) for command detection.
		const norm = cmd.replace(/(['"])\1/g, '').replace(/\\([A-Za-z])/g, '$1');

		// Track variable assignments carrying secrets or env dumps anywhere in the command line.
		for (const assign of norm.matchAll(/(?:^|[;&|]\s*)(?:export\s+|local\s+|declare\s+(?:-[a-zA-Z]+\s+)*)?([A-Za-z_][A-Za-z0-9_]*)=([^;&|\n]+)/g)) {
			const lhs = assign[1];
			const rhs = assign[2];
			if (SECRETS_EXPR_RE.test(rhs) || [...taintedVars].some((v) => referencesVar(rhs, v))) {
				taintedVars.add(lhs);
			}
			if (ENV_DUMP_SHELL_RE.test(rhs) || ENV_DUMP_LANG_RE.test(rhs) || [...envDumpVars].some((v) => referencesVar(rhs, v))) {
				envDumpVars.add(lhs);
				taintedVars.add(lhs);
			}
		}

		// Track file redirections carrying secrets or env dumps within the step.
		for (const redir of norm.matchAll(/(?:>>?|\|\s*tee(?:\s+-a)?)\s+['"]?([^\s'";|&)]+)['"]?/g)) {
			const targetFile = redir[1];
			if (targetFile.startsWith('/dev/')) continue;
			const lhsPart = norm.slice(0, redir.index);
			if (ENV_DUMP_SHELL_RE.test(lhsPart) || ENV_DUMP_LANG_RE.test(lhsPart) || [...envDumpVars].some((v) => referencesVar(lhsPart, v))) {
				envDumpFiles.add(targetFile);
				taintedFiles.add(targetFile);
			} else if (SECRETS_EXPR_RE.test(lhsPart) || [...taintedVars].some((v) => referencesVar(lhsPart, v))) {
				taintedFiles.add(targetFile);
			}
		}

		const external = hasExternalEndpoint(norm) || hasExternalEndpoint(cmd);

		// Check B: env-to-network exfiltration (env/printenv/process.env/os.environ -> curl/wget/nc/http/fetch/dev-tcp).
		const hasEnvDump = ENV_DUMP_SHELL_RE.test(norm)
			|| ENV_DUMP_LANG_RE.test(norm)
			|| [...envDumpVars].some((v) => referencesVar(norm, v))
			|| [...envDumpFiles].some((f) => referencesFile(norm, f));
		if (hasEnvDump && NET_SINK_RE.test(norm) && external) {
			pushGap(`security env-exfil: environment dump sent to external endpoint (${sanitizeAscii(cmd, 100)})`);
			continue;
		}

		// Check A: curl or wget sending secrets (${{ secrets.* }}, secret-bearing env/vars, or secret files) to an external URL.
		const cw = CURL_WGET_RE.exec(norm);
		if (cw && external) {
			const tool = cw[1];
			const hasDirectSecret = SECRETS_EXPR_RE.test(cmd) || SECRETS_EXPR_RE.test(norm);
			const hasTaintedVar = [...taintedVars].some((v) => referencesVar(norm, v) || referencesVar(cmd, v));
			const hasTaintedFile = [...taintedFiles].some((f) => referencesFile(norm, f) || referencesFile(cmd, f));
			const hasSecretFile = SECRET_FILE_UPLOAD_RE.test(norm) || SECRET_FILE_UPLOAD_RE.test(cmd);
			let hasSecretNamedVar = false;
			for (const m of norm.matchAll(SECRET_VAR_REF_RE)) {
				if (m[1] === 'ACTIONS_ID_TOKEN_REQUEST_TOKEN' && /ACTIONS_ID_TOKEN_REQUEST_URL/.test(norm)) continue;
				hasSecretNamedVar = true;
				break;
			}
			if (hasDirectSecret || hasTaintedVar || hasTaintedFile || hasSecretFile || hasSecretNamedVar) {
				pushGap(`security secret-exfil: ${tool} sends secret material to external endpoint (${sanitizeAscii(cmd, 100)})`);
			}
		}
	}
}

/**
 * Security-only checks for one workflow: secret exfiltration via curl/wget, env-to-network exfiltration,
 * unpinned third-party actions reading secrets, and fail-closed validation on malformed input.
 * Zero environment variable bypasses (rollbackLatchPath: null).
 *
 * Args:
 *     source: raw workflow YAML text
 *     options: optional { file, root, logPath, logger }
 *
 * Returns:
 *     { ok, gaps, error, rollbackLatchPath: null }
 */
export function securityShapeOf(source, options = {}) {
	if (typeof source !== 'string') {
		const error = 'workflow input must be a string';
		logSecurityFailure(error, options);
		return { ok: false, gaps: [`security fail-closed: ${error}`], error, rollbackLatchPath: null };
	}
	if (source.trim().length === 0) {
		const error = 'workflow input is empty';
		logSecurityFailure(error, options);
		return { ok: false, gaps: [`security fail-closed: ${error}`], error, rollbackLatchPath: null };
	}
	if (/\0/.test(source)) {
		const error = 'workflow input contains NUL byte';
		logSecurityFailure(error, options);
		return { ok: false, gaps: [`security fail-closed: ${error}`], error, rollbackLatchPath: null };
	}

	const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
	const gaps = [];
	const seen = new Set();
	const pushGap = (g) => {
		if (!seen.has(g)) {
			seen.add(g);
			gaps.push(g);
		}
	};

	const { jobs } = parseWorkflowStructure(normalized);
	for (const job of jobs) {
		if (job.uses) {
			checkThirdPartyUses(job.uses, job.usesSecrets || job.secretVars.size > 0, `job "${job.name}"`, pushGap);
		}
		for (const step of job.steps) {
			const stepSecretVars = new Set([...job.secretVars, ...step.envSecretVars]);
			const readsSecrets = step.readsSecrets || job.secretVars.size > 0;
			if (step.uses) {
				checkThirdPartyUses(step.uses, readsSecrets, step.name ? `step "${step.name}"` : `job "${job.name}"`, pushGap);
			}
			for (const runText of step.runTexts) {
				scanRunCommands(runText, stepSecretVars, pushGap);
			}
		}
	}

	// Fallback line scan if the workflow was too malformed to parse any jobs/steps, so exfil gaps are never swallowed.
	if (jobs.length === 0) {
		scanRunCommands(normalized, new Set(), pushGap);
		if (SECRETS_EXPR_RE.test(normalized)) {
			const usesText = normalized.replace(/uses:[ \t]*\n[ \t]+/g, 'uses: ');
			for (const m of usesText.matchAll(/\buses:\s*([^\s'"#]+)/g)) {
				checkThirdPartyUses(m[1], true, 'workflow', pushGap);
			}
		}
	}

	const syntaxErr = validateWorkflowYaml(normalized);
	if (syntaxErr) {
		pushGap(`security fail-closed: ${syntaxErr}`);
		logSecurityFailure(syntaxErr, options);
		return { ok: false, gaps, error: syntaxErr, rollbackLatchPath: null };
	}

	return { ok: true, gaps, error: null, rollbackLatchPath: null };
}

function main() {
	const cwd = process.cwd();
	const ownerCfg = readOwnerSecurityConfig(cwd);
	const errors = [];
	if (ownerCfg.error) {
		logSecurityFailure(ownerCfg.error, { root: cwd, file: 'kit.config.json' });
		errors.push({ file: 'kit.config.json', error: ownerCfg.error });
	}

	const folder = path.join(cwd, '.github', 'workflows');
	let files = [];
	try {
		files = fs.readdirSync(folder).filter((f) => /\.ya?ml$/.test(f)).sort();
	} catch (err) {
		if (!err || err.code !== 'ENOENT') {
			const msg = `unreadable workflows directory: ${err ? err.message : 'unknown error'}`;
			logSecurityFailure(msg, { root: cwd, file: '.github/workflows' });
			errors.push({ file: '.github/workflows', error: msg });
		}
	}

	const workflows = files.map((f) => {
		const full = path.join(folder, f);
		let src;
		try {
			const st = fs.lstatSync(full);
			if (st.isSymbolicLink() || !st.isFile()) {
				throw new Error(st.isSymbolicLink() ? 'workflow is a symlink' : 'workflow path is not a regular file');
			}
			src = fs.readFileSync(full, 'utf8');
		} catch (err) {
			const msg = `unreadable workflow: ${err ? err.message : 'unknown error'}`;
			logSecurityFailure(msg, { root: cwd, file: f });
			errors.push({ file: f, error: msg });
			return { file: f, ok: false, error: msg, gaps: [`security fail-closed: ${msg}`], securityGaps: [`security fail-closed: ${msg}`], levers: [] };
		}
		const shape = shapeOf(src);
		const policy = policyShapeOf(src);
		const security = ownerCfg.enabled
			? securityShapeOf(src, { root: cwd, file: f })
			: { ok: true, gaps: [], error: null, rollbackLatchPath: null };
		if (!security.ok) {
			errors.push({ file: f, error: security.error });
		}
		return {
			file: f,
			ok: security.ok,
			error: security.error,
			levers: shape.levers,
			securityGaps: security.gaps,
			gaps: [...shape.gaps, ...policy.gaps, ...security.gaps],
		};
	});

	const gaps = workflows.reduce((n, w) => n + w.gaps.length, 0);
	const securityGaps = workflows.reduce((n, w) => n + w.securityGaps.length, 0);
	const ok = errors.length === 0;
	if (!ok) process.exitCode = 2;

	if (process.argv.includes('--json')) {
		return console.log(JSON.stringify({ ok, workflows, gaps, securityGaps, errors, rollbackLatchPath: null }, null, 2));
	}
	if (!workflows.length && ok) {
		return console.log('CI shape: no workflow in .github/workflows: start from _Templates/ci-<stack>.yml (node or python).');
	}
	console.log(`CI shape: ${gaps} gap(s) in ${workflows.length} workflow(s). Report only; nothing was changed.`);
	for (const w of workflows) {
		for (const g of w.gaps) console.log(`    ${w.file}: MISSING ${g}`);
		for (const l of w.levers) console.log(`    ${w.file}: lever ${l}`);
	}
	return undefined;
}

function isMain() {
	try {
		if (!process.argv[1]) return false;
		return fs.realpathSync.native(fileURLToPath(import.meta.url)) === fs.realpathSync.native(path.resolve(process.argv[1]));
	} catch {
		return false;
	}
}

if (isMain()) {
	try { main(); } catch (e) { console.error(`ci shape: ${e.message}`); process.exitCode = 2; }
}
