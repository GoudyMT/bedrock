// Cross-Seam Adversarial Verification (v2.6.2 U9): #207-P1 + #208 (U5 + U7 + U9) layered over U4 (#228 Pt1 stage-grade).
import { test, timeLimit } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const CONTRACTS = path.resolve('user/kit-tools/contracts.mjs');
const MEM_CORE = path.resolve('user/kit-tools/memory-hook-core.mjs');
const MEM_KILL = path.resolve('user/kit-tools/memory-kill.mjs');
const CLAUDE_ADAPTER = path.resolve('user/kit-tools/memory-adapters/claude.mjs');
const EVENT_LOG = path.resolve('user/kit-tools/event-log.mjs');
const WATCH = path.resolve('user/kit-tools/watch.mjs');
const KIT_CFG = path.resolve('kit.config.json');

const tmpDir = (prefix) => fs.realpathSync.native(kitTemp.makeTemp(prefix));

const PROVIDER_ENV_KEYS = [
	'CLAUDE_CODE_SESSION_ID',
	'CLAUDECODE',
	'ANTIGRAVITY_CONVERSATION_ID',
	'ANTIGRAVITY_AGENT',
	'CODEX_THREAD_ID',
	'T3_THREAD_ID',
	'CURSOR_AGENT',
	'GEMINI_CLI',
	'KIT_CLAUDE_HOME',
];

