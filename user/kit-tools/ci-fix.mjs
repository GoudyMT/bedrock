#!/usr/bin/env node
// K399 U21 (patch 1.51.4): ci-fix.mjs, the only way to clear a red CI run. The state file <git common dir>/kit-ci-state.json
// (written by ci-wait.mjs) holds the red run's failing items; this script lists them, records a diagnosis for each, and
// runs the fixers of the fixable ones. Each refusal goes to stderr, exits 1, and appends {at, hook: "ci-fix", cause} to
// <git common dir>/kit-guard-open.log.
//   node user/kit-tools/ci-fix.mjs list
//   node user/kit-tools/ci-fix.mjs digest --jobs <jobs.json> --logs <dir>
//   node user/kit-tools/ci-fix.mjs digest --run <id> --repo <owner/name>
//   node user/kit-tools/ci-fix.mjs diagnose <n> --cause code|pin|env --fix "<6 or more words>" --files <a,b> [--grant <id>]
//   node user/kit-tools/ci-fix.mjs gate-yes <file> <line>
//   node user/kit-tools/ci-fix.mjs fix
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import safeSpawn from './safe-spawn.cjs';
import { readRedRunKey, RETRY_DIGEST_MAX_BYTES, validateRetryDigest } from './contracts.mjs';
import { checkM7CiMirror, runPrePushGates } from './ci-fix-gates.mjs';
import { appendEpisodeBestEffort } from './event-log.mjs';
import { formatDelivery, loadShelf, rankCards } from './memory-core.mjs';
import { checkCuratorGraduation, writeCuratedCard } from './memory-curator.mjs';
import { deriveCanonicalSessionKey, normalizeProvider } from './memory-contrib.mjs';
import { callerProvFromEnv } from './memory-episodes.mjs';
import { isMemoryKilled } from './memory-kill.mjs';
import { verifyLifecycleGuards } from './memory-lifecycle.mjs';
import { loadShardsConfig, routeCardsOverCliff, routeShardsC1, SHARD_CARD_CLIFF } from './memory-shards.mjs';
import { digest, FAILED, gitDirs, headSha, readCifix, readText, ghRun, popUpAnswer, popUpFresh, attempt2Acts } from './ci-digest.mjs';
import { askIdForGrant, assertLedgerSafe, emitAskRow, emitFindingRow, extractRuleKey, isFsSecurityError } from './drift-emit.mjs';

const req = createRequire(import.meta.url);
const lockCore = req('./lock-core.cjs');
const kitApprove = req('./kit-approve.cjs');

const CAUSES = ['code', 'pin', 'env'];
const TEST_FILE = /^tests\/.+\.test\.mjs$/;
const CI_FILE = /^(\.github|scripts)\//;
// A fixer runs one deterministic command and may change only the files listed. Its items are fixable, by item name.
const FIXERS = {
	'rule-map': { script: 'scripts/rule-map.mjs', args: ['write'], out: ['docs/rule-map.json'], fix: 'regenerate the stale rule map with node scripts/rule-map.mjs write' },
};

// NEW-4: the retry ledger every fix loop shares, <git common dir>/kit-fix-rounds.jsonl. One row is one round: a CI run is one
// round of ciFix however many items it holds, so a diagnosis adds a row only for a run the ledger has not seen. The cap is 2
// distinct runs per red streak; a reset row (written when CI goes green) starts the count again. Only this tool's own rows
// count here: loop.mjs writes its own ciFix rows for the pushes it counts, and a round seen from both sides is still one.
const LEDGER_KINDS = ['fixRound', 'ciFix', 'debugTries', 'bakeoff', 'reset'];
const LEDGER_KEYS = ['at', 'runId', 'logicalId', 'kind', 'attempt', 'limit', 'source'];
const LEDGER_MAX_BYTES = 512;
const CI_FIX_CAP = 2;
const LEDGER_FILE = 'kit-fix-rounds.jsonl';
const LOCK_FILE = 'kit-fix-rounds.lock';
// Effort Default = Medium: a red CI run this tool diagnoses is one measured medium builder failure, a row in
// <git common dir>/kit-effort-escalations.jsonl that agent-model.cjs counts toward the medium -> high unlock.
const EFFORT_FILE = 'kit-effort-escalations.jsonl';
const EFFORT_ROW_MAX = 512;
const LOCK_TRIES = 40;
const LOCK_WAIT_MS = 50;

// The CI-fix cap: limits.ciFix of the bounds file beside the shared ledger (the main checkout's .claude/bounds.json, so a linked
// worktree's own copy cannot raise it), when that is a plain file holding a whole number from 1; else the default of 2. The rows
// keep their own fixed limit (the ledger's format contract, which loop.mjs and the hook check); only the cap follows the file.
function ciCapOf(common) {
	try {
		const file = path.join(path.dirname(common), '.claude', 'bounds.json');
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) return CI_FIX_CAP;
		const n = JSON.parse(fs.readFileSync(file, 'utf8'))?.limits?.ciFix;
		return Number.isInteger(n) && n >= 1 ? n : CI_FIX_CAP;
	} catch {
		return CI_FIX_CAP;
	}
}

// The ledger's rows, or { fault } naming the first line a reader cannot trust: every non-blank line is one JSON object of
// exactly the seven keys (and a valid retry digest when it carries one), in 512 bytes, with a known kind, the limit that
// kind carries, a whole attempt from 1 and names.
function readLedger(common) {
	const file = path.join(common, LEDGER_FILE);
	let text;
	try {
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) return { fault: `${LEDGER_FILE} is a link or not a plain file` };
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		// Only a missing file is an empty ledger; a folder, a link or a read that failed is a fault the caller refuses on.
		return e.code === 'ENOENT' ? { rows: [] } : { fault: `${LEDGER_FILE} cannot be read (${e.code || e.message})` };
	}
	const rows = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trim() === '') continue;
		let r;
		try { r = JSON.parse(lines[i]); } catch { return { fault: `kit-fix-rounds.jsonl line ${i + 1} is not JSON` }; }
		const bad = (why) => ({ fault: `kit-fix-rounds.jsonl line ${i + 1} ${why}` });
		if (!r || typeof r !== 'object' || Array.isArray(r)) return bad('is not an object');
		if (Buffer.byteLength(lines[i]) > LEDGER_MAX_BYTES) return bad(`is over ${LEDGER_MAX_BYTES} bytes`);
		const keys = Object.keys(r).filter((k) => k !== 'digest');
		if (keys.length !== LEDGER_KEYS.length || !LEDGER_KEYS.every((k) => keys.includes(k))) return bad(`does not hold exactly ${LEDGER_KEYS.join(', ')}`);
		if ('digest' in r && !validateRetryDigest(r.digest).ok) return bad(`has an invalid digest (${validateRetryDigest(r.digest).errors.join('; ')})`);
		if (!LEDGER_KINDS.includes(r.kind)) return bad('has an unknown kind');
		if (r.limit !== (r.kind === 'bakeoff' ? 1 : 2)) return bad('has a limit its kind does not carry');
		if (!Number.isInteger(r.attempt) || r.attempt < 1) return bad('has no whole attempt from 1');
		for (const k of ['at', 'runId', 'logicalId', 'source']) if (typeof r[k] !== 'string' || r[k].trim() === '') return bad(`has an empty ${k}`);
		rows.push(r);
	}
	return { rows };
}

