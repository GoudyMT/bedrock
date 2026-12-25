// #192 C2 (Hindsight AI -> Bedrock): the episode row, its epoch anchor and the episode fold.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { validateEpisodeRow } from '../user/kit-tools/contracts.mjs';

kitTemp.sessionRoot();

const MOD = pathToFileURL(path.resolve('user/kit-tools/memory-episodes.mjs')).href;
const DREAM_MOD = pathToFileURL(path.resolve('user/kit-tools/memory-dream.mjs')).href;
const PROV = { provider: 'claude', sessionId: 'abcdef12-3456-7890-abcd-ef1234567890' };
const AT = '2026-12-25T10:00:00.000Z';
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('mem-episodes-'));

// why: catches an event that names its own provider or session (row-prov), which would let one session write another's episode
test('#192 normalizeEpisodeEvent takes provider and session from the caller and refuses any such key in the event', async () => {
	const { normalizeEpisodeEvent } = await import(MOD);
	const ok = normalizeEpisodeEvent(PROV, { kind: 'unit-close', at: AT, unit: 'U4', head: HEAD }, { maxTrustedEpoch: 3 });
	assert.equal(ok.ok, true, ok.errors.join('; '));
	assert.equal(ok.row.p, 'claude');
	assert.match(ok.row.sk, /^[0-9a-f]{16}$/);
	assert.ok(!JSON.stringify(ok.row).includes(PROV.sessionId), 'the raw session id never lands in the row');
	assert.equal(validateEpisodeRow(ok.row).ok, true);
	for (const key of ['provider', 'sessionId', 'p', 'sk']) {
		const bad = normalizeEpisodeEvent(PROV, { kind: 'unit-close', at: AT, [key]: 'other' }, { maxTrustedEpoch: 3 });
		assert.equal(bad.ok, false, `an event key ${key} must be refused`);
	}
	assert.equal(normalizeEpisodeEvent(null, { kind: 'unit-close', at: AT }, { maxTrustedEpoch: 3 }).ok, false, 'no caller, no row');
});

// why: catches an epoch above anchor+1 being accepted (a forged jump that would win every tie-break) or a missing anchor passing
test('#192 the epoch is clamped to the anchor: at most anchor+1, an overbound or anchor-less row is refused', async () => {
	const { normalizeEpisodeEvent, clampEpoch } = await import(MOD);
	assert.deepEqual(clampEpoch(3, 3), { ok: true, epoch: 3, status: 'valid' });
	assert.deepEqual(clampEpoch(4, 3), { ok: true, epoch: 4, status: 'next' });
	assert.equal(clampEpoch(5, 3).ok, false);
	assert.equal(clampEpoch(5, 3).status, 'overbound');
	assert.equal(clampEpoch(1, undefined).status, 'no-anchor');
	assert.equal(normalizeEpisodeEvent(PROV, { kind: 'unit-close', at: AT, epoch: 9 }, { maxTrustedEpoch: 3 }).ok, false);
	assert.equal(normalizeEpisodeEvent(PROV, { kind: 'unit-close', at: AT, epoch: 4 }, { maxTrustedEpoch: 3 }).row.ep, 4);
	assert.equal(normalizeEpisodeEvent(PROV, { kind: 'unit-close', at: AT }, {}).ok, false, 'no anchor, no row');
});

// why: catches a secret, a non-ASCII or oversize row, or a traversal path reaching the episode log
test('#192 a row is printable ASCII, 768 bytes at most, scrubbed of secrets, and names no traversal path', async () => {
	const { normalizeEpisodeEvent, EPISODE_MAX_BYTES } = await import(MOD);
	const base = { kind: 'ci-fix', at: AT };
	// Built in two pieces so this file holds no secret-shaped literal for the push scan to flag.
	const fake = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
	const secret = normalizeEpisodeEvent(PROV, { ...base, detail: `token ${fake} leaked` }, { maxTrustedEpoch: 0 });
	assert.equal(secret.ok, false, 'a secret in detail is refused');
	const trav = normalizeEpisodeEvent(PROV, { ...base, files: ['../etc/passwd'] }, { maxTrustedEpoch: 0 });
	assert.equal(trav.ok, false);
	const abs = normalizeEpisodeEvent(PROV, { ...base, files: ['//server/share/x'] }, { maxTrustedEpoch: 0 });
	assert.equal(abs.ok, false);
	const wide = normalizeEpisodeEvent(PROV, { ...base, detail: `caf\u00e9 ${'x'.repeat(400)}` }, { maxTrustedEpoch: 0 });
	assert.equal(wide.ok, true);
	assert.match(JSON.stringify(wide.row), /^[\x20-\x7e]*$/);
	assert.ok(Buffer.byteLength(JSON.stringify(wide.row)) <= EPISODE_MAX_BYTES);
});