function withCleanEnv(overrides, fn) {
	const saved = {};
	for (const k of [...PROVIDER_ENV_KEYS, ...Object.keys(overrides)]) {
		saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
		delete process.env[k];
	}
	for (const [k, v] of Object.entries(overrides)) {
		if (v !== undefined) process.env[k] = v;
	}
	try {
		return fn();
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

// why: guards rule:security-standards (U5 over U4: contracts.mjs preserves 21st kind stage-grade alongside schemaVersion:1, stream slug, 8 MEMORY_EVENT_VERBS, canonical sk helpers, and kit.config.json board flags)
test('U4+U5 seam: stage-grade coexists with schemaVersion:1, stream slug, 8 MEMORY_EVENT_VERBS, canonical sk helpers, and board config flags', async () => {
	const c = await import(pathToFileURL(CONTRACTS).href);
	assert.equal(c.EVENT_SCHEMA_VERSION, 1);
	assert.equal(c.EVENT_KINDS.length, 21, 'U4 21st kind stage-grade preserved');
	assert.ok(c.EVENT_KINDS.includes('stage-grade'));
	assert.equal(typeof c.validateStageGradeEvent, 'function');
	assert.equal(typeof c.normalizeProvider, 'function');
	assert.equal(typeof c.deriveCanonicalSessionKey, 'function');

	// U4 stage-grade with U5 schemaVersion:1 + stream:'scorecard' validates cleanly
	const sgRow = {
		v: 1,
		schemaVersion: 1,
		kind: 'stage-grade',
		stream: 'scorecard',
		at: '2026-12-28T06:00:00.000Z',
		buildKey: 'v2.6.2',
		stage: 'Build',
		state: 'complete',
		grade: 'A+',
		score: 100,
		durMin: 120,
		files: 10,
		units: 3,
		pushes: 0,
		splitTarget: '80/20',
	};
	assert.equal(c.validateEvent(sgRow).ok, true);
	assert.equal(c.validateEvent({ ...sgRow, schemaVersion: 2 }).ok, false);
	assert.equal(c.validateEvent({ ...sgRow, stream: 'other' }).ok, false);
	assert.equal(c.validateEvent({ ...sgRow, buildKey: '__proto__' }).ok, false);
	assert.equal(c.validateEvent({ kind: 'hook', at: '2026-12-28T06:00:00.000Z', schemaVersion: 1, stream: 'build_main', msg: 'ok' }).ok, true);
	assert.equal(c.validateEvent({ kind: 'hook', at: '2026-12-28T06:00:00.000Z', schemaVersion: 2, msg: 'bad' }).ok, false);
	assert.equal(c.validateEvent({ kind: 'hook', at: '2026-12-28T06:00:00.000Z', stream: 'BAD STREAM!', msg: 'bad' }).ok, false);

	// U5: 8 MEMORY_EVENT_VERBS + 4 legacy non-mem:miss kinds = 12 MEMORY_OUTCOME_KINDS
	const verbs8 = ['mem:check', 'mem:pull', 'mem:use', 'mem:update', 'mem:dream_start', 'mem:dream_done', 'mem:miss', 'mem:abstain'];
	const legacy4 = ['mem:hit', 'mem:inject', 'mem:ack', 'mem:outcome'];
	assert.deepEqual([...c.MEMORY_EVENT_VERBS], verbs8);
	assert.equal(c.MEMORY_OUTCOME_KINDS.length, 12);
	for (const k of [...verbs8, ...legacy4]) {
		assert.ok(c.MEMORY_OUTCOME_KINDS.includes(k), `MEMORY_OUTCOME_KINDS includes ${k}`);
	}

	// Canonical provider normalization + session key derivation
	assert.equal(c.normalizeProvider('agy'), 'antigravity');
	assert.equal(c.normalizeProvider('CLAUDE'), 'claude');
	assert.equal(c.normalizeProvider('__proto__'), null);
	assert.equal(c.normalizeProvider('constructor'), null);
	const skAgy = c.deriveCanonicalSessionKey('agy', 'conv-42');
	const skAnt = c.deriveCanonicalSessionKey('antigravity', 'conv-42');
	assert.match(skAgy, /^[0-9a-f]{16}$/);
	assert.equal(skAgy, skAnt, 'agy alias resolves to antigravity canonical sk');
	assert.equal(c.deriveCanonicalSessionKey('claude', ''), null);

	// Signed memory outcome row validation + adversarial rejections
	const key = crypto.randomBytes(32);
	const validMem = c.signMemoryRow({
		at: '2026-12-28T06:00:00.000Z',
		kind: 'mem:use',
		sk: skAgy,
		adapter: 'claude',
		mode: 'enforce',
		verified: true,
		score: 0.95,
		reason: 'delivered',
		turnId: 't-1',
		role: 'lead',
		layer: 'L2',
	}, key, 'k2');
	assert.equal(c.validateMemoryOutcomeRow(validMem).ok, true);
	assert.equal(c.verifyMemoryOutcomeRow(validMem, { k2: key }).ok, true);
	// R23 F1: verifyMemoryOutcomeRow negative cases (tampered fields, wrong key, unknown/swapped kid).
	assert.equal(c.verifyMemoryOutcomeRow({ ...validMem, score: 0.1 }, { k2: key }).ok, false, 'tampered score must fail verify');
	assert.equal(c.verifyMemoryOutcomeRow({ ...validMem, reason: 'forged' }, { k2: key }).ok, false, 'tampered reason must fail verify');
	assert.equal(c.verifyMemoryOutcomeRow({ ...validMem, verified: false }, { k2: key }).ok, false, 'tampered verified must fail verify');
	assert.equal(c.verifyMemoryOutcomeRow(validMem, { k2: crypto.randomBytes(32) }).ok, false, 'wrong key must fail verify');
	assert.equal(c.verifyMemoryOutcomeRow(validMem, {}).ok, false, 'unknown kid must fail verify');
	assert.equal(c.verifyMemoryOutcomeRow({ ...validMem, kid: 'k3' }, { k2: key, k3: key }).ok, false, 'swapped kid must fail verify');
	assert.equal(c.validateMemoryOutcomeRow({ ...validMem, sk: 'not-16-hex' }).ok, false);
	assert.equal(c.validateMemoryOutcomeRow({ ...validMem, kid: 'badkid' }).ok, false);
	assert.equal(c.validateMemoryOutcomeRow({ ...validMem, verified: 'yes' }).ok, false);
	assert.equal(c.validateMemoryOutcomeRow({ ...validMem, adapter: '__proto__' }).ok, false);
	assert.equal(c.validateMemoryOutcomeRow({ ...validMem, mode: 'unknown' }).ok, false);

	// kit.config.json board flags + pinned keys preserved
	const cfg = JSON.parse(fs.readFileSync(KIT_CFG, 'utf8'));
	assert.equal(cfg.board.stream, 'on');
	assert.equal(cfg.board.memoryTab, 'on');
	assert.equal(cfg.board.visualLockApproved, true);
	assert.equal(cfg.board.cleanRunStreakTarget, 10);
});

// why: guards rule:security-standards (U5+U7 seam: canonical sk via callerProvFromEnv+deriveCanonicalSessionKey, kill-first exitCode=2, N2 <=200ms lock/reclaim/LOCK_UNSAFE, scrub.local.json, N3 dev/ino rotation, hardlink rejection, claude.mjs forwarding)
// planted: {"file":"user/kit-tools/memory-hook-core.mjs","was":"return { acquired: false, reason: 'lock_timeout' };","to":"return { acquired: false, reason: 'lock_other' };"}
test('U5+U7 seam: canonical sk, kill-first tamper, N2 lock bound/reclaim, scrubbing, N3 dev/ino ring swap, hardlink refusal, and claude.mjs', async () => {
	const m = await import(pathToFileURL(MEM_CORE).href);
	const kill = await import(pathToFileURL(MEM_KILL).href);
	const contracts = await import(pathToFileURL(CONTRACTS).href);
	const claude = await import(pathToFileURL(CLAUDE_ADAPTER).href);
	assert.equal(typeof m.recordMemHit, 'function', 'recordMemHit must be exported');
	assert.equal(typeof contracts.deriveCanonicalSessionKey, 'function', 'deriveCanonicalSessionKey must be exported');

	const dir = tmpDir('v262-u7-');
	const common = path.join(dir, '.git');
	fs.mkdirSync(common, { recursive: true });
	const killHome = tmpDir('v262-u7-home-');
	const recDir = path.join(killHome, 'kit-guard', contracts.recordNameOf(dir));
	fs.mkdirSync(recDir, { recursive: true });
	const killKey = crypto.randomBytes(32);
	fs.writeFileSync(path.join(recDir, 'red-run.key'), killKey);
	const rawSession = 'seam-claude-sess-77';
	const expectedSk = contracts.deriveCanonicalSessionKey('claude', rawSession);

	withCleanEnv({ KIT_CLAUDE_HOME: killHome, CLAUDE_CODE_SESSION_ID: rawSession }, () => {
		// 1. Kill-first blocks recordMemHit before any write, and deleting kill file throws exitCode=2
		kill.writeKillState({ repoRoot: dir, claudeHome: killHome, mode: 'soft', reason: 'seam-kill-first', key: killKey });
		const resKill = m.recordMemHit({
			repoRoot: dir,
			commonDir: common,
			claudeHome: killHome,
			adapter: 'claude',
			kind: 'mem:use',
			mode: 'enforce',
		});
		assert.equal(resKill.ok, false);
		assert.equal(resKill.killed, true);
		assert.equal(resKill.hookFault, false);
		assert.equal(fs.existsSync(path.join(common, 'kit-memory', 'mem-events.jsonl')), false);

		fs.unlinkSync(kill.resolveKillPath({ repoRoot: dir, claudeHome: killHome }));
		let tamperErr = null;
		try {
			m.recordMemHit({ repoRoot: dir, commonDir: common, claudeHome: killHome, adapter: 'claude', kind: 'mem:use', mode: 'enforce' });
		} catch (e) {
			tamperErr = e;
		}
		assert.ok(tamperErr && tamperErr.exitCode === 2, 'deleted kill file must throw exitCode=2');
	});

	// Fresh non-killed home for N2, scrubbing, N3, and hardlink checks
	const liveHome = tmpDir('v262-u7-live-');
	const memDir = path.join(common, 'kit-memory');
	fs.mkdirSync(memDir, { recursive: true });
	const lockPath = path.join(memDir, 'mem-events.lock');

	withCleanEnv({ KIT_CLAUDE_HOME: liveHome, CLAUDE_CODE_SESSION_ID: rawSession }, () => {
		// 2. N2: directory at lock fails fast with LOCK_UNSAFE
		fs.mkdirSync(lockPath);
		const dirRes = m.recordMemHit({
			repoRoot: dir,
			commonDir: common,
			claudeHome: liveHome,
			adapter: 'claude',
			kind: 'mem:check',
			key: killKey,
		});
		assert.equal(dirRes.ok, false);
		assert.equal(dirRes.hookFault, false);
		assert.equal(dirRes.reason, 'LOCK_UNSAFE');
		fs.rmSync(lockPath, { recursive: true, force: true });

		// 3. N2: live PID lock times out within <= 200ms
		fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live-holder', at: Date.now() }));
		const resBound = m.recordMemHit({
			repoRoot: dir,
			commonDir: common,
			claudeHome: liveHome,
			adapter: 'claude',
			kind: 'mem:check',
			mode: 'shadow',
			lockBoundMs: 120,
			key: killKey,
		});
		assert.equal(resBound.ok, false);
		assert.equal(resBound.hookFault, false);
		assert.equal(resBound.reason, 'lock_timeout');
		const lockBoundLimit = timeLimit(200);
		assert.ok(resBound.lockElapsedMs <= lockBoundLimit, `N2 lock wait bound exceeded: ${resBound.lockElapsedMs}ms (limit ${lockBoundLimit}ms)`);
		fs.rmSync(lockPath, { force: true });

		// 4. N2 stale dead-PID reclaim + canonical sk (not worktree computeSessionKey) + scrub.local.json + synthetic token
		fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'stale-dead', at: Date.now() - 10000 }));
		fs.writeFileSync(path.join(memDir, 'scrub.local.json'), JSON.stringify({ patterns: ['LOCAL_CUSTOM_TOKEN_888'] }));
		const synthToken = 'ghp' + '_' + 'a1b2c3d4e5'.repeat(3) + 'f6a7b8';
		const resOk = m.recordMemHit({
			repoRoot: dir,
			commonDir: common,
			claudeHome: liveHome,
			adapter: 'claude',
			kind: 'mem:pull',
			mode: 'enforce',
			key: killKey,
			kid: 'k3',
			reason: `hit ${synthToken} ${['C:', 'Users', 'alice', 'repo'].join('\\')} LOCAL_CUSTOM_TOKEN_888 ok`,
			turnId: 'turn-42',
			role: 'lead',
			layer: 'L2',
		});
		assert.equal(resOk.ok, true);
		assert.equal(resOk.hookFault, false);
		assert.equal(resOk.row.verified, true);
		assert.equal(resOk.row.kid, 'k3');
		assert.equal(resOk.row.sk, expectedSk, 'U7 sk must be canonical callerProvFromEnv + deriveCanonicalSessionKey');
		assert.notEqual(resOk.row.sk, m.computeSessionKey('claude', rawSession, dir), 'sk must not be worktree computeSessionKey');
		assert.equal(resOk.row.reason.includes(synthToken), false);
		assert.equal(resOk.row.reason.includes('alice'), false);
		assert.equal(resOk.row.reason.includes('LOCAL_CUSTOM_TOKEN_888'), false);
		assert.equal(resOk.row.reason.includes('[redacted]'), true);
		assert.equal(contracts.verifyMemoryOutcomeRow(resOk.row, { k3: killKey }).ok, true);
		assert.equal(fs.existsSync(lockPath), false, 'lock released after write');

		// 5. N3: ring rotation preserves dev/ino on mem-events.1.jsonl
		const activePath = path.join(memDir, 'mem-events.jsonl');
		const rotPath = path.join(memDir, 'mem-events.1.jsonl');
		const beforeSt = fs.lstatSync(activePath, { bigint: true });
		const resRot = m.recordMemHit({
			repoRoot: dir,
			commonDir: common,
			claudeHome: liveHome,
			adapter: 'claude',
			kind: 'mem:use',
			mode: 'enforce',
			key: killKey,
			cardId: 'card-a',
			shelfCardIds: ['card-a'],
			maxBytes: 200,
		});
		assert.equal(resRot.ok, true);
		assert.equal(resRot.rotated, true);
		assert.equal(resRot.swappedOk, true);
		const rotSt = fs.lstatSync(rotPath, { bigint: true });
		assert.equal(rotSt.dev, beforeSt.dev);
		assert.equal(rotSt.ino, beforeSt.ino);

		// 6. Hardlink at mem-events.jsonl -> non-blocking drop (hookFault: false)
		const hlPath = path.join(memDir, 'hl-events.jsonl');
		fs.linkSync(activePath, hlPath);
		try {
			const resHl = m.recordMemHit({
				repoRoot: dir,
				commonDir: common,
				claudeHome: liveHome,
				adapter: 'claude',
				kind: 'mem:check',
				key: killKey,
			});
			assert.equal(resHl.ok, false);
			assert.equal(resHl.hookFault, false);
		} finally {
			fs.rmSync(hlPath, { force: true });
		}
	});

	// 7. Missing canonical sk when no provider env var is set and adapter is generic
	withCleanEnv({ KIT_CLAUDE_HOME: liveHome }, () => {
		const resNoSk = m.recordMemHit({
			repoRoot: dir,
			commonDir: common,
			claudeHome: liveHome,
			adapter: 'generic',
			kind: 'mem:check',
			key: killKey,
		});
		assert.equal(resNoSk.ok, false);
		assert.equal(resNoSk.hookFault, false);
		assert.equal(resNoSk.reason, 'missing_canonical_sk');
	});

	// 8. claude.mjs <= 150 LOC, pure ASCII + LF, forwards turnId/role/tool_name
	const claudeSrc = fs.readFileSync(CLAUDE_ADAPTER, 'utf8');
	assert.ok(claudeSrc.split('\n').length <= 150);
	assert.equal(claudeSrc.includes('\r'), false);
	assert.equal(/[^\x09\x0a\x20-\x7e]/.test(claudeSrc), false);
	assert.equal(typeof claude.runClaudeMemoryHook, 'function');
	assert.equal(claudeSrc.includes('turnId'), true);
	assert.equal(claudeSrc.includes('tool_name'), true);
});