// The CI runs recorded as ciFix rounds since the last reset. R8-F6: by this tool or loop.mjs, one run counted once, so a
// round the loop logged for a run is the same round here.
function ciRounds(rows) {
	let runs = new Set();
	for (const r of rows) {
		if (r.kind === 'reset' && r.logicalId === 'ciFix') runs = new Set();
		else if (r.kind === 'ciFix') runs.add(String(r.runId));
	}
	return runs;
}

const normFile = (f) => path.posix.normalize(String(f).trim().replace(/\\/g, '/')).replace(/^(\.\/)+/, '');
const isTest = (f) => TEST_FILE.test(f.toLowerCase());
const isCi = (f) => CI_FILE.test(f.toLowerCase());
const words = (s) => String(s ?? '').trim().split(/\s+/).filter(Boolean).length;

// The owner's latest accepted pop-up that quotes one of the acts: through owner-yes.cjs's reader only (exact act span,
// one act per question, exact Yes, latest answer wins, a plain-UUID session), fresh, and spent once (no cifix line holds the
// id yet). Null when there is none; else { id, act, at }, the grant, the act it quoted and the answer time (the line's proof).
function acceptedYes(root, acts, lines) {
	const ans = popUpAnswer(acts, root);
	if (!ans || !ans.yes || !popUpFresh(ans)) return null;
	return lines.some((l) => l && l.grant === ans.id) ? null : { id: ans.id, act: ans.act, at: ans.at };
}

// The proof a line carries: for m7 passkey grants, the signed receipt; else the legacy pop-up proof.
const proofOf = (ok) => (ok && ok.receipt
	? { kind: 'm7', id: ok.id, act: ok.act, at: ok.at, receipt: ok.receipt }
	: { session: process.env.CLAUDE_CODE_SESSION_ID, id: ok.id, act: ok.act, at: ok.at });

const SPENT_LEDGER_REL = path.join('kit-guard', 'kit-approve-spent.jsonl');

function hookFaultError(message) {
	const err = new Error(message);
	err.hookFault = true;
	err.exitCode = 2;
	return err;
}

function isInsideRepoRoot(candidate, root) {
	if (!candidate || !root) return false;
	const norm = (p) => {
		const r = path.resolve(p);
		return process.platform === 'win32' ? r.toLowerCase() : r;
	};
	const rel = path.relative(norm(root), norm(candidate));
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolvePasskeyHome(root) {
	const cfgDir = process.env.CLAUDE_CONFIG_DIR;
	if (cfgDir !== undefined && cfgDir !== '') {
		if (!path.isAbsolute(cfgDir) || isInsideRepoRoot(cfgDir, root)) {
			throw hookFaultError('CLAUDE_CONFIG_DIR must be an absolute path outside the repo');
		}
		const st = fs.lstatSync(cfgDir, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isDirectory())) {
			throw hookFaultError('CLAUDE_CONFIG_DIR is a link or not a directory');
		}
		return cfgDir;
	}
	const homeDir = path.join(os.homedir(), '.claude');
	if (isInsideRepoRoot(homeDir, root)) {
		throw hookFaultError('HOME/.claude must be outside the repo');
	}
	return homeDir;
}

function readSpentChallenges(commonDir) {
	const dir = path.join(commonDir, 'kit-guard');
	const file = path.join(commonDir, SPENT_LEDGER_REL);
	const dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
		throw hookFaultError('kit-guard in git common dir is a link or not a directory');
	}
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return new Set();
	if (st.isSymbolicLink() || !st.isFile()) {
		throw hookFaultError('kit-approve-spent.jsonl is a link or not a plain file');
	}
	let raw;
	try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
		throw hookFaultError(`kit-approve-spent.jsonl cannot be read (${e.code || e.message})`);
	}
	const spent = new Set();
	const lines = raw.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].trim()) continue;
		let row;
		try { row = JSON.parse(lines[i]); } catch {
			throw hookFaultError(`kit-approve-spent.jsonl line ${i + 1} is not JSON`);
		}
		if (!row || typeof row !== 'object' || typeof row.challenge !== 'string' || !row.challenge) {
			throw hookFaultError(`kit-approve-spent.jsonl line ${i + 1} has no challenge`);
		}
		spent.add(row.challenge);
	}
	return spent;
}

function appendSpentChallenge(commonDir, receipt) {
	const dir = path.join(commonDir, 'kit-guard');
	const file = path.join(commonDir, SPENT_LEDGER_REL);
	const dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
		throw hookFaultError('kit-guard in git common dir is a link or not a directory');
	}
	if (!dirSt) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const postDir = fs.lstatSync(dir);
	if (postDir.isSymbolicLink() || !postDir.isDirectory()) {
		throw hookFaultError('kit-guard in git common dir is a link or not a directory');
	}
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (st && (st.isSymbolicLink() || !st.isFile())) {
		throw hookFaultError('kit-approve-spent.jsonl is a link or not a plain file');
	}
	const row = {
		challenge: receipt.challenge,
		act: receipt.payload.act,
		repoCommonDirSha256: receipt.payload.repoCommonDirSha256,
		baseSha: receipt.payload.baseSha,
		headSha: receipt.payload.headSha,
		spentAt: Date.now(),
	};
	try {
		fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
	} catch (e) {
		throw hookFaultError(`kit-approve-spent.jsonl could not be written (${e.code || e.message})`);
	}
}

function acceptedPasskeyYes(d, root, acts, lines) {
	const homeDir = resolvePasskeyHome(root);
	const reqState = kitApprove.isPasskeyRequired(root, { homeDir });
	if (!reqState.ok) {
		throw hookFaultError(`passkey requirement fault: ${reqState.reason}`);
	}
	if (!reqState.required) {
		return { mode: 'legacy', ok: null };
	}
	const spent = readSpentChallenges(d.common);
	const usedGrants = new Set(lines.map((l) => (l && typeof l.grant === 'string' ? l.grant : '')).filter(Boolean));
	for (const g of usedGrants) {
		if (g.startsWith('m7:')) spent.add(g.slice(3));
	}
	const hit = kitApprove.ownerActApprovalForHome(homeDir, acts, root, {
		pins: reqState.pins,
		spentChallenges: spent,
	});
	if (!hit) return { mode: 'passkey', ok: null };
	const id = `m7:${hit.challenge}`;
	if (usedGrants.has(id)) return { mode: 'passkey', ok: null };
	return {
		mode: 'passkey',
		ok: { id, act: hit.act, at: hit.approvedAt, challenge: hit.challenge, receipt: hit.receipt },
	};
}