// why: catches a missing or hard-linked anchor being treated as epoch 0 (a lifted latch) instead of stopping the writer
test('#192 the epoch anchor is read fail-closed and only ever moves forward by one', async () => {
	const { readLatchAnchor, advanceLatchAnchor, EpisodeFault } = await import(MOD);
	const dir = path.join(makeDir(), 'guard');
	assert.throws(() => readLatchAnchor(dir), (e) => e instanceof EpisodeFault && e.code === 'ANCHOR_MISSING' && e.exitCode === 2);
	assert.deepEqual(advanceLatchAnchor(dir, 0), { epoch: 0 });
	assert.deepEqual(readLatchAnchor(dir), { epoch: 0 });
	assert.throws(() => advanceLatchAnchor(dir, 2), (e) => e.code === 'ANCHOR_STEP', 'no skipping');
	assert.deepEqual(advanceLatchAnchor(dir, 1), { epoch: 1 });
	assert.throws(() => advanceLatchAnchor(dir, 0), (e) => e.code === 'ANCHOR_STEP', 'no lowering');
	fs.writeFileSync(path.join(dir, 'intake-192-latch.anchor.json'), '{"epoch":-1}');
	assert.throws(() => readLatchAnchor(dir), (e) => e.code === 'ANCHOR_CORRUPT');
	fs.rmSync(path.join(dir, 'intake-192-latch.anchor.json'));
	assert.throws(() => readLatchAnchor(dir), (e) => e.code === 'ANCHOR_MISSING', 'a deleted anchor stops the writer');
});

// why: catches the 15-minute idle rule leaking across sessions, a lower epoch reviving an abandoned episode, or MAX_OPEN not holding
test('#192 foldEpisodes closes on per-session idle over 15 minutes, abandons older epochs forward-only, and keeps at most 8 open', async () => {
	const { normalizeEpisodeEvent, foldEpisodes, MAX_OPEN } = await import(MOD);
	const row = (prov, at, ep, u) => normalizeEpisodeEvent(prov, { kind: 'build-stage', at, epoch: ep, unit: u }, { maxTrustedEpoch: 5 }).row;
	const other = { provider: 'grok', sessionId: 'grok-session-0001' };
	const t = (min) => new Date(Date.parse(AT) + min * 60000).toISOString();
	const idle = foldEpisodes([row(PROV, t(0), 1, 'a'), row(PROV, t(10), 1, 'b'), row(PROV, t(40), 1, 'c')], { now: Date.parse(t(41)) });
	assert.equal(idle.closed.length, 1, 'the 30-minute gap closes the first episode');
	assert.equal(idle.closed[0].count, 2);
	assert.equal(idle.open.length, 1);
	const cross = foldEpisodes([row(PROV, t(0), 1, 'a'), row(other, t(20), 1, 'b'), row(PROV, t(21), 1, 'c')], { now: Date.parse(t(22)) });
	assert.equal(cross.closed.length, 1, 'only the idle session closes; the other session is not the idle clock');
	const fwd = foldEpisodes([row(PROV, t(0), 1, 'a'), row(PROV, t(1), 2, 'b'), row(PROV, t(2), 1, 'c')], { now: Date.parse(t(3)) });
	assert.equal(fwd.abandoned.length, 1, 'epoch 2 abandons epoch 1');
	assert.equal(fwd.open.length, 1);
	assert.equal(fwd.open[0].ep, 2);
	assert.equal(fwd.open[0].count, 1, 'the stale epoch-1 row after epoch 2 is dropped, not folded back in');
	const many = [];
	for (let i = 0; i < MAX_OPEN + 3; i += 1) many.push(row({ provider: 'claude', sessionId: `session-number-${String(i).padStart(4, '0')}` }, t(i), 1, `u${i}`));
	const wide = foldEpisodes(many, { now: Date.parse(t(MAX_OPEN + 4)) });
	assert.equal(wide.open.length, MAX_OPEN);
	assert.equal(wide.abandoned.length, 3);
	const { groupEpisodesForDream } = await import(DREAM_MOD);
	assert.deepEqual(groupEpisodesForDream(many, { now: Date.parse(t(MAX_OPEN + 4)) }), wide, 'groupEpisodesForDream delegates cleanly to foldEpisodes');
});

// why: catches the caller being read from anything but the shell's own session variable
test('#192 callerProvFromEnv names the provider by its own session variable and nothing else', async () => {
	const { callerProvFromEnv } = await import(MOD);
	assert.deepEqual(callerProvFromEnv({ CLAUDE_CODE_SESSION_ID: 'abcdef12-3456' }), { provider: 'claude', sessionId: 'abcdef12-3456' });
	assert.equal(callerProvFromEnv({ CLAUDE_CODE_SESSION_ID: 'short' }), null);
	assert.equal(callerProvFromEnv({ PROVIDER: 'claude' }), null);
});
