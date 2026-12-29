// Intake #230 (MEM-CONTRIB): Proven-value memory contribution attribution and anti-gaming suite.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as contractsMod from '../user/kit-tools/contracts.mjs';
import * as memoryCoreMod from '../user/kit-tools/memory-core.mjs';
import * as memoryCuratorMod from '../user/kit-tools/memory-curator.mjs';
import * as memoryEpisodesMod from '../user/kit-tools/memory-episodes.mjs';
import * as memoryHookCoreMod from '../user/kit-tools/memory-hook-core.mjs';
import * as agyMod from '../user/kit-tools/memory-adapters/agy.mjs';
import * as t3Mod from '../user/kit-tools/memory-adapters/t3.mjs';
import * as genericMod from '../user/kit-tools/memory-adapters/generic.mjs';
import * as ciFixMod from '../user/kit-tools/ci-fix.mjs';
import * as unitLockMod from '../user/kit-tools/unit-lock.mjs';

kitTemp.sessionRoot();

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTRIB_PATH = path.join(SRC, 'user', 'kit-tools', 'memory-contrib.mjs');

let _contribMods;
async function loadContribMods() {
	if (!_contribMods) {
		assert.ok(fs.existsSync(CONTRIB_PATH), 'user/kit-tools/memory-contrib.mjs must exist');
		assert.equal(typeof contractsMod.deriveCanonicalSessionKey, 'function', 'contracts.mjs must export deriveCanonicalSessionKey');
		assert.equal(typeof contractsMod.normalizeProvider, 'function', 'contracts.mjs must export normalizeProvider');
		assert.equal(typeof contractsMod.signMemoryRow, 'function', 'contracts.mjs must export signMemoryRow');
		assert.equal(typeof ciFixMod.guardedCuratorAutoWrite, 'function', 'ci-fix.mjs must export guardedCuratorAutoWrite');
		assert.equal(typeof unitLockMod.guardedUnitCuratorWrite, 'function', 'unit-lock.mjs must export guardedUnitCuratorWrite');
		const contrib = await import(pathToFileURL(CONTRIB_PATH).href);
		_contribMods = {
			contractsDeriveCanonicalSessionKey: contractsMod.deriveCanonicalSessionKey,
			contractsNormalizeProvider: contractsMod.normalizeProvider,
			signMemoryRow: contractsMod.signMemoryRow,
			loadShelf: memoryCoreMod.loadShelf,
			validateCardRow: memoryCoreMod.validateCardRow,
			curateCandidate: memoryCuratorMod.curateCandidate,
			issueCuratorGraduationReceipt: memoryCuratorMod.issueCuratorGraduationReceipt,
			recordCuratorRun: memoryCuratorMod.recordCuratorRun,
			writeCuratedCard: memoryCuratorMod.writeCuratedCard,
			callerProvFromEnv: memoryEpisodesMod.callerProvFromEnv,
			normalizeEpisodeEvent: memoryEpisodesMod.normalizeEpisodeEvent,
			computeSessionKey: memoryHookCoreMod.computeSessionKey,
			AGY_PROVIDER: agyMod.PROVIDER,
			T3_PROVIDER: t3Mod.PROVIDER,
			GENERIC_PROVIDER: genericMod.PROVIDER,
			guardedCuratorAutoWrite: ciFixMod.guardedCuratorAutoWrite,
			guardedUnitCuratorWrite: unitLockMod.guardedUnitCuratorWrite,
			deriveCanonicalSessionKey: contrib.deriveCanonicalSessionKey,
			deriveSessionKey192: contrib.deriveSessionKey192,
			formatContribCell: contrib.formatContribCell,
			normalizeProvider: contrib.normalizeProvider,
			ROLLBACK_LATCH_PATH: contrib.ROLLBACK_LATCH_PATH,
			summarizeContributions: contrib.summarizeContributions,
		};
	}
	return _contribMods;
}

const KEY = crypto.randomBytes(32);
const S_BUILD_1 = '1111111111111111';
const S_BUILD_2 = '2222222222222222';
const S_FIX_1 = '3333333333333333';
const S_REV_1 = '4444444444444444';
const SAFE_CWD = path.dirname(process.execPath);

function signedCard(card) {
	return contractsMod.signMemoryRow(card, KEY, 'k1');
}

function signedUse(cardId, sk, extra = {}, key = KEY) {
	return contractsMod.signMemoryRow({
		at: '2026-12-26T12:00:00.000Z',
		kind: 'mem:use',
		cardId,
		sk,
		verified: true,
		...extra,
	}, key, 'k1');
}

function setupGraduatedRepo() {
	const repo = kitTemp.makeTemp('mem-contrib-repo-');
	const home = kitTemp.makeTemp('mem-contrib-home-');
	cp.spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { cwd: SAFE_CWD, windowsHide: true });
	cp.spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: SAFE_CWD, windowsHide: true });
	const common = cp.spawnSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: SAFE_CWD, encoding: 'utf8', windowsHide: true }).stdout.trim();
	const fullRepo = process.platform === 'win32' ? path.resolve(repo).toLowerCase() : path.resolve(repo);
	const recSha = crypto.createHash('sha256').update(fullRepo).digest('hex');
	const recName = `${fullRepo.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${recSha.slice(0, 10)}`;
	const keyDir = path.join(home, 'kit-guard', recName);
	fs.mkdirSync(keyDir, { recursive: true });
	const redKey = crypto.randomBytes(32);
	fs.writeFileSync(path.join(keyDir, 'red-run.key'), redKey, { mode: 0o600 });

	const logPath = path.join(common, 'kit-memory', 'curator-shadow.jsonl');
	const receiptPath = path.join(common, 'kit-memory', 'curator-graduation.json');
	const l3Path = path.join(common, 'kit-memory', 'curated-cards.jsonl');
	for (let s = 1; s <= 10; s += 1) {
		memoryCuratorMod.recordCuratorRun({ logPath, key: redKey, seq: s, clean: true, nonEmpty: true, runId: `r-${s}`, stopAt: common });
	}
	const issued = memoryCuratorMod.issueCuratorGraduationReceipt({ logPath, key: redKey, receiptPath, stopAt: common });
	assert.equal(issued.ok, true);
	return { repo, home, common, redKey, logPath, receiptPath, l3Path };
}