// The origin remote's owner/name, read from the repo's config with fs; null when there is none.
function originRepo(common) {
	const cfg = readText(path.join(common, 'config')) || '';
	const m = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(cfg);
	if (!m) return null;
	const r = /[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(m[1]);
	return r ? `${r[1]}/${r[2]}` : null;
}

function parse(argv) {
	const flags = {};
	const pos = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith('--')) {
			flags[argv[i].slice(2)] = argv[i + 1];
			i++;
		} else {
			pos.push(argv[i]);
		}
	}
	return { flags, pos };
}

// A refusal: one line to stderr, one line in the fail log when the repo has a git folder, exit 1.
function refuse(root, cause, msg) {
	process.stderr.write(`ci-fix: ${msg}\n`);
	const d = root ? gitDirs(root) : null;
	if (d) {
		try {
			fs.appendFileSync(path.join(d.common, 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'ci-fix', cause })}\n`);
		} catch (e) {
			process.stderr.write(`ci-fix: the refusal could not be logged: ${e.code || e.message}\n`);
		}
	}
	return 1;
}

// The state file, read whole: a missing, empty or unreadable one throws (the caller refuses).
function readState(d) {
	const text = readText(path.join(d.common, 'kit-ci-state.json'));
	if (text === null) throw new Error('no kit-ci-state.json: run ci-wait.mjs on the pushed commit first');
	let s;
	try {
		s = JSON.parse(text);
	} catch {
		throw new Error('kit-ci-state.json is not readable JSON');
	}
	if (!s || typeof s.sha !== 'string' || !Array.isArray(s.failed)) throw new Error('kit-ci-state.json has no sha and no failed list');
	return s;
}

// The commit the shelf is trusted from: the merge-base of HEAD with the default branch (the remote's first), or '' when
// there is none, so the shelf is never read from the working tree or from the branch's own commits.
function trustedBase(root) {
	for (const ref of ['origin/main', 'main', 'origin/master', 'master']) {
		const r = spawnSync('git', ['-C', root, '-c', 'core.fsmonitor=false', 'merge-base', 'HEAD', ref], { encoding: 'utf8', timeout: 60000, windowsHide: true, cwd: path.dirname(process.execPath), env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
		const sha = r.status === 0 ? r.stdout.trim() : '';
		if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
	}
	return '';
}

const DEFAULT_SHARDS_CONFIG = Object.freeze({
	version: 1,
	cardCliffThreshold: SHARD_CARD_CLIFF,
	shards: [
		{ id: 'kit', name: 'kit', globs: ['scripts/**', 'user/**', 'project/**', 'rules/**', '.githooks/**'], priority: 10 },
		{ id: 'project', name: 'project', globs: ['**/*'], priority: 1 },
	],
});

function resolveShardsCfg(root, shardsConfig, shardsConfigPath) {
	if (shardsConfig && typeof shardsConfig === 'object') return shardsConfig;
	const candidate = shardsConfigPath
		? path.resolve(root, shardsConfigPath)
		: path.join(root, '.claude', 'shards.json');
	if (fs.existsSync(candidate)) return loadShardsConfig(candidate);
	return DEFAULT_SHARDS_CONFIG;
}

/**
 * #176 C1 smart memory shard routing + >740 card cliff partitioning for ci-fix.
 */
export function routeCiFixMemoryShards({ root = process.cwd(), cards = [], files = [], shardsConfig = null, shardsConfigPath = null } = {}) {
	const cfg = resolveShardsCfg(path.resolve(root), shardsConfig, shardsConfigPath);
	const route = Array.isArray(files) && files.length > 0
		? routeShardsC1({ files }, cfg, { cardCount: Array.isArray(cards) ? cards.length : 0 })
		: { ok: true, fenced: false, shard: 'project', routes: [], sharded: Array.isArray(cards) && cards.length > SHARD_CARD_CLIFF };
	if (Array.isArray(cards) && cards.length > SHARD_CARD_CLIFF) {
		const partitioned = routeCardsOverCliff(cards, cfg);
		return { ...partitioned, route };
	}
	return {
		ok: route.ok,
		totalCards: Array.isArray(cards) ? cards.length : 0,
		overCliff: false,
		shardCount: 1,
		shards: { [route.shard || 'project']: { cards: Array.isArray(cards) ? cards : [], bytes: 0, splitFrom: null } },
		route,
	};
}

/**
 * #182 Diagnose/M4b/M8 gate verifier for ci-fix.mjs.
 */
export function checkCiFixGates({ root = process.cwd(), baseSha = null, headRef = 'HEAD', changedFiles = null, receipt = null, receiptPath = null, key = null, consumeM8Nonce = false, nowMs = Date.now() } = {}) {
	const absRoot = path.resolve(root);
	const resolvedBase = baseSha || trustedBase(absRoot);
	if (!resolvedBase) {
		return { ok: false, baseSha: null, gates: {}, error: 'cannot resolve baseSha for ci-fix gates' };
	}
	const res = runPrePushGates(absRoot, {
		baseSha: resolvedBase,
		headRef,
		receipt,
		receiptPath,
		key,
		changedFiles,
		consumeM8Nonce,
		nowMs,
	});
	const m7 = fs.existsSync(path.join(absRoot, '.github', 'workflows', 'ci.yml'))
		? checkM7CiMirror(absRoot)
		: { ok: true, gate: 'M7', skipped: true, scripts: [], missing: [] };
	return { ...res, gates: { ...res.gates, M7: m7 }, baseSha: resolvedBase };
}

/**
 * U7 + U8 carry-over: gate any curator auto-write path in ci-fix on checkCuratorGraduation
 * (10-run soak log + verified graduation receipt) AND fail-closed canary/intent guards.
 * Never accepts caller-supplied keyPath or now; always binds explicit non-wildcard requiredScope,
 * derives repoRoot+commonDir from git, and passes killOpts.
 */
function readOwnerMemoryGuardsConfig(repoRoot) {
	for (const ref of ['origin/main', 'main', 'HEAD']) {
		const rev = safeSpawn.gitRead(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' });
		if (rev.status !== 0 || !rev.stdout.trim()) continue;
		const shown = safeSpawn.gitRead(repoRoot, ['show', `${rev.stdout.trim()}:kit.config.json`], { encoding: 'utf8' });
		if (shown.status !== 0 || !shown.stdout) return { ok: true, requireCanary: false, requireIntent: false };
		try {
			const cfg = JSON.parse(shown.stdout);
			const mg = cfg && typeof cfg === 'object' && cfg.memoryGuards && typeof cfg.memoryGuards === 'object' ? cfg.memoryGuards : null;
			return {
				ok: true,
				requireCanary: Boolean(mg && mg.requireCanary === true),
				requireIntent: Boolean(mg && mg.requireIntent === true),
			};
		} catch {
			return { ok: false, code: 'CONFIG_FAULT', reason: `corrupt kit.config.json at ${ref}` };
		}
	}
	return { ok: true, requireCanary: false, requireIntent: false };
}

export function guardedCuratorAutoWrite(opts = {}) {
	if (!opts || typeof opts !== 'object') {
		return { ok: false, blocked: true, code: 'INVALID_OPTIONS', reason: 'options object is required' };
	}
	if ((Object.prototype.hasOwnProperty.call(opts, 'keyPath') && opts.keyPath !== undefined)
		|| (Object.prototype.hasOwnProperty.call(opts, 'now') && opts.now !== undefined)) {
		return { ok: false, blocked: true, code: 'FORBIDDEN_CALLER_OVERRIDE', reason: 'caller-supplied keyPath or now is forbidden' };
	}
	const requiredScope = opts.requiredScope !== undefined && opts.requiredScope !== null
		? String(opts.requiredScope)
		: 'ci-fix:curator-write';
	if (!requiredScope.trim() || requiredScope !== requiredScope.trim() || requiredScope.includes('*')) {
		return { ok: false, blocked: true, code: 'WILDCARD_SCOPE_REJECTED', reason: 'explicit non-wildcard requiredScope is required' };
	}
	const d = gitDirs(path.resolve(opts.root || process.cwd()));
	if (!d) {
		return { ok: false, blocked: true, code: 'MISSING_GIT_CONTEXT', reason: 'not inside a git repository' };
	}
	const repoRoot = d.root;
	const commonDir = d.common;
	const claudeHome = opts.claudeHome || null;
	if (isMemoryKilled({ repoRoot, claudeHome })) {
		return { ok: false, blocked: true, code: 'MEMORY_KILLED', reason: 'memory delivery and curator writes are killed' };
	}
	const ownerCfg = readOwnerMemoryGuardsConfig(repoRoot);
	if (!ownerCfg.ok) {
		return { ok: false, blocked: true, code: ownerCfg.code, reason: ownerCfg.reason };
	}
	const scopeSlug = requiredScope.replace(/[^a-zA-Z0-9._-]+/g, '_');
	const canaryPath = opts.canaryReceiptPath ? path.resolve(opts.canaryReceiptPath) : path.join(commonDir, 'kit-memory', 'canary-receipt.json');
	const intentPath = opts.intentPath ? path.resolve(opts.intentPath) : path.join(commonDir, 'kit-memory', `owner-intent-${scopeSlug}.json`);
	const hasCanary = Boolean(fs.lstatSync(canaryPath, { throwIfNoEntry: false }));
	const hasIntent = Boolean(fs.lstatSync(intentPath, { throwIfNoEntry: false }));
	const needCanary = Boolean(hasCanary || opts.requireCanary === true || ownerCfg.requireCanary);
	const needIntent = Boolean(hasIntent || opts.requireIntent === true || ownerCfg.requireIntent);
	if (needCanary || needIntent) {
		const expectedHeadSha = headSha(repoRoot) || '';
		const guard = verifyLifecycleGuards({
			repoRoot,
			commonDir,
			claudeHome,
			expectedHeadSha,
			requiredScope,
			requireCanary: needCanary,
			requireIntent: needIntent,
			canaryReceiptPath: needCanary ? canaryPath : undefined,
			intentPath: needIntent ? intentPath : undefined,
			killOpts: { repoRoot, claudeHome },
		});
		if (!guard.ok) {
			return { ok: false, blocked: true, code: guard.code || 'MEMORY_GUARD_DENIED', reason: guard.reason, guard };
		}
	}
	if (!opts.receiptPath || typeof opts.receiptPath !== 'string') {
		return { ok: false, blocked: true, code: 'MISSING_GRADUATION_RECEIPT', reason: '10-run shadow graduation receipt path is required' };
	}
	const signingKey = readRedRunKey([repoRoot, commonDir], claudeHome ? { claudeHome: String(claudeHome) } : {});
	if (!signingKey) {
		return { ok: false, blocked: true, code: 'MISSING_SIGNING_KEY', reason: 'red-run.key missing; cannot verify curator graduation or sign L3 write' };
	}
	const grad = checkCuratorGraduation({
		logPath: opts.logPath,
		key: signingKey,
		receiptPath: opts.receiptPath,
		stopAt: commonDir,
	});
	if (!grad.graduated) {
		return { ok: false, blocked: true, code: 'CURATOR_NOT_GRADUATED', reason: grad.reason || 'curator has not graduated 10-run soak', grad };
	}
	const caller = callerProvFromEnv(process.env);
	const callerProv = caller ? normalizeProvider(caller.provider) : null;
	const callerSessionKey = caller ? deriveCanonicalSessionKey(caller.provider, caller.sessionId) : null;
	return writeCuratedCard({
		l3Path: opts.l3Path,
		card: opts.card,
		key: signingKey,
		stopAt: commonDir,
		callerSessionKey,
		callerRole: 'ci-fixer',
		callerProv,
	});
}

// Stage-1 active memory delivery for ci-fix CLI (<= 900 B, +0 B on cold/miss, 0 B when killed, exit 2 on tamper).
export function deliverCiFixMemory({ root, commonDir, files = [], fps = [], text = '', claudeHome = null, seenIds = null, sessionBytesUsed = 0 } = {}) {
	if (!root) return { text: '', bytes: 0, delivered: [] };
	if (isMemoryKilled({ repoRoot: root, claudeHome })) {
		return { text: '', bytes: 0, delivered: [] };
	}
	const baseSha = trustedBase(root);
	if (!baseSha) return { text: '', bytes: 0, delivered: [] };
	const shelf = loadShelf({ repoRoot: root, commonDir, baseSha });
	let pool = shelf.cards;
	if (pool.length > SHARD_CARD_CLIFF && Array.isArray(files) && files.length > 0) {
		const routed = routeCiFixMemoryShards({ root, cards: pool, files });
		if (routed.ok && routed.route && routed.route.shard) {
			const prefix = routed.route.shard;
			const picked = [];
			for (const [name, bucket] of Object.entries(routed.shards)) {
				if (name === prefix || name.startsWith(`${prefix}_part-`) || name.startsWith(`${prefix}--`)) {
					picked.push(...bucket.cards);
				}
			}
			if (picked.length > 0) pool = picked;
		}
	}
	const ranked = rankCards(pool, { files, fps, text });
	return formatDelivery(ranked, { stage: 'cli', seenIds, sessionBytesUsed });
}

function cmdList(d, root) {
	let s;
	try {
		s = readState(d);
	} catch (e) {
		return refuse(root, 'list', e.message);
	}
	const out = [`CI run ${s.run} on ${s.sha.slice(0, 12)}: ${s.verdict}, settled: ${s.settled === false ? 'no' : 'yes'}`];
	const head = headSha(root);
	if (head !== s.sha) out.push(`note: this state is for ${s.sha.slice(0, 12)}, not HEAD: run ci-wait.mjs on HEAD`);
	if (s.settled === false) out.push('wait for settle before pushing: the run has not ended; do not push yet');
	for (const it of s.failed) out.push(`${it.n}  ${it.key}  [${it.kind}]  ${it.message}`);
	if (s.failed.length === 0) out.push('no failing items');
	// The prior CI rounds' digests since the last green, so the next fix does not repeat a failed one.
	const ledger = readLedger(d.common);
	if (ledger.fault) out.push(`note: ${ledger.fault}, so the prior attempts cannot be listed`);
	else {
		let rounds = [];
		for (const r of ledger.rows) {
			if (r.kind === 'reset' && r.logicalId === 'ciFix') rounds = [];
			else if (r.kind === 'ciFix' && r.digest) rounds.push(r.digest);
		}
		for (const g of rounds) out.push(`prior attempt ${g.attempt}: diff ${g.diffSha} at ${g.loc}; failed: ${g.fail}; tried: ${g.hyp} (${g.ref})`);
	}
	if (s.failed.length > 0) {
		const failFiles = [...new Set(s.failed.map((it) => normFile(it.file || '')).filter(Boolean))];
		const failFps = [...new Set(s.failed.map((it) => String(it.key || it.name || '')).filter(Boolean))];
		try {
			const mem = deliverCiFixMemory({ root, commonDir: d.common, files: failFiles, fps: failFps });
			if (mem.bytes > 0) out.push(`memory:\n${mem.text}`);
		} catch (e) {
			if (e && e.exitCode === 2 && e.hookFault) {
				refuse(root, 'list-memory', e.message);
				return 2;
			}
			throw e;
		}
	}
	process.stdout.write(`${out.join('\n')}\n`);
	return 0;
}

// A job's log, kept to its last 256 KB: the failure is at the end, and a runner or billing failure item reads only a tail.
const LOG_TAIL = 256 * 1024;
const bounded = (text) => (typeof text === 'string' ? text.slice(-LOG_TAIL) : text);

// The check runs of the run's head commit, so a check that is no job of the run (CodeQL's) reaches the digest (K425):
// { checks } as the digest reads them, or { checksUnread: why } when any of the reads fails, never an empty list for it.
// gh api takes no -R, so each of its paths names the repo itself.
function readChecks(run, repo, jobs) {
	const ask = (args, what) => {
		const r = ghRun(args);
		if (r.status !== 0) throw new Error(`gh could not read ${what}`);
		try {
			return JSON.parse(r.stdout);
		} catch {
			throw new Error(`gh gave no readable ${what}`);
		}
	};
	try {
		const sha = String(ask(['run', 'view', run, '-R', repo, '--json', 'headSha'], "the run's head commit")?.headSha || '');
		if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('gh named no head commit for the run');
		const list = ask(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`], 'the check runs');
		if (!Array.isArray(list?.check_runs)) throw new Error('gh gave no check_runs list');
		if (list.total_count > list.check_runs.length) throw new Error(`only ${list.check_runs.length} of ${list.total_count} check runs came back`);
		const jobNames = new Set((Array.isArray(jobs) ? jobs : []).map((j) => j && j.name));
		const checks = list.check_runs.map((c) => ({ id: c.id, name: c.name, conclusion: c.conclusion, output: c.output || {} }));
		// Annotations are read only for a failed check the digest will list: one no job of the run names.
		for (const c of checks) {
			if (FAILED.includes(c.conclusion) && !jobNames.has(c.name) && Number.isInteger(c.id) && c.output.annotations_count > 0) {
				c.annotations = ask(['api', `repos/${repo}/check-runs/${c.id}/annotations`], `the annotations of ${c.name}`);
			}
		}
		return { checks };
	} catch (e) {
		return { checksUnread: e.message };
	}
}