// why: guards rule:security-standards (U4+U5+U9 seam: stage-grade + schemaVersion/stream pass-through in event-log tailEvents/rotateEventsIfNeeded, 512 KiB cap, symlink/hardlink fail-closed exitCode=2, and watch.mjs cooldown/linkedPath)
test('U4+U5+U9 seam: event-log safe tail/rotate/512 KiB cap/symlink+hardlink fail-closed and watch.mjs cooldown/linkedPath', async () => {
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const w = await import(pathToFileURL(WATCH).href);
	assert.equal(typeof el.rotateEventsIfNeeded, 'function', 'rotateEventsIfNeeded must be exported');
	const c = tmpDir('v262-u9-');

	// Write U4 stage-grade + U5 schemaVersion/stream rows
	el.appendEvent(c, {
		v: 1,
		schemaVersion: 1,
		kind: 'stage-grade',
		stream: 'scorecard',
		at: '2026-12-28T06:00:00.000Z',
		buildKey: 'v2.6.2',
		stage: 'Build',
		state: 'complete',
		grade: 'A+',
		score: 100,
		durMin: 120,
		files: 5,
		units: 1,
		pushes: 0,
		splitTarget: '80/20',
	});
	el.appendEvent(c, { kind: 'hook', schemaVersion: 1, stream: 'alpha', msg: 'one' });
	el.appendEvent(c, { kind: 'hook', schemaVersion: 1, stream: 'beta', msg: 'two' });

	const t1 = el.tailEvents(c, 0);
	assert.equal(t1.rows.length, 3);
	assert.equal(t1.rows[0].kind, 'stage-grade');
	assert.equal(t1.rows[0].stream, 'scorecard');
	assert.equal(t1.rows[1].schemaVersion, 1);

	// Incremental offset + filter
	el.appendEvent(c, { kind: 'hook', schemaVersion: 1, stream: 'alpha', msg: 'three' });
	const t2 = el.tailEvents(c, t1.offset, { filter: { stream: 'alpha' } });
	assert.equal(t2.rows.length, 1);
	assert.equal(t2.rows[0].msg, 'three');

	// Rotate under withEventsLock and drain .1.jsonl + active
	const rot = el.rotateEventsIfNeeded(c, 1);
	assert.equal(rot.rotated, true);
	assert.equal(rot.swappedOk, true);
	el.appendEvent(c, { kind: 'hook', schemaVersion: 1, stream: 'alpha', msg: 'four' });
	const drained = el.tailEvents(c, { offset: 0, drainRotated: true });
	assert.equal(drained.rows.length, 5);
	assert.equal(drained.rows[0].kind, 'stage-grade');
	assert.equal(drained.rows[4].msg, 'four');

	// Hardlink fail-closed exitCode=2
	const hardCopy = path.join(c, 'events-hardlink.jsonl');
	fs.linkSync(path.join(c, 'kit-events.jsonl'), hardCopy);
	let hlErr = null;
	try { el.tailEvents(c, 0); } catch (e) { hlErr = e; }
	assert.ok(hlErr && hlErr.exitCode === 2 && hlErr.hookFault === true, 'hardlinked kit-events.jsonl must fail closed with exitCode=2');
	fs.rmSync(hardCopy, { force: true });

	// Junction/symlink fail-closed exitCode=2
	const linkBase = tmpDir('v262-u9-link-');
	const linkedCommon = path.join(linkBase, 'linked-common');
	fs.symlinkSync(c, linkedCommon, process.platform === 'win32' ? 'junction' : 'dir');
	let symErr = null;
	try { el.tailEvents(linkedCommon, 0); } catch (e) { symErr = e; }
	assert.ok(symErr && symErr.exitCode === 2 && symErr.hookFault === true, 'linked common must fail closed with exitCode=2');

	// 512 KiB read cap
	const capDir = tmpDir('v262-u9-cap-');
	const rowStr = `${JSON.stringify({ kind: 'hook', at: '2026-12-28T06:00:00.000Z', schemaVersion: 1, stream: 'bulk', msg: 'x'.repeat(120) })}\n`;
	const totalRows = Math.ceil((580 * 1024) / Buffer.byteLength(rowStr, 'utf8'));
	fs.writeFileSync(path.join(capDir, 'kit-events.jsonl'), rowStr.repeat(totalRows), 'utf8');
	const p1 = el.tailEvents(capDir, 0);
	assert.ok(p1.offset > 0 && p1.offset <= 512 * 1024, `tailEvents exceeded 512 KiB cap: ${p1.offset}`);
	const p2 = el.tailEvents(capDir, p1.offset);
	assert.equal(p1.rows.length + p2.rows.length, totalRows);

	// watch.mjs opt-in cooldownMs / groupKey + env skips + watch-off + linkedPath + permanent-once + deliver CLI
	const wDir = tmpDir('v262-u9-watch-');
	let nowMs = 1_700_000_000_000;
	const alerts = [];
	const pushes = [];
	const deps = { dir: wDir, alert: (t) => alerts.push(t), push: (t) => pushes.push(t), now: () => nowMs, env: {} };
	assert.equal(w.escalate({ act: 'cd-1', groupKey: 'grp-a', cooldownMs: 5000, text: 'first' }, deps), true);
	nowMs += 2000;
	assert.equal(w.escalate({ act: 'cd-2', groupKey: 'grp-a', cooldownMs: 5000, text: 'suppressed' }, deps), false);
	nowMs += 4000;
	assert.equal(w.escalate({ act: 'cd-3', groupKey: 'grp-a', cooldownMs: 5000, text: 'after-cooldown' }, deps), true);
	assert.equal(alerts.length, 2);

	nowMs += 10000;
	assert.equal(w.escalate({ act: 'cd-4', groupKey: 'grp-a', cooldownMs: 5000, text: 'no-dash' }, { ...deps, env: { KIT_NO_DASHBOARD: '1' } }), false);
	assert.equal(w.escalate({ act: 'cd-5', groupKey: 'grp-a', cooldownMs: 5000, text: 'ci' }, { ...deps, env: { CI: 'true' } }), false);
	assert.equal(w.escalate({ act: 'cd-6', groupKey: 'grp-a', cooldownMs: 5000, text: 'test' }, { ...deps, env: { NODE_TEST_CONTEXT: '1' } }), false);
	assert.equal(alerts.length, 2);

	// Permanent-once still works under NODE_TEST_CONTEXT
	assert.equal(w.escalate({ act: 'perm-once', text: 'permanent' }, { ...deps, env: { NODE_TEST_CONTEXT: '1' } }), true);
	assert.equal(w.escalate({ act: 'perm-once', text: 'permanent' }, { ...deps, env: { NODE_TEST_CONTEXT: '1' } }), false);
	assert.equal(alerts.length, 3);

	// watch-off suppresses cooldown alerts
	nowMs += 10000;
	fs.writeFileSync(path.join(wDir, 'watch-off'), '');
	assert.equal(w.escalate({ act: 'cd-7', groupKey: 'grp-a', cooldownMs: 5000, text: 'off' }, deps), false);
	assert.equal(alerts.length, 3);

	// linkedPath guard blocks cooldown writes
	const wTarget = path.join(linkBase, 'watch-target');
	fs.mkdirSync(wTarget);
	const wLinked = path.join(linkBase, 'watch-link');
	fs.symlinkSync(wTarget, wLinked, process.platform === 'win32' ? 'junction' : 'dir');
	assert.equal(w.escalate({ act: 'cd-link', groupKey: 'grp-l', cooldownMs: 5000, text: 'blocked' }, { ...deps, dir: wLinked }), false);
	assert.deepEqual(fs.readdirSync(wTarget), []);

	// deliver CLI stays intact
	assert.equal(w.main(['deliver', 'hello-seam'], { dir: wDir, alert: (t) => alerts.push(t), push: (t) => pushes.push(t), now: () => nowMs, print: () => {} }), 0);
	assert.equal(alerts[alerts.length - 1], 'hello-seam');
	assert.equal(w.main(['deliver'], { dir: wDir, alert: () => {}, push: () => {}, now: () => nowMs, print: () => {} }), 2);
});