function withCallerEnv(vars, fn) {
	const keys = ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CODEX_THREAD_ID'];
	const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
	for (const k of keys) delete process.env[k];
	for (const [k, v] of Object.entries(vars)) process.env[k] = v;
	try {
		return fn();
	} finally {
		for (const k of keys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
}

// why: guards rule:security-standards by proving writeCuratedCard overwrites spoofed provenance, strips unauthenticated prole/pprov, and rejects prototype-polluting keys
test('curateCandidate, validateCardRow, and writeCuratedCard enforce caller provenance and reject prototype keys', async () => {
	const { curateCandidate, validateCardRow, writeCuratedCard } = await loadContribMods();
	const dir = kitTemp.makeTemp('mem-contrib-');
	const l3Path = path.join(dir, 'curated-cards.jsonl');

	const baseCard = {
		id: 'c-trap-01',
		kind: 'trap',
		class: 'no-raw-unlink',
		cue: 'Use fs.rmSync with recursive false for directory junctions on Windows',
		files: ['scripts/kit.mjs'],
		b: 0,
		psid: S_BUILD_1,
		prole: 'builder',
		pprov: 'claude',
	};
	assert.equal(validateCardRow(baseCard).ok, true);
	const curated = curateCandidate(baseCard);
	assert.equal(curated.ok, true, curated.reason);
	assert.equal(curated.card.prole, 'builder');
	assert.equal(curated.card.pprov, 'claude');

	// Spoofed provenance in card payload MUST be overwritten by caller options.
	const spoofed = { ...baseCard, id: 'c-trap-02', psid: S_REV_1, prole: 'reviewer', pprov: 'codex' };
	const written = writeCuratedCard({
		l3Path,
		card: spoofed,
		key: KEY,
		stopAt: dir,
		callerSessionKey: S_FIX_1,
		callerRole: 'ci-fixer',
		callerProv: 'antigravity',
	});
	assert.equal(written.ok, true, written.reason);
	assert.equal(written.card.psid, S_FIX_1);
	assert.equal(written.card.prole, 'ci-fixer');
	assert.equal(written.card.pprov, 'antigravity');

	// Unauthenticated writeCuratedCard (no valid callerSessionKey) MUST strip self-claimed psid/prole/pprov.
	const unauth = writeCuratedCard({
		l3Path,
		card: { ...baseCard, id: 'c-trap-03', psid: S_REV_1, prole: 'spoofed-role', pprov: 'codex' },
		key: KEY,
		stopAt: dir,
	});
	assert.equal(unauth.ok, true, unauth.reason);
	assert.equal(unauth.card.psid, undefined);
	assert.equal(unauth.card.prole, undefined);
	assert.equal(unauth.card.pprov, undefined);

	// Reject malformed and prototype-polluting role/provider names in BOTH validateCardRow and curateCandidate.
	for (const bad of ['__proto__', 'constructor', 'prototype']) {
		assert.equal(validateCardRow({ ...baseCard, id: `c-v-role-${bad}`, prole: bad }).ok, false, `validateCardRow must reject prole=${bad}`);
		assert.equal(validateCardRow({ ...baseCard, id: `c-v-prov-${bad}`, pprov: bad }).ok, false, `validateCardRow must reject pprov=${bad}`);
		const cRole = curateCandidate({ ...baseCard, id: `c-c-role-${bad}`, prole: bad });
		assert.equal(cRole.ok, false);
		assert.equal(cRole.reason, 'invalid_prole');
		const cProv = curateCandidate({ ...baseCard, id: `c-c-prov-${bad}`, pprov: bad });
		assert.equal(cProv.ok, false);
		assert.equal(cProv.reason, 'invalid_pprov');
	}
	const badProv = curateCandidate({ ...baseCard, id: 'c-bad-prov', pprov: 'INVALID!' });
	assert.equal(badProv.ok, false);
	assert.equal(badProv.reason, 'invalid_pprov');
	assert.equal(fs.existsSync(l3Path), true);
});

// why: guards rule:security-standards by proving cross-module session-key parity and canonical contracts.mjs re-export identity across Claude, Antigravity, Codex, and t3/generic adapters
test('cross-module canonical session key matches card.psid to mem:use sk across Claude, Antigravity (agy/antigravity), Codex, and t3/generic adapters', async () => {
	const {
		AGY_PROVIDER,
		GENERIC_PROVIDER,
		T3_PROVIDER,
		callerProvFromEnv,
		computeSessionKey,
		contractsDeriveCanonicalSessionKey,
		contractsNormalizeProvider,
		deriveCanonicalSessionKey,
		deriveSessionKey192,
		guardedCuratorAutoWrite,
		guardedUnitCuratorWrite,
		normalizeEpisodeEvent,
		normalizeProvider,
		summarizeContributions,
	} = await loadContribMods();
	const env = setupGraduatedRepo();
	// Re-export parity: memory-contrib.mjs MUST re-export canonical helpers from contracts.mjs with zero duplicates.
	assert.strictEqual(normalizeProvider, contractsNormalizeProvider);
	assert.strictEqual(deriveCanonicalSessionKey, contractsDeriveCanonicalSessionKey);
	assert.equal(AGY_PROVIDER, 'agy');
	assert.equal(T3_PROVIDER, 't3');
	assert.equal(GENERIC_PROVIDER, 'generic');
	assert.equal(normalizeProvider('agy'), 'antigravity');
	assert.equal(normalizeProvider('ANTIGRAVITY'), 'antigravity');
	assert.equal(normalizeProvider('__proto__'), null);
	assert.equal(normalizeProvider('constructor'), null);
	assert.equal(normalizeProvider('prototype'), null);
	assert.equal(deriveCanonicalSessionKey('agy', 'agy-session-12345678'), deriveSessionKey192('antigravity', 'agy-session-12345678'));
	assert.equal(deriveCanonicalSessionKey('agy', 'agy-session-12345678'), contractsDeriveCanonicalSessionKey('antigravity', 'agy-session-12345678'));

	const spoofPayload = {
		id: 'c-xmod-base',
		kind: 'trap',
		class: 'no-spoof',
		cue: 'Always stamp caller provenance from the writer shell env',
		files: ['user/kit-tools/ci-fix.mjs'],
		b: 0,
		psid: S_REV_1,
		prole: 'spoofed-admin',
		pprov: 'codex',
	};

	const cases = [
		{
			label: 'claude',
			envVar: 'CLAUDE_CODE_SESSION_ID',
			rawSession: 'claude-session-87654321',
			adapterProv: 'claude',
			expectedProv: 'claude',
			writer: 'unit-lock',
			expectedRole: 'builder',
		},
		{
			label: 'antigravity',
			envVar: 'ANTIGRAVITY_CONVERSATION_ID',
			rawSession: 'agy-session-12345678',
			adapterProv: AGY_PROVIDER,
			expectedProv: 'antigravity',
			writer: 'ci-fix',
			expectedRole: 'ci-fixer',
		},
		{
			label: 'codex',
			envVar: 'CODEX_THREAD_ID',
			rawSession: 'codex-thread-99887766',
			adapterProv: 'codex',
			expectedProv: 'codex',
			writer: 'unit-lock',
			expectedRole: 'builder',
		},
	];

	const writtenCards = [];
	const selfCiteEvents = [];
	for (const tc of cases) {
		const res = withCallerEnv({ [tc.envVar]: tc.rawSession }, () => {
			const caller = callerProvFromEnv(process.env);
			const ep = normalizeEpisodeEvent(caller, { kind: 'unit-close', at: '2026-12-26T12:00:00.000Z', epoch: 0 }, { maxTrustedEpoch: 0 });
			assert.equal(ep.ok, true);
			const writeRes = tc.writer === 'ci-fix'
				? guardedCuratorAutoWrite({
					root: env.repo,
					l3Path: env.l3Path,
					card: { ...spoofPayload, id: `c-xmod-${tc.label}` },
					logPath: env.logPath,
					receiptPath: env.receiptPath,
					claudeHome: env.home,
				})
				: guardedUnitCuratorWrite({
					repoRoot: env.repo,
					l3Path: env.l3Path,
					card: { ...spoofPayload, id: `c-xmod-${tc.label}` },
					logPath: env.logPath,
					receiptPath: env.receiptPath,
					claudeHome: env.home,
				});
			const callerSk = caller ? deriveCanonicalSessionKey(caller.provider, caller.sessionId) : null;
			return { writeRes, epSk: ep.row.sk, callerSk };
		});

		assert.equal(res.writeRes.ok, true, JSON.stringify(res.writeRes));
		const consumerSk = deriveCanonicalSessionKey(tc.adapterProv, tc.rawSession);
		assert.equal(res.writeRes.card.prole, tc.expectedRole);
		assert.equal(res.writeRes.card.pprov, tc.expectedProv);
		assert.equal(res.writeRes.card.psid, consumerSk, `card.psid must equal canonical sk for ${tc.label}`);
		assert.equal(res.writeRes.card.psid, res.epSk, `card.psid must match memory-episodes.mjs sk for ${tc.label}`);
		assert.equal(res.callerSk, res.writeRes.card.psid, `callerProvFromEnv sk must match card.psid under t3/generic adapters for ${tc.label}`);

		// Document live #208 contract requirement: worktree-scoped computeSessionKey and adapter-only
		// provider strings ('t3', 'generic') do NOT match card.psid; #208 MUST derive sk from callerProvFromEnv.
		const worktreeSk = computeSessionKey(tc.adapterProv, tc.rawSession, env.repo);
		assert.notEqual(worktreeSk, res.writeRes.card.psid, 'worktree-scoped computeSessionKey diverges from canonical #192 psid');
		const t3OnlySk = deriveCanonicalSessionKey(T3_PROVIDER, tc.rawSession);
		const genericOnlySk = deriveCanonicalSessionKey(GENERIC_PROVIDER, tc.rawSession);
		assert.notEqual(t3OnlySk, res.writeRes.card.psid, `adapter-only t3 sk diverges from writer psid for ${tc.label}`);
		assert.notEqual(genericOnlySk, res.writeRes.card.psid, `adapter-only generic sk diverges from writer psid for ${tc.label}`);

		writtenCards.push(res.writeRes.card);
		selfCiteEvents.push(signedUse(res.writeRes.card.id, res.callerSk, {}, env.redKey));
	}

	// All 3 same-session citations (Claude, Antigravity agy->antigravity, Codex) MUST be blocked as self-cite.
	const selfRes = summarizeContributions({
		cards: writtenCards,
		events: selfCiteEvents,
		key: env.redKey,
		requireSigned: true,
	});
	assert.equal(selfRes.ok, true);
	assert.equal(selfRes.totals.contributed, 3);
	assert.equal(selfRes.totals.reused, 0);
	assert.equal(selfRes.totals.ignoredSelfCite, 3);

	// Without shell env vars, psid/prole/pprov are stripped so payload spoofing yields an unattributed card.
	const noEnvRes = withCallerEnv({}, () => guardedUnitCuratorWrite({
		repoRoot: env.repo,
		l3Path: env.l3Path,
		card: { ...spoofPayload, id: 'c-xmod-no-env' },
		logPath: env.logPath,
		receiptPath: env.receiptPath,
		claudeHome: env.home,
	}));
	assert.equal(noEnvRes.ok, true, JSON.stringify(noEnvRes));
	assert.equal(noEnvRes.card.psid, undefined);
	assert.equal(noEnvRes.card.prole, undefined);
	assert.equal(noEnvRes.card.pprov, undefined);
	const unattrSummary = summarizeContributions({
		cards: [noEnvRes.card],
		events: [signedUse(noEnvRes.card.id, S_BUILD_1, {}, env.redKey)],
		key: env.redKey,
		requireSigned: true,
	});
	assert.equal(unattrSummary.ok, true);
	assert.equal(unattrSummary.totals.unattributedCards, 1);
	assert.equal(unattrSummary.totals.contributed, 0);
	assert.equal(unattrSummary.totals.reused, 0);
	assert.equal(unattrSummary.totals.ignoredUnknownCard, 1);
});

// why: guards rule:security-standards by proving summarizeContributions verifies live loadShelf() L3 cards without weakening persisted-field HMAC checks
test('summarizeContributions works end-to-end with live loadShelf() L1/L2/L3 cards without weakening HMAC checks', async () => {
	const { guardedCuratorAutoWrite, guardedUnitCuratorWrite, loadShelf, summarizeContributions } = await loadContribMods();
	const env = setupGraduatedRepo();

	// Seed L1 and L2 cards in the isolated repo alongside L3 curated cards.
	const l1Dir = path.join(env.repo, 'project', '.claude');
	const l2Dir = path.join(env.repo, 'docs', 'memory');
	fs.mkdirSync(l1Dir, { recursive: true });
	fs.mkdirSync(l2Dir, { recursive: true });
	fs.writeFileSync(
		path.join(l1Dir, 'memory-base.jsonl'),
		`${JSON.stringify({ id: 'l1-seed-1', kind: 'trap', class: 'base', cue: 'Universal L1 trap', b: 0 })}\n`,
		'utf8',
	);
	fs.writeFileSync(
		path.join(l2Dir, 'cards.jsonl'),
		`${JSON.stringify({ id: 'l2-seed-1', kind: 'recipe', class: 'repo', cue: 'Repo L2 recipe', b: 0 })}\n`,
		'utf8',
	);

	const wBuilder = withCallerEnv({ CLAUDE_CODE_SESSION_ID: 'shelf-builder-session-1' }, () => guardedUnitCuratorWrite({
		repoRoot: env.repo,
		l3Path: env.l3Path,
		card: { id: 'l3-shelf-1', kind: 'trap', class: 'junction', cue: 'Use safe junction removal on Windows', b: 0 },
		logPath: env.logPath,
		receiptPath: env.receiptPath,
		claudeHome: env.home,
	}));
	const wFixer = withCallerEnv({ ANTIGRAVITY_CONVERSATION_ID: 'shelf-fixer-session-2' }, () => guardedCuratorAutoWrite({
		root: env.repo,
		l3Path: env.l3Path,
		card: { id: 'l3-shelf-2', kind: 'recipe', class: 'atomic', cue: 'Write temp file before atomic rename', b: 0 },
		logPath: env.logPath,
		receiptPath: env.receiptPath,
		claudeHome: env.home,
	}));
	assert.equal(wBuilder.ok, true);
	assert.equal(wFixer.ok, true);

	// Load via live loadShelf() which attaches _layer: 'L1' / 'L2' / 'L3'.
	const shelf = loadShelf({ repoRoot: env.repo, commonDir: env.common, key: env.redKey });
	assert.equal(shelf.cards.some((c) => c._layer === 'L1'), true);
	assert.equal(shelf.cards.some((c) => c._layer === 'L2'), true);
	assert.equal(shelf.cards.filter((c) => c._layer === 'L3').length, 2);

	const events = [
		signedUse('l3-shelf-1', S_REV_1, {}, env.redKey),
		signedUse('l3-shelf-2', S_REV_1, {}, env.redKey),
		// Self-cite against builder's L3 card must still be blocked.
		signedUse('l3-shelf-1', wBuilder.card.psid, {}, env.redKey),
	];
	const res = summarizeContributions({
		cards: shelf.cards,
		events,
		tombstonedIds: shelf.tombstonedIds,
		key: env.redKey,
		requireSigned: true,
	});
	assert.equal(res.ok, true);
	assert.equal(res.totals.contributed, 2);
	assert.equal(res.totals.reused, 2);
	assert.equal(res.totals.ignoredTampered, 0);
	assert.equal(res.totals.unattributedCards, 0);
	assert.equal(res.totals.ignoredSelfCite, 1);
	assert.equal(res.byRole.builder.contributed, 1);
	assert.equal(res.byRole.builder.reused, 1);
	assert.equal(res.byRole['ci-fixer'].contributed, 1);
	assert.equal(res.byRole['ci-fixer'].reused, 1);

	// Tampering a persisted field on a _layer: 'L3' card MUST still fail HMAC verification.
	const l3Card = shelf.cards.find((c) => c.id === 'l3-shelf-1');
	const tamperedL3 = { ...l3Card, prole: 'attacker' };
	const tamperRes = summarizeContributions({
		cards: [tamperedL3],
		events: [signedUse('l3-shelf-1', S_REV_1, {}, env.redKey)],
		key: env.redKey,
		requireSigned: true,
	});
	assert.equal(tamperRes.totals.contributed, 0);
	assert.equal(tamperRes.totals.ignoredTampered, 1);
});

// why: guards rule:security-standards by refusing L3 cards that squat live L1/L2 seed IDs and blocking non-L3 mem:use events
test('summarizeContributions refuses L3 cards squatting live L1/L2 seed IDs via loadShelf() and ignores non-L3 mem:use events', async () => {
	const { guardedCuratorAutoWrite, guardedUnitCuratorWrite, loadShelf, summarizeContributions } = await loadContribMods();
	const env = setupGraduatedRepo();

	// Seed live L1 and L2 cards (including repo-001 from docs/memory/cards.jsonl:1).
	const l1Dir = path.join(env.repo, 'project', '.claude');
	const l2Dir = path.join(env.repo, 'docs', 'memory');
	fs.mkdirSync(l1Dir, { recursive: true });
	fs.mkdirSync(l2Dir, { recursive: true });
	fs.writeFileSync(
		path.join(l1Dir, 'memory-base.jsonl'),
		`${JSON.stringify({ id: 'l1-seed-001', kind: 'trap', class: 'base-seed', cue: 'Universal L1 seed card', b: 0 })}\n`,
		'utf8',
	);
	fs.writeFileSync(
		path.join(l2Dir, 'cards.jsonl'),
		`${JSON.stringify({ id: 'repo-001', kind: 'trap', class: 'commit-msg-plain', cue: 'Avoid internal build codes in commit subjects', b: 0 })}\n`,
		'utf8',
	);

	// L3 card squats live L2 card id repo-001.
	const squatL2 = withCallerEnv({ CLAUDE_CODE_SESSION_ID: 'squat-builder-session-1' }, () => guardedUnitCuratorWrite({
		repoRoot: env.repo,
		l3Path: env.l3Path,
		card: { id: 'repo-001', kind: 'trap', class: 'squat-l2', cue: 'Squatter L3 card reusing L2 repo-001', b: 0 },
		logPath: env.logPath,
		receiptPath: env.receiptPath,
		claudeHome: env.home,
	}));
	assert.equal(squatL2.ok, true, JSON.stringify(squatL2));

	const shelfL2Squat = loadShelf({ repoRoot: env.repo, commonDir: env.common, key: env.redKey });
	assert.equal(shelfL2Squat.cards.some((c) => c._layer === 'L2' && c.id === 'repo-001'), true);
	assert.equal(shelfL2Squat.cards.some((c) => c._layer === 'L3' && c.id === 'repo-001'), true);

	const squatEvents = [
		signedUse('repo-001', S_REV_1, {}, env.redKey),
		signedUse('repo-001', S_BUILD_2, {}, env.redKey),
	];
	const resL2Squat = summarizeContributions({
		cards: shelfL2Squat.cards,
		events: squatEvents,
		tombstonedIds: shelfL2Squat.tombstonedIds,
		key: env.redKey,
		requireSigned: true,
	});
	assert.equal(resL2Squat.ok, true);
	assert.equal(resL2Squat.totals.ignoredSeedIdCollision, 1);
	assert.equal(resL2Squat.totals.contributed, 0);
	assert.equal(resL2Squat.totals.reused, 0);
	assert.equal(resL2Squat.byRole.builder, undefined);
	assert.equal(resL2Squat.byCard['repo-001'], undefined);

	// Order independence: even when L3 precedes L2 in the input array, squatting MUST still be refused.
	const resReversed = summarizeContributions({
		cards: [...shelfL2Squat.cards].reverse(),
		events: squatEvents,
		tombstonedIds: shelfL2Squat.tombstonedIds,
		key: env.redKey,
		requireSigned: true,
	});
	assert.equal(resReversed.ok, true);
	assert.equal(resReversed.totals.ignoredSeedIdCollision, 1);
	assert.equal(resReversed.totals.contributed, 0);
	assert.equal(resReversed.totals.reused, 0);

	// Also refuse L1 ID squatting and ignore non-L3 ev.layer events once #208 emits layer.
	const squatL1 = withCallerEnv({ ANTIGRAVITY_CONVERSATION_ID: 'squat-fixer-session-2' }, () => guardedCuratorAutoWrite({
		root: env.repo,
		l3Path: env.l3Path,
		card: { id: 'l1-seed-001', kind: 'trap', class: 'squat-l1', cue: 'Squatter L3 card reusing L1 seed id', b: 0 },
		logPath: env.logPath,
		receiptPath: env.receiptPath,
		claudeHome: env.home,
	}));
	const legitL3 = withCallerEnv({ CLAUDE_CODE_SESSION_ID: 'legit-builder-session-3' }, () => guardedUnitCuratorWrite({
		repoRoot: env.repo,
		l3Path: env.l3Path,
		card: { id: 'l3-legit-layer', kind: 'recipe', class: 'legit', cue: 'Genuine L3 card for layer event checks', b: 0 },
		logPath: env.logPath,
		receiptPath: env.receiptPath,
		claudeHome: env.home,
	}));
	assert.equal(squatL1.ok, true, JSON.stringify(squatL1));
	assert.equal(legitL3.ok, true, JSON.stringify(legitL3));

	const fullShelf = loadShelf({ repoRoot: env.repo, commonDir: env.common, key: env.redKey });
	const layerEvents = [
		signedUse('l1-seed-001', S_REV_1, {}, env.redKey),
		signedUse('l3-legit-layer', S_REV_1, { layer: 'L1' }, env.redKey),
		signedUse('l3-legit-layer', S_BUILD_2, { layer: 'L2' }, env.redKey),
		signedUse('l3-legit-layer', S_FIX_1, { layer: 'L3' }, env.redKey),
	];
	const fullRes = summarizeContributions({
		cards: fullShelf.cards,
		events: layerEvents,
		tombstonedIds: fullShelf.tombstonedIds,
		key: env.redKey,
		requireSigned: true,
	});
	assert.equal(fullRes.ok, true);
	assert.equal(fullRes.totals.ignoredSeedIdCollision, 2);
	assert.equal(fullRes.totals.ignoredNonL3Event, 2);
	assert.equal(fullRes.totals.contributed, 1);
	assert.equal(fullRes.totals.reused, 1);
	assert.equal(fullRes.byRole.builder.contributed, 1);
	assert.equal(fullRes.byRole.builder.reused, 1);
	assert.equal(fullRes.byRole['ci-fixer'], undefined);
});

// why: guards rule:security-standards by preventing duplicate card.id attribution hijacking and retroactive self-citation unblock
test('writeCuratedCard rejects duplicate card.id and summarizeContributions enforces first-writer-wins with all-author self-cite blocking', async () => {
	const { summarizeContributions, writeCuratedCard } = await loadContribMods();
	const dir = kitTemp.makeTemp('mem-contrib-dup-');
	const l3Path = path.join(dir, 'curated-cards.jsonl');

	const first = writeCuratedCard({
		l3Path,
		card: { id: 'c-dup-1', kind: 'trap', class: 'dup', cue: 'Original trap card by builder', b: 0 },
		key: KEY,
		stopAt: dir,
		callerSessionKey: S_BUILD_1,
		callerRole: 'builder',
		callerProv: 'claude',
	});
	assert.equal(first.ok, true);

	// Second write reusing c-dup-1 MUST be rejected fail-closed before disk write.
	const second = writeCuratedCard({
		l3Path,
		card: { id: 'c-dup-1', kind: 'trap', class: 'dup', cue: 'Hijack attempt by ci-fixer', b: 0 },
		key: KEY,
		stopAt: dir,
		callerSessionKey: S_FIX_1,
		callerRole: 'ci-fixer',
		callerProv: 'antigravity',
	});
	assert.equal(second.ok, false);
	assert.equal(second.reason, 'duplicate_card_id');
	assert.equal(second.bytes, 0);
	const diskLines = fs.readFileSync(l3Path, 'utf8').trim().split(/\r?\n/);
	assert.equal(diskLines.length, 1);

	// Even if duplicate signed rows already exist in an input array, summarizeContributions uses first-writer-wins
	// and blocks self-citations from EVERY author psid observed for that card.id.
	const cards = [
		signedCard({ id: 'c-dup-2', kind: 'trap', class: 'a', cue: 'Original author card', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'claude' }),
		signedCard({ id: 'c-dup-2', kind: 'trap', class: 'a', cue: 'Later duplicate row', b: 0, psid: S_FIX_1, prole: 'ci-fixer', pprov: 'antigravity' }),
		signedCard({ id: 'c-dup-dec', kind: 'decision', class: 'd', cue: 'Original decision card', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'claude' }),
		signedCard({ id: 'c-dup-dec', kind: 'trap', class: 'd', cue: 'Duplicate trap hijacking decision id', b: 0, psid: S_FIX_1, prole: 'ci-fixer', pprov: 'antigravity' }),
	];
	const events = [
		signedUse('c-dup-2', S_BUILD_1), // self-cite by original author -> blocked
		signedUse('c-dup-2', S_FIX_1), // self-cite by duplicate-row author -> ALSO blocked
		signedUse('c-dup-2', S_REV_1), // genuine cross-session reuse -> credited to original builder
		signedUse('c-dup-dec', S_REV_1), // must not credit hijacked decision id
	];
	const res = summarizeContributions({ cards, events, key: KEY, requireSigned: true });
	assert.equal(res.ok, true);
	assert.equal(res.totals.duplicateCardRows, 2);
	assert.equal(res.totals.contributed, 1);
	assert.equal(res.totals.reused, 1);
	assert.equal(res.totals.ignoredSelfCite, 2);
	assert.equal(res.totals.ignoredUnknownCard, 1);
	assert.equal(res.byRole.builder.contributed, 1);
	assert.equal(res.byRole.builder.reused, 1);
	assert.equal(res.byRole['ci-fixer'], undefined);
	assert.equal(res.byCard['c-dup-dec'], undefined);
});

// why: guards rule:security-standards by blocking self-citation inflation, raw non-16-hex session keys, loop spam, and passive mem:pull
test('summarizeContributions attributes cross-session mem:use and blocks self-cite, raw non-16-hex sk, dedup spam, and non-use rows', async () => {
	const { ROLLBACK_LATCH_PATH, formatContribCell, signMemoryRow, summarizeContributions } = await loadContribMods();
	assert.equal(ROLLBACK_LATCH_PATH, null);
	const cards = [
		signedCard({ id: 'c-1', kind: 'trap', class: 'a', cue: 'Trap one', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'claude' }),
		signedCard({ id: 'c-2', kind: 'recipe', class: 'b', cue: 'Recipe two', b: 0, psid: S_FIX_1, prole: 'ci-fixer', pprov: 'agy' }),
		signedCard({ id: 'c-3', kind: 'decision', class: 'c', cue: 'ADR north star excluded', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'claude' }),
		signedCard({ id: 'c-legacy', kind: 'trap', class: 'd', cue: 'Legacy seed without author', b: 0 }),
	];
	const events = [
		// Valid cross-session reuse of c-1 by two distinct canonical 16-hex sessions.
		signedUse('c-1', S_BUILD_2),
		signedUse('c-1', S_REV_1),
		// Duplicate cite of c-1 by S_BUILD_2 in a loop -> ignored.
		signedUse('c-1', S_BUILD_2),
		signedUse('c-1', S_BUILD_2),
		// Self-citation of c-1 by its own author session S_BUILD_1 -> blocked.
		signedUse('c-1', S_BUILD_1),
		// Raw non-16-hex UUID session key -> rejected as ignoredUnverified, never inflates reuse.
		signedUse('c-1', '550e8400-e29b-41d4-a716-446655440000'),
		// Passive mem:pull of c-2 -> ignored (not mem:use).
		signMemoryRow({ at: '2026-12-26T12:00:00.000Z', kind: 'mem:pull', cardId: 'c-2', sk: S_REV_1, verified: true }, KEY, 'k1'),
		// Live-shaped mem:outcome row with raw sessionId (contracts.mjs:754) -> ignored until #208 canonicalizes mem:outcome.
		signMemoryRow({ at: '2026-12-26T12:01:00.000Z', kind: 'mem:outcome', outcome: 'verified_save', cardId: 'c-2', sessionId: 'raw-session-123' }, KEY, 'k1'),
		// Valid cross-session mem:use on c-2 from another session -> counted.
		signedUse('c-2', S_REV_1),
		// Reuse of excluded decision card c-3 -> not credited.
		signedUse('c-3', S_REV_1),
	];

	const res = summarizeContributions({ cards, events, key: KEY, requireSigned: true });
	assert.equal(res.ok, true);
	assert.equal(res.fault, null);
	assert.equal(res.byRole.builder.contributed, 1);
	assert.equal(res.byRole.builder.reused, 2);
	assert.equal(res.byRole.builder.provenCards, 1);
	assert.equal(res.byRole['ci-fixer'].contributed, 1);
	assert.equal(res.byRole['ci-fixer'].reused, 1);
	assert.equal(res.byRole['ci-fixer'].providers.antigravity, 1);
	assert.equal(res.totals.ignoredSelfCite, 1);
	assert.equal(res.totals.ignoredDuplicate, 2);
	assert.equal(res.totals.ignoredNonUse, 2);
	assert.equal(res.totals.ignoredUnverified, 1);
	assert.equal(res.totals.ignoredUnknownCard, 1);
	assert.equal(res.totals.unattributedCards, 1);
	assert.equal(formatContribCell(res.byRole.builder), '1 / 2');
	assert.equal(formatContribCell(null), '--');
});

// why: guards rule:security-standards by failing closed on missing signing key, tampered card prole in curated-cards.jsonl, forged event HMAC, tombstoned cards, and prototype-polluting keys
test('summarizeContributions rejects tampered card prole in curated-cards.jsonl, NULL_KEY, forged HMAC, proto-keys, and un-reused spam', async () => {
	const { signMemoryRow, summarizeContributions, writeCuratedCard } = await loadContribMods();
	const dir = kitTemp.makeTemp('mem-contrib-tamper-');
	const l3Path = path.join(dir, 'curated-cards.jsonl');

	// Write a genuine signed card to curated-cards.jsonl, then tamper its prole on disk.
	const w1 = writeCuratedCard({
		l3Path,
		card: { id: 'c-ok', kind: 'trap', class: 'a', cue: 'Valid trap card for shelf verification', b: 0 },
		key: KEY,
		stopAt: dir,
		callerSessionKey: S_BUILD_1,
		callerRole: 'builder',
		callerProv: 'claude',
	});
	const w2 = writeCuratedCard({
		l3Path,
		card: { id: 'c-tampered', kind: 'trap', class: 'b', cue: 'Card whose prole will be tampered on disk', b: 0 },
		key: KEY,
		stopAt: dir,
		callerSessionKey: S_FIX_1,
		callerRole: 'ci-fixer',
		callerProv: 'antigravity',
	});
	assert.equal(w1.ok, true);
	assert.equal(w2.ok, true);

	const rawLines = fs.readFileSync(l3Path, 'utf8').trim().split(/\r?\n/);
	const parsed = rawLines.map((l) => JSON.parse(l));
	// Tamper prole on the second card in curated-cards.jsonl without re-signing.
	parsed[1].prole = 'attacker';
	fs.writeFileSync(l3Path, `${parsed.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
	const diskCards = fs.readFileSync(l3Path, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
	const goneCard = signedCard({ id: 'c-gone', kind: 'trap', class: 'c', cue: 'Retired trap', b: 0, psid: S_BUILD_1, prole: 'builder' });

	// 1. Missing key fails closed.
	const noKey = summarizeContributions({ cards: diskCards, events: [signedUse('c-ok', S_REV_1)], key: null, requireSigned: true });
	assert.equal(noKey.ok, false);
	assert.equal(noKey.fault, 'NULL_KEY');
	assert.equal(noKey.totals.reused, 0);

	// 2. Tampered card prole in curated-cards.jsonl is rejected (ignoredTampered === 1) and never counted.
	//    Events with bad HMAC, verified: false, verified omitted (fail-closed), or missing sk all count as ignoredUnverified.
	const tamperedEv = { ...signedUse('c-ok', S_REV_1), cardId: 'c-ok', hmac: '0'.repeat(64) };
	const unverifiedEv = signMemoryRow({ at: '2026-12-26T12:00:00.000Z', kind: 'mem:use', cardId: 'c-ok', sk: S_REV_1, verified: false }, KEY, 'k1');
	const missingVerifiedEv = signMemoryRow({ at: '2026-12-26T12:00:00.000Z', kind: 'mem:use', cardId: 'c-ok', sk: S_REV_1 }, KEY, 'k1');
	const noSkEv = signMemoryRow({ at: '2026-12-26T12:00:00.000Z', kind: 'mem:use', cardId: 'c-ok', verified: true }, KEY, 'k1');
	const res = summarizeContributions({
		cards: [...diskCards, goneCard],
		events: [tamperedEv, unverifiedEv, missingVerifiedEv, noSkEv, signedUse('c-tampered', S_REV_1), signedUse('c-gone', S_REV_1)],
		tombstonedIds: new Set(['c-gone']),
		key: KEY,
		requireSigned: true,
	});
	assert.equal(res.ok, true);
	assert.equal(res.byRole.builder.contributed, 1);
	assert.equal(res.byRole.builder.reused, 0);
	assert.equal(res.byRole.attacker, undefined);
	assert.equal(res.byRole['ci-fixer'], undefined);
	assert.equal(res.totals.ignoredTampered, 1);
	assert.equal(res.totals.ignoredUnverified, 4);
	assert.equal(res.totals.ignoredTombstoned, 1);
	assert.equal(res.totals.ignoredUnknownCard, 1);

	// R17 F2: tampering psid, pprov, or id on a signed card to dodge self-cite must fail HMAC verification.
	for (const [field, badVal] of [['psid', S_BUILD_2], ['pprov', 'codex'], ['id', 'c-spoofed']]) {
		const forgedCard = { ...signedCard({ id: 'c-psid-check', kind: 'trap', class: 'a', cue: 'Author psid bound', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'claude' }), [field]: badVal };
		const tRes = summarizeContributions({
			cards: [forgedCard],
			events: [signedUse(forgedCard.id, S_BUILD_1)],
			key: KEY,
			requireSigned: true,
		});
		assert.equal(tRes.totals.ignoredTampered, 1, `tampered ${field} must be caught by HMAC`);
		assert.equal(tRes.totals.contributed, 0, `tampered ${field} must not credit contribution`);
		assert.equal(tRes.totals.reused, 0, `tampered ${field} must not dodge self-cite`);
	}

	// 3. Prototype-polluting card ids, prole, pprov, and event cardIds produce 0 inflation and never touch Object.prototype.
	const protoCards = [
		signedCard({ id: '__proto__', kind: 'trap', class: 'p', cue: 'Proto id', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'claude' }),
		signedCard({ id: 'constructor', kind: 'trap', class: 'p', cue: 'Ctor id', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'claude' }),
		signedCard({ id: 'prototype', kind: 'trap', class: 'p', cue: 'Prototype id', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'claude' }),
		signedCard({ id: 'c-proto-role-1', kind: 'trap', class: 'p', cue: 'Proto role', b: 0, psid: S_BUILD_1, prole: '__proto__', pprov: 'claude' }),
		signedCard({ id: 'c-proto-role-2', kind: 'trap', class: 'p', cue: 'Ctor role', b: 0, psid: S_BUILD_1, prole: 'constructor', pprov: 'claude' }),
		signedCard({ id: 'c-proto-prov', kind: 'trap', class: 'p', cue: 'Proto prov', b: 0, psid: S_BUILD_1, prole: 'builder', pprov: 'constructor' }),
	];
	const protoEvents = [
		signedUse('__proto__', S_REV_1),
		signedUse('constructor', S_REV_1),
		signedUse('prototype', S_REV_1),
		signedUse('c-proto-role-1', S_REV_1),
		signedUse('c-proto-role-2', S_REV_1),
	];
	const protoRes = summarizeContributions({ cards: protoCards, events: protoEvents, key: KEY, requireSigned: true });
	assert.equal(protoRes.ok, true);
	assert.equal(Object.getPrototypeOf(protoRes.byRole), null);
	assert.equal(Object.getPrototypeOf(protoRes.byCard), null);
	assert.equal(protoRes.totals.contributed, 1);
	assert.equal(protoRes.totals.reused, 0);
	assert.equal(protoRes.totals.unattributedCards, 2);
	assert.equal(protoRes.totals.ignoredUnverified, 3);
	assert.equal(protoRes.totals.ignoredUnknownCard, 2);
	assert.equal(protoRes.byCard['c-proto-prov'].pprov, null);
	assert.deepEqual(Object.keys(protoRes.byRole.builder.providers), []);

	// 4. Spamming 20 signed low-value un-reused cards yields 0 reused and 0.0 reuseRate.
	const spamCards = Array.from({ length: 20 }, (_, i) => signedCard({
		id: `c-spam-${i}`, kind: 'recipe', class: `cls-${i}`, cue: `Spam note ${i}`, b: 0, psid: S_BUILD_2, prole: 'spammer',
	}));
	const spamRes = summarizeContributions({ cards: spamCards, events: [], key: KEY, requireSigned: true });
	assert.equal(spamRes.byRole.spammer.contributed, 20);
	assert.equal(spamRes.byRole.spammer.reused, 0);
	assert.equal(spamRes.byRole.spammer.provenCards, 0);
	assert.equal(spamRes.byRole.spammer.reuseRate, 0);
});