function cmdDigest(root, argv, d) {
	const { flags } = parse(argv);
	let prior;
	try {
		prior = new Set(readCifix(root).lines.map((l) => l && l.key));
	} catch (e) {
		return refuse(root, 'digest', e.message);
	}
	let doc;
	let readLog;
	if (flags.jobs) {
		const text = readText(flags.jobs);
		if (text === null) return refuse(root, 'digest', `cannot read the jobs file ${flags.jobs}`);
		try {
			doc = JSON.parse(text);
		} catch {
			return refuse(root, 'digest', `the jobs file ${flags.jobs} is not readable JSON`);
		}
		const logs = flags.logs || path.dirname(flags.jobs);
		readLog = (job) => bounded(job.log ? readText(path.join(logs, String(job.log))) : '');
	} else {
		// No flags: the run is the state's and the repo is origin's (F12).
		let stateRun = null;
		try { stateRun = d ? readState(d).run : null; } catch { stateRun = null; }
		const run = flags.run ?? (stateRun === null || stateRun === undefined ? undefined : String(stateRun));
		const repo = flags.repo ?? (d ? originRepo(d.common) : null);
		if (!/^\d+$/.test(String(run || '')) || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(String(repo || ''))) {
			return refuse(root, 'digest', 'digest needs --jobs <file> --logs <dir>, or --run <id> --repo <owner/name>');
		}
		const r = ghRun(['run', 'view', String(run), '-R', repo, '--json', 'jobs']);
		try {
			doc = r.status === 0 ? JSON.parse(r.stdout) : null;
		} catch {
			doc = null;
		}
		if (!doc) return refuse(root, 'digest', 'the jobs of the run could not be read from gh');
		Object.assign(doc, readChecks(String(run), String(repo), doc.jobs));
		readLog = (job) => {
			const g = ghRun(['run', 'view', String(run), '-R', repo, '--log-failed', '--job', String(job.databaseId ?? job.id)]);
			return g.status === 0 ? bounded(g.stdout) : null;
		};
	}
	process.stdout.write(`${JSON.stringify(digest(doc, readLog, prior))}\n`);
	return 0;
}

// Every file of a diagnosis must sit inside the cause's class: code = source, pin = that test's own file, env = CI or setup.
function causeFault(cause, files, item) {
	const itemFile = normFile(item.file || '');
	if (cause === 'code') return files.every((f) => !isTest(f) && !isCi(f)) ? null : 'code: files must be source files, with no test file and no CI or setup file';
	if (cause === 'pin') {
		return isTest(itemFile) && files.every((f) => f.toLowerCase() === itemFile.toLowerCase()) ? null : `pin: files must be only that test's own file, ${itemFile || 'none named'}`;
	}
	return files.every(isCi) ? null : 'env: files must be CI or setup files (.github or scripts)';
}

// The ledger row of one CI round, its logicalId cut by whole characters until the serialized row fits the line limit (a long
// or multi-byte item key would otherwise write a row every reader refuses); null when even an empty id cannot fit.
function ledgerRow(runId, key, attempt, digest) {
	const row = { at: new Date().toISOString(), runId, logicalId: '', kind: 'ciFix', attempt, limit: CI_FIX_CAP, source: 'ci-fix', ...(digest ? { digest } : {}) };
	const chars = Array.from(String(key).slice(0, 200));
	while (chars.length > 0) {
		row.logicalId = chars.join('');
		if (Buffer.byteLength(JSON.stringify(row)) <= LEDGER_MAX_BYTES) return row;
		chars.pop();
	}
	return null;
}

// Intake #1 Row 4: the retry digest of one CI round, { attempt, diffSha, hyp, fail, loc, ref }, folded to 200 bytes so the next
// round's brief names what this one changed, guessed and hit. hyp, fail and ref are cut, the longest first; loc is never cut,
// so its file:line stays whole. null when the item names no file:line or the digest still fails the contract.
function retryDigest(root, attempt, fix, item, runId) {
	if (typeof item.file !== 'string' || item.file === '' || !Number.isInteger(item.line)) return null;
	const diff = safeSpawn.gitRead(root, ['diff', 'HEAD'], { encoding: 'utf8' });
	const ascii = (s) => String(s ?? '').replace(/[^\x20-\x7e]/g, '?');
	const d = { attempt, diffSha: crypto.createHash('sha256').update(diff.status === 0 ? diff.stdout : '').digest('hex').slice(0, 12), hyp: ascii(fix), fail: ascii(item.message || item.name), loc: ascii(`${item.file}:${item.line}`), ref: `run ${ascii(runId)}` };
	while (Buffer.byteLength(JSON.stringify(d)) > RETRY_DIGEST_MAX_BYTES) {
		const key = ['hyp', 'fail', 'ref'].reduce((a, k) => (d[k].length > d[a].length ? k : a));
		if (d[key].length <= 1) break;
		const over = Buffer.byteLength(JSON.stringify(d)) - RETRY_DIGEST_MAX_BYTES;
		d[key] = d[key].slice(0, Math.max(1, d[key].length - over)).trimEnd() || d[key].slice(0, 1);
	}
	return validateRetryDigest(d).ok ? d : null;
}

// The escalation log's problem, or null: a missing or plain file is fine; a link or a folder is never written through.
function effortLogFault(common) {
	const st = fs.lstatSync(path.join(common, EFFORT_FILE), { throwIfNoEntry: false });
	return st && (st.isSymbolicLink() || !st.isFile()) ? `${EFFORT_FILE} is a link or not a plain file` : null;
}

// Runs fn holding <git common dir>/kit-fix-rounds.lock via lock-core.cjs (kind 'ci-fix').
// Returns fn's value, or null when the lock stays held; propagates hookFault (exitCode 2) on symlink or latch faults.
function withLedgerLock(common, fn) {
	try {
		return lockCore.withLock({ common, name: LOCK_FILE, kind: 'ci-fix', waitMs: LOCK_TRIES * LOCK_WAIT_MS }, fn);
	} catch (e) {
		if (e && e.code === 'LOCK_HELD') return null;
		throw e;
	}
}

function cmdDiagnose(d, root, argv) {
	const { flags, pos } = parse(argv);
	let s;
	try {
		s = readState(d);
	} catch (e) {
		return refuse(root, 'diagnose', e.message);
	}
	const head = headSha(root);
	if (head === null || s.sha !== head) return refuse(root, 'diagnose', `the state is for ${s.sha.slice(0, 12)}, not HEAD: run ci-wait.mjs on HEAD`);
	const n = /^[1-9]\d*$/.test(pos[0] || '') ? Number(pos[0]) : NaN;
	const item = s.failed.find((i) => i && i.n === n);
	if (!item) return refuse(root, 'diagnose', `item ${pos[0] ?? ''} is not in the run's failed list (ci-fix.mjs list)`);
	const cause = flags.cause;
	if (!CAUSES.includes(cause)) return refuse(root, 'diagnose', `cause ${cause} is not code, pin or env`);
	const fix = String(flags.fix ?? '').trim();
	if (words(fix) < 6) return refuse(root, 'diagnose', `the fix has ${words(fix)} words: 6 or more name what changes`);
	const raw = String(flags.files ?? '').split(',').map((x) => x.trim()).filter(Boolean);
	if (raw.length === 0) return refuse(root, 'diagnose', 'name the files with --files <a,b>');
	const files = raw.map(normFile);
	if (files.some((f) => f === '' || f === '.' || f.startsWith('../') || f.startsWith('/') || /^[a-z]:/i.test(f))) return refuse(root, 'diagnose', 'a file is outside the repo');
	const fault = causeFault(cause, files, item);
	if (fault) return refuse(root, 'diagnose', `${fault}; got ${files.join(', ')}`);
	let cf;
	try {
		cf = readCifix(root);
	} catch (e) {
		return refuse(root, 'diagnose', e.message);
	}
	if (cf.version === null) return refuse(root, 'diagnose', 'no VERSION file: there is no build record to write the diagnosis in');
	// The read, the cap check and the append are one step under a short lock, so two diagnoses at once cannot both pass a cap of one more.
	const cap = ciCapOf(d.common);
	const thisRun = String(s.run);
	let attempt;
	let ok = null;
	let grant = '';
	let line;
	let locked;
	try {
		locked = withLedgerLock(d.common, () => {
			const ledger = readLedger(d.common);
			if (ledger.fault) return refuse(root, `kit-fix-rounds: ${ledger.fault}`, `${ledger.fault}: the retry count cannot be trusted, so nothing is diagnosed`);
			const effortFault = effortLogFault(d.common);
			if (effortFault) return refuse(root, `kit-effort-escalations: ${effortFault}`, `${effortFault}: the measured failure cannot be kept, so nothing is diagnosed`);
			const rounds = ciRounds(ledger.rows);
			if (!rounds.has(thisRun) && rounds.size >= cap) return refuse(root, 'diagnose', `the CI-fix cap is ${cap} rounds and ${rounds.size} are used: a third red run is the owner's call`);
			const earlier = cf.lines.filter((l) => l && l.key === item.key && l.run !== s.run);
			if (earlier.length >= 2) return refuse(root, 'diagnose', `${item.key} was diagnosed twice before: a third attempt is the owner's call`);
			attempt = earlier.length + 1;
			grant = typeof flags.grant === 'string' ? flags.grant.trim() : '';
			if (attempt === 2 && !grant) return refuse(root, 'diagnose', `${item.key} was diagnosed in an earlier run: attempt 2 needs --grant <id> (the owner's yes)`);
			// The grant is the id of the owner's accepted passkey tap (when required) or pop-up quoting this item's key (F6).
			if (attempt === 2) {
				const pk = acceptedPasskeyYes(d, root, attempt2Acts(item.key), cf.lines);
				if (pk.mode === 'passkey') {
					ok = pk.ok;
					if (!ok || ok.id !== grant) return refuse(root, 'diagnose', `grant ${grant} is not a fresh unspent passkey owner-act quoting ${item.key}: tap passkey first`);
				} else {
					ok = acceptedYes(root, attempt2Acts(item.key), cf.lines);
					if (!ok || ok.id !== grant) return refuse(root, 'diagnose', `grant ${grant} is not an accepted pop-up from the owner quoting ${item.key}: ask first`);
				}
			}
			line = { run: s.run, key: item.key, cause, fix, files, attempt, ...(grant ? { grant } : {}), ...(ok ? { proof: proofOf(ok) } : {}) };
			try {
				assertLedgerSafe(root, 'findings');
				if (attempt === 2 && ok) assertLedgerSafe(root, 'asks');
			} catch (e) {
				return refuse(root, 'drift-emit', e.message);
			}
			if (!rounds.has(thisRun)) {
				const row = ledgerRow(thisRun, item.key, rounds.size + 1, retryDigest(root, rounds.size + 1, fix, item, thisRun));
				if (row === null) return refuse(root, 'diagnose', 'the ledger row cannot be kept inside 512 bytes: nothing is diagnosed');
				try {
					fs.appendFileSync(path.join(d.common, LEDGER_FILE), `${JSON.stringify(row)}\n`);
				} catch (e) {
					return refuse(root, 'kit-fix-rounds: write', `${LEDGER_FILE} could not be written: ${e.code || e.message}`);
				}
				// One red run is one measured failure: its row is written once, with the round's ledger row.
				const effort = JSON.stringify({ at: new Date().toISOString(), headSha: head, role: 'builder', effort: 'medium', failureClass: 'ci-red', runId: thisRun });
				// R2-F8: the hook or the loop may have written this run's row already; it is one failure, written once.
				const effortFile = path.join(d.common, EFFORT_FILE);
				const seen = fs.existsSync(effortFile) && fs.readFileSync(effortFile, 'latin1').split('\n').some((l) => { try { return String(JSON.parse(l).runId) === thisRun; } catch { return false; } });
				if (!seen && /^[0-9a-f]{40}$/.test(head) && Buffer.byteLength(effort) <= EFFORT_ROW_MAX && /^[\x20-\x7e]+$/.test(effort)) {
					try {
						fs.appendFileSync(path.join(d.common, EFFORT_FILE), `${effort}\n`);
					} catch (e) {
						process.stderr.write(`ci-fix: note: the measured failure row was not written (${e.code || e.message})\n`);
					}
				}
				// #192 C2: the round as one episode row, best effort (a fault of the episode log never changes a diagnosis).
				appendEpisodeBestEffort(d.common, { kind: 'ci-fix', stage: 'diagnose', attempt: rounds.size + 1, ...(/^[0-9a-f]{40}$/.test(head) ? { head } : {}) });
			}
			if (ok && ok.receipt) {
				appendSpentChallenge(d.common, ok.receipt);
			}
			fs.mkdirSync(path.dirname(cf.file), { recursive: true });
			fs.appendFileSync(cf.file, `${JSON.stringify(line)}\n`);
			try {
				const sig = `${item.key} ${cause} ${fix}`;
				emitFindingRow(root, { id: `CI-${cf.version}-${s.run}-${item.n}`, build: cf.version, evRef: `ci-run-${s.run}`, stage: 'ci', severity: attempt >= 2 ? 'high' : 'medium', verdict: 'confirmed', guardTarget: files[0] || '-', category: cause === 'pin' ? 'test-pin' : undefined, ruleKey: extractRuleKey(sig), signature: sig });
				if (attempt === 2 && ok) emitAskRow(root, { id: askIdForGrant(cf.version, ok.id), build: cf.version, evRef: `ci-run-${s.run}`, kind: 'ruling', askText: ok.act, rootCause: fix, guardTarget: files[0] || '-', ruleKey: extractRuleKey(item.key) });
			} catch (e) {
				if (isFsSecurityError(e)) return refuse(root, 'drift-emit', e.message);
				process.stderr.write(`ci-fix: note: the drift ledger row was not written (${e.code || e.message})\n`);
			}
			return 0;
		});
	} catch (e) {
		if (e && e.hookFault && e.exitCode === 2) {
			refuse(root, 'diagnose', e.message);
			return 2;
		}
		return refuse(root, 'diagnose', e && e.message ? e.message : String(e));
	}
	if (locked === null) return refuse(root, 'diagnose', `${LOCK_FILE} is held by another diagnosis: nothing is diagnosed, try again`);
	if (locked !== 0) return locked;
	process.stdout.write(`${item.name}: ${cause}, ${fix}\n`);
	// An early diagnosis is wanted; a push before the matrix ends restarts it (U6).
	if (s.settled === false) process.stdout.write('wait for settle before pushing: the run has not ended; do not push yet\n');
	try {
		const mem = deliverCiFixMemory({ root, commonDir: d.common, files, fps: [item.key], text: fix });
		if (mem.bytes > 0) process.stdout.write(`memory:\n${mem.text}\n`);
	} catch (e) {
		if (e && e.exitCode === 2 && e.hookFault) {
			refuse(root, 'diagnose-memory', e.message);
			return 2;
		}
		throw e;
	}
	return 0;
}

// The files git reports as changed or new in the working tree; null when git cannot say.
function changedFiles(root) {
	const a = safeSpawn.gitRead(root, ['diff', '--name-only'], { encoding: 'utf8' });
	const b = safeSpawn.gitRead(root, ['ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' });
	if (a.status !== 0 || b.status !== 0) return null;
	return [...new Set([...a.stdout.split('\n'), ...b.stdout.split('\n')].map((x) => x.trim()).filter(Boolean).map(normFile))];
}

// Writes the gate's owner-yes line for one gate-line change, only with the owner's accepted pop-up quoting that line; else refuses
// and logs (F5). The line's key is gate:<file>:<trimmed new line>, its grant the pop-up's id.
function cmdGateYes(d, root, argv) {
	const file = normFile(argv[0] || '');
	const line = String(argv[1] ?? '').trim();
	if (!file || file.startsWith('../') || line === '') return refuse(root, 'gate-yes', 'gate-yes needs <file> <line>');
	let cf;
	try {
		cf = readCifix(root);
	} catch (e) {
		return refuse(root, 'gate-yes', e.message);
	}
	if (cf.version === null) return refuse(root, 'gate-yes', 'no VERSION file: there is no build record to write the owner-yes line in');
	let run = 0;
	let named = [];
	let bareOk = false;
	let stateSha = null;
	try {
		const s = readState(d);
		run = s.run ?? 0;
		stateSha = s.sha;
		named = s.failed.map((i) => normFile((i && i.file) || ''));
		// Ruling 5: the bare-line act counts only for a red state of the current head; the full act always counts.
		bareOk = s.verdict === 'red' && s.sha === headSha(root);
	} catch { run = 0; }
	// The act names the file and the line. A pop-up that quotes the line alone binds to a file only when the red run's own
	// failing item names that file (the gate item the change answers), and only for the red state of HEAD.
	const acts = [`ci-fix gate-yes ${file}:${line}`, ...(bareOk && named.includes(file) ? [line] : [])];
	let pk;
	try {
		pk = acceptedPasskeyYes(d, root, acts, cf.lines);
	} catch (e) {
		if (e && e.hookFault && e.exitCode === 2) {
			refuse(root, 'gate-yes', e.message);
			return 2;
		}
		return refuse(root, 'gate-yes', e && e.message ? e.message : String(e));
	}
	let ok = null;
	if (pk.mode === 'passkey') {
		ok = pk.ok;
		if (ok === null) return refuse(root, 'gate-yes', `no fresh unspent passkey owner-act quotes \`ci-fix gate-yes ${file}:${line}\`: tap passkey first`);
	} else {
		ok = acceptedYes(root, acts, cf.lines);
		if (ok === null) return refuse(root, 'gate-yes', `no fresh accepted pop-up from the owner quotes \`ci-fix gate-yes ${file}:${line}\`: ask first`);
	}
	// A bare-line proof carries the file it binds to and the CI state's head at write time; closeout accepts it only for that file.
	const proof = ok.act === line ? { ...proofOf(ok), file, sha: stateSha } : proofOf(ok);
	const rec = { run, key: `gate:${file}:${line}`, cause: 'env', fix: 'the owner accepted this gate line change', files: [file], attempt: 1, grant: ok.id, proof };
	let lockedGate;
	try {
		lockedGate = withLedgerLock(d.common, () => {
			try {
				assertLedgerSafe(root, 'asks');
			} catch (e) {
				return refuse(root, 'drift-emit', e.message);
			}
			if (ok.receipt) {
				appendSpentChallenge(d.common, ok.receipt);
			}
			fs.mkdirSync(path.dirname(cf.file), { recursive: true });
			fs.appendFileSync(cf.file, `${JSON.stringify(rec)}\n`);
			try {
				emitAskRow(root, { id: askIdForGrant(cf.version, ok.id), build: cf.version, evRef: `gate-${run}`, kind: 'ruling', askText: ok.act, rootCause: `owner approved gate line change in ${file}`, guardTarget: file, ruleKey: extractRuleKey(rec.key) });
			} catch (e) {
				if (isFsSecurityError(e)) return refuse(root, 'drift-emit', e.message);
				process.stderr.write(`ci-fix: note: the drift ledger row was not written (${e.code || e.message})\n`);
			}
			return 0;
		});
	} catch (e) {
		if (e && e.hookFault && e.exitCode === 2) {
			refuse(root, 'gate-yes', e.message);
			return 2;
		}
		return refuse(root, 'gate-yes', e && e.message ? e.message : String(e));
	}
	if (lockedGate === null) return refuse(root, 'gate-yes', `${LOCK_FILE} is held by another command: nothing is written, try again`);
	if (lockedGate !== 0) return lockedGate;
	process.stdout.write(`owner-yes written for ${rec.key}\n`);
	return 0;
}

function cmdFix(d, root) {
	let s;
	try {
		s = readState(d);
	} catch (e) {
		return refuse(root, 'fix', e.message);
	}
	const head = headSha(root);
	if (head === null || s.sha !== head) return refuse(root, 'fix', `the state is for ${s.sha.slice(0, 12)}, not HEAD: run ci-wait.mjs on HEAD`);
	if (s.settled === false) return refuse(root, 'fix', 'the run has not ended (the state is provisional): wait for ci-wait.mjs on HEAD to settle, then fix');
	const fixable = s.failed.filter((i) => i && i.kind === 'fixable');
	if (fixable.length === 0) {
		process.stdout.write('no fixable items: diagnose the others with ci-fix.mjs diagnose\n');
		return 0;
	}
	let cf;
	try {
		cf = readCifix(root);
	} catch (e) {
		return refuse(root, 'fix', e.message);
	}
	const allowed = new Set();
	const ran = new Set();
	for (const it of fixable) {
		const fx = FIXERS[it.name];
		if (!fx) return refuse(root, 'fix', `no fixer for ${it.key}: diagnose it instead`);
		if (ran.has(fx.script)) continue;
		ran.add(fx.script);
		const script = path.join(root, fx.script);
		if (!fs.existsSync(script)) return refuse(root, 'fix', `${fx.script} is missing`);
		const r = spawnSync(process.execPath, [script, ...fx.args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120000 });
		if (r.status !== 0) return refuse(root, 'fix', `node ${fx.script} ${fx.args.join(' ')} exited ${r.status}: ${String(r.stderr || '').trim().split('\n')[0]}`);
		for (const f of fx.out) allowed.add(f);
	}
	const changed = changedFiles(root);
	if (changed === null) return refuse(root, 'fix', 'git could not list the changed files');
	if (changed.length === 0) return refuse(root, 'fix', 'the fixers changed nothing: the red is not a stale file any more');
	const stray = changed.filter((f) => !allowed.has(f));
	if (stray.length) return refuse(root, 'fix', `the fixers changed ${stray.join(', ')}, outside their files: nothing committed`);
	const lines = fixable.map((it) => ({ run: s.run, key: it.key, cause: 'code', fix: FIXERS[it.name].fix, files: FIXERS[it.name].out, attempt: 1 }));
	fs.mkdirSync(path.dirname(cf.file), { recursive: true });
	for (const l of lines) fs.appendFileSync(cf.file, `${JSON.stringify(l)}\n`);
	const record = path.relative(root, cf.file).split(path.sep).join('/');
	const add = safeSpawn.git(root, ['add', '--', ...changed, record], { encoding: 'utf8' });
	if (add.status !== 0) return refuse(root, 'fix', `git add failed: ${String(add.stderr).trim().split('\n')[0]}`);
	const commit = safeSpawn.git(root, ['commit', '-q', '-m', 'fix: regenerate the stale rule map'], { encoding: 'utf8' });
	if (commit.status !== 0) return refuse(root, 'fix', `git commit failed: ${String(commit.stderr).trim().split('\n')[0]}`);
	process.stdout.write(`fixed ${lines.length} item(s): ${lines.map((l) => l.key).join(', ')}\n`);
	return 0;
}

export function main(argv, { cwd = process.cwd() } = {}) {
	const d = gitDirs(cwd);
	const root = d ? d.root : path.resolve(cwd);
	const [cmd, ...rest] = argv;
	if (cmd === 'digest') return cmdDigest(root, rest, d);
	if (cmd === 'gate-yes') return d ? cmdGateYes(d, root, rest) : refuse(root, 'gate-yes', 'not in a git repo');
	if (!d) return refuse(root, cmd || 'usage', 'not in a git repo');
	if (cmd === 'list') return cmdList(d, root);
	if (cmd === 'diagnose') return cmdDiagnose(d, root, rest);
	if (cmd === 'fix') return cmdFix(d, root);
	if (cmd === 'gates') {
		const { flags } = parse(rest);
		const res = checkCiFixGates({
			root,
			baseSha: flags.base || null,
			receiptPath: flags.receipt || null,
			consumeM8Nonce: rest.includes('--consume-nonce'),
		});
		if (rest.includes('--json')) process.stdout.write(`${JSON.stringify(res)}\n`);
		else process.stdout.write(`ci-fix gates: ${res.ok ? 'pass' : 'FAIL'}\n`);
		return res.ok ? 0 : 1;
	}
	process.stderr.write('usage: node user/kit-tools/ci-fix.mjs list | digest (--jobs <file> --logs <dir> | --run <id> --repo <owner/name>) | diagnose <n> --cause code|pin|env --fix "<6 or more words>" --files <a,b> [--grant <id>] | gate-yes <file> <line> | fix | gates [--base <sha>] [--receipt <path>] [--json]\n');
	return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
