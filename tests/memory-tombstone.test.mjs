// #192 C5 (Hindsight AI -> Bedrock): the owner's per-scope memory delete, its anchors, its two ways to authorize, and the
// owner-yes.cjs pieces it leans on (toolMarkers registry, ownerProof).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { recordNameOf, signMemoryRow } from '../user/kit-tools/contracts.mjs';
import '../user/kit-tools/memory-tombstone.mjs';

kitTemp.sessionRoot();

const require = createRequire(import.meta.url);
const MOD = pathToFileURL(path.resolve('user/kit-tools/memory-tombstone.mjs')).href;
const CORE = pathToFileURL(path.resolve('user/kit-tools/memory-core.mjs')).href;
const CANARY = pathToFileURL(path.resolve('user/kit-tools/memory-canary.mjs')).href;
const OWNER_YES = path.resolve('user/kit-tools/owner-yes.cjs');
const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('mem-tomb-'));

const card = (id, extra = {}) => ({ id, kind: 'trap', class: `cls-${id}`, cue: `Never repeat ${id}`, sev: 1, trust: 1, ...extra });

// A throwaway repo with one L2 card and three signed L3 cards, and the red-run key under a private claude home.
function fixture() {
	const base = makeDir();
	const repo = path.join(base, 'repo');
	fs.mkdirSync(repo);
	const init = spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
	assert.equal(init.status, 0, init.stderr);
	const common = path.join(repo, '.git');
	const claudeHome = path.join(base, 'claude');
	const guardDir = path.join(claudeHome, 'kit-guard', recordNameOf(repo));
	fs.mkdirSync(guardDir, { recursive: true });
	const key = crypto.randomBytes(32);
	fs.writeFileSync(path.join(guardDir, 'red-run.key'), key, { mode: 0o600 });
	fs.mkdirSync(path.join(repo, 'docs', 'memory'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'docs', 'memory', 'cards.jsonl'), `${JSON.stringify(card('l2-x', { tags: ['class:x'] }))}\n`);
	const l3 = [
		card('l3-a', { psid: '0123456789abcdef', pfile: 'src/a.js', files: ['src/a.js'] }),
		card('l3-b', { psid: '0123456789abcdef', pfile: 'src/b.js' }),
		card('l3-c', { pcanary: 'canary-one', psid: 'fedcba9876543210' }),
	].map((c) => JSON.stringify(signMemoryRow(c, key, 'k1')));
	fs.mkdirSync(path.join(common, 'kit-memory'), { recursive: true });
	fs.writeFileSync(path.join(common, 'kit-memory', 'curated-cards.jsonl'), `${l3.join('\n')}\n`);
	return { base, repo, common, claudeHome, guardDir, key };
}

const run = async (fx, args, extra = {}) => {
	const { runTombstone } = await import(MOD);
	return runTombstone([...args, '--repo', fx.repo], { tty: true, env: {}, now: NOW, claudeHome: fx.claudeHome, ...extra });
};
const proofFor = async (fx, by, value, ids, now = NOW) => {
	const { scopeHashOf } = await import(MOD);
	const { ownerProof } = require(OWNER_YES);
	return ownerProof(scopeHashOf(by, value, ids), { key: fx.key, now });
};
const retireA = async (fx) => run(fx, ['--by-id', 'l3-a', '--owner-proof', JSON.stringify(await proofFor(fx, 'id', 'l3-a', ['l3-a']))]);

// why: catches a traversal, UNC, invisible or malformed scope reaching the resolver, and a scope hash that depends on id order
test('#192 scope values are checked (no traversal, UNC, ZWSP) and the scope hash binds the sorted ids', async () => {
	const { checkScopeValue, scopeHashOf } = await import(MOD);
	assert.equal(checkScopeValue('file', 'src/a.js').ok, true);
	assert.equal(checkScopeValue('file', 'src\\a.js').value, 'src/a.js');
	for (const bad of ['../x', 'a/../b', '//srv/share/x', '/etc/passwd', 'C:/x', 'src//a', 'a/./b', 'a\u200bb.js', 'caf\u00e9.js', '']) {
		assert.equal(checkScopeValue('file', bad).ok, false, `${JSON.stringify(bad)} must be refused`);
	}
	assert.equal(checkScopeValue('session', 'not-hex').ok, false);
	assert.equal(checkScopeValue('session', '0123456789abcdef').ok, true);
	assert.equal(checkScopeValue('id', 'has space').ok, false);
	assert.equal(checkScopeValue('nope', 'x').ok, false);
	assert.equal(scopeHashOf('id', 'x', ['b', 'a']), scopeHashOf('id', 'x', ['a', 'b']));
	assert.notEqual(scopeHashOf('id', 'x', ['a']), scopeHashOf('id', 'x', ['a', 'b']));
	assert.match(scopeHashOf('id', 'x', ['a']), /^[0-9a-f]{64}$/);
});

// why: catches a tombstone reaching an L1 or L2 card, an empty scope passing, or a wide scope retiring more than 25 cards
test('#192 resolveTargets retires L3 cards only, refuses an L1/L2 id and an empty scope, and caps the blast at 25', async () => {
	const { resolveTargets } = await import(MOD);
	const cards = [
		{ ...card('l1-a'), _layer: 'L1' },
		{ ...card('l2-a'), _layer: 'L2' },
		{ ...card('l3-a', { pfile: 'src/a.js' }), _layer: 'L3' },
		{ ...card('l3-b', { psid: '0123456789abcdef' }), _layer: 'L3' },
		{ ...card('l3-c', { canary: { id: 'cn-1' } }), _layer: 'L3' },
	];
	assert.deepEqual(resolveTargets('id', 'l3-a', cards), { ok: true, ids: ['l3-a'], reason: '' });
	assert.equal(resolveTargets('id', 'l1-a', cards).ok, false);
	assert.match(resolveTargets('id', 'l2-a', cards).reason, /L2/);
	assert.equal(resolveTargets('id', 'missing', cards).ok, false);
	assert.deepEqual(resolveTargets('file', 'src/a.js', cards).ids, ['l3-a']);
	assert.deepEqual(resolveTargets('session', '0123456789abcdef', cards).ids, ['l3-b']);
	assert.deepEqual(resolveTargets('canary', 'cn-1', cards).ids, ['l3-c']);
	const many = Array.from({ length: 26 }, (_, i) => ({ ...card(`l3-${i}`, { psid: 'aaaaaaaaaaaaaaaa' }), _layer: 'L3' }));
	assert.equal(resolveTargets('session', 'aaaaaaaaaaaaaaaa', many).ok, false);
	assert.equal(resolveTargets('session', 'aaaaaaaaaaaaaaaa', many.slice(0, 25)).ok, true);
});

// why: catches a retire that skips authorization, a dry run that writes, or a retired card still reaching the shelf
test('#192 a dry run writes nothing, no proof means no write, and an owner proof retires the L3 card but never the L2 card', async () => {
	const fx = fixture();
	const dry = await run(fx, ['--by-id', 'l3-a', '--dry-run']);
	assert.equal(dry.ok, true, dry.lines.join('\n'));
	assert.match(dry.lines.join('\n'), /scope [0-9a-f]{64}/);
	assert.equal(fs.existsSync(path.join(fx.common, 'kit-memory', 'tombstones.jsonl')), false, 'a dry run writes nothing');
	const none = await run(fx, ['--by-id', 'l3-a']);
	assert.equal(none.ok, false);
	assert.equal(none.exitCode, 1);
	assert.match(none.lines.join('\n'), /refused/);
	const l2 = await run(fx, ['--by-id', 'l2-x', '--dry-run']);
	assert.equal(l2.ok, false, 'an L2 card is never a target');
	const done = await retireA(fx);
	assert.equal(done.ok, true, done.lines.join('\n'));
	assert.match(done.lines[0], /retired 1 cards via owner-proof; 1 tombstone rows/);
	const { loadShelf } = await import(CORE);
	const shelf = loadShelf({ repoRoot: fx.repo, commonDir: fx.common, key: fx.key });
	const ids = shelf.cards.map((c) => c.id).sort();
	assert.deepEqual(ids, ['l2-x', 'l3-b', 'l3-c']);
	assert.deepEqual(shelf.tombstonedIds, ['l3-a']);
	const row = JSON.parse(fs.readFileSync(path.join(fx.common, 'kit-memory', 'tombstones.jsonl'), 'utf8').trim());
	const { validateTombstoneRow } = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	assert.equal(validateTombstoneRow(row).ok, true);
	assert.deepEqual(row.targetIds, ['l3-a']);
});

// why: catches an agent shell, a stale or foreign proof, or a replayed nonce retiring cards
test('#192 an owner proof is refused off a terminal, for another scope, when stale, forged or replayed', async () => {
	const { authorize, scopeHashOf } = await import(MOD);
	const fx = fixture();
	const scope = scopeHashOf('id', 'l3-a', ['l3-a']);
	const proof = await proofFor(fx, 'id', 'l3-a', ['l3-a']);
	const args = { guardDir: fx.guardDir, key: fx.key, scope, now: NOW };
	assert.equal(authorize({ ...args, ownerProof: proof, tty: false }).ok, false, 'no terminal, no owner proof');
	const other = await proofFor(fx, 'id', 'l3-b', ['l3-b']);
	assert.match(authorize({ ...args, ownerProof: other, tty: true }).reason, /another scope/);
	const stale = await proofFor(fx, 'id', 'l3-a', ['l3-a'], NOW - 16 * 60 * 1000);
	assert.match(authorize({ ...args, ownerProof: stale, tty: true }).reason, /fresh/);
	assert.equal(authorize({ ...args, ownerProof: { ...proof, hmac: '0'.repeat(64) }, tty: true }).ok, false);
	assert.equal(authorize({ ...args, ownerProof: { ...proof, act: 'merge' }, tty: true }).ok, false);
	const ok = authorize({ ...args, ownerProof: proof, tty: true });
	assert.equal(ok.ok, true, ok.reason);
	assert.match(authorize({ ...args, ownerProof: proof, tty: true }).reason, /already used/);
	assert.equal(authorize({ ...args, tty: true }).ok, false, 'no proof and no receipt');
});

// why: catches the non-owner path accepting a receipt for another scope, an expired one, a canary receipt, or a replay
test('#192 a memory-canary tombstone receipt retires once for its own scope within 15 minutes', async () => {
	const { authorize, scopeHashOf } = await import(MOD);
	const { signTombstoneReceipt, verifyTombstoneReceipt } = await import(CANARY);
	const fx = fixture();
	fs.mkdirSync(path.join(fx.claudeHome, 'kit-guard'), { recursive: true });
	fs.writeFileSync(path.join(fx.claudeHome, 'kit-guard', 'memory-canary.key'), crypto.randomBytes(32), { mode: 0o600 });
	const keyOpts = { claudeHome: fx.claudeHome };
	const scope = scopeHashOf('id', 'l3-a', ['l3-a']);
	const receipt = signTombstoneReceipt({ scopeHash: scope, canaryId: 'canary-one', issuedAt: new Date(NOW).toISOString() }, keyOpts);
	assert.deepEqual(Object.keys(receipt), ['scopeHash', 'nonce', 'issuedAt', 'canaryId', 'hmac']);
	assert.ok(Buffer.byteLength(JSON.stringify(receipt)) <= 400);
	assert.equal(verifyTombstoneReceipt(receipt, { ...keyOpts, scopeHash: scope, now: NOW }).ok, true);
	assert.equal(verifyTombstoneReceipt(receipt, { ...keyOpts, scopeHash: '1'.repeat(64), now: NOW }).reason, 'scope_mismatch');
	assert.equal(verifyTombstoneReceipt(receipt, { ...keyOpts, scopeHash: scope, now: NOW + 16 * 60 * 1000 }).reason, 'receipt_expired');
	assert.equal(verifyTombstoneReceipt({ ...receipt, canaryId: 'canary-two' }, { ...keyOpts, scopeHash: scope, now: NOW }).reason, 'invalid_hmac');
	assert.equal(verifyTombstoneReceipt({ ...receipt, extra: 1 }, { ...keyOpts, scopeHash: scope, now: NOW }).ok, false);
	const file = path.join(fx.base, 'receipt.json');
	fs.writeFileSync(file, JSON.stringify(receipt));
	const via = (f) => authorize({ guardDir: fx.guardDir, key: fx.key, scope, receiptFile: f, receiptOpts: keyOpts, tty: false, now: NOW });
	const first = via(file);
	assert.equal(first.ok, true, first.reason);
	assert.equal(first.via, 'canary-receipt');
	assert.match(via(file).reason, /already used/);
	assert.equal(via(path.join(fx.base, 'missing.json')).ok, false);
});

// why: catches a shortened, removed, forged or re-ordered tombstone file passing as in force (the latch lifted by deleting evidence)
test('#192 loadTombstones stops (exit 2) on a deleted anchor, a shrunk or removed file, a forged row, and rows past the anchor', async () => {
	const { loadTombstones, TombstoneFault } = await import(MOD);
	const fx = fixture();
	const load = () => loadTombstones({ common: fx.common, guardDir: fx.guardDir, key: fx.key });
	assert.equal(load().count, 0, 'a fresh project has no tombstones');
	assert.equal((await retireA(fx)).ok, true);
	assert.deepEqual([...load().ids], ['l3-a']);
	const file = path.join(fx.common, 'kit-memory', 'tombstones.jsonl');
	const anchor = path.join(fx.guardDir, 'tombstones.anchor.json');
	const good = fs.readFileSync(file, 'utf8');
	const goodAnchor = fs.readFileSync(anchor, 'utf8');
	const stops = (code) => assert.throws(load, (e) => e instanceof TombstoneFault && e.exitCode === 2 && e.hookFault === true && e.code === code, code);
	fs.rmSync(anchor);
	stops('UPGRADE_REPAIR_REQUIRED');
	fs.writeFileSync(anchor, goodAnchor);
	fs.writeFileSync(file, '');
	stops('TOMBSTONE_ROLLBACK');
	fs.rmSync(file);
	stops('TOMBSTONE_ROLLBACK');
	fs.writeFileSync(file, good.replace(/"hmac":"[0-9a-f]/, '"hmac":"z'));
	stops('HMAC_TAMPER');
	fs.writeFileSync(file, good);
	assert.equal(load().count, 1, 'restored: reads again');
	fs.writeFileSync(path.join(fx.common, 'kit-memory', 'tombstones.epoch.json'), '{"count":0,"digest":"x"}');
	stops('EPOCH_MISMATCH');
});

// why: catches a repair that signs unsigned state, shrinks the count, reads a missing file as zero rows, or leaves a crash unmarked
test('#192 repairGuardAnchors heals a crash or a lost anchor only to the state the intent or epoch file names, never shrinking', async () => {
	const { loadTombstones, repairGuardAnchors, appendTombstones, scopeHashOf } = await import(MOD);
	const fx = fixture();
	const load = () => loadTombstones({ common: fx.common, guardDir: fx.guardDir, key: fx.key });
	const repair = () => repairGuardAnchors({ common: fx.common, guardDir: fx.guardDir, key: fx.key });
	assert.equal((await retireA(fx)).ok, true);
	const intent = path.join(fx.guardDir, 'commit-intent.json');
	const anchor = path.join(fx.guardDir, 'tombstones.anchor.json');
	const state = JSON.parse(fs.readFileSync(anchor, 'utf8'));
	fs.writeFileSync(intent, JSON.stringify({ before: { count: 0, digest: '0'.repeat(64) }, after: state, at: new Date(NOW).toISOString() }));
	assert.throws(load, (e) => e.code === 'UPGRADE_REPAIR_REQUIRED', 'a crash marker stops every reader');
	assert.deepEqual(repair(), { ok: true, count: 1, reason: '' });
	assert.equal(fs.existsSync(intent), false);
	assert.equal(load().count, 1);
	fs.rmSync(anchor);
	assert.throws(load, (e) => e.code === 'UPGRADE_REPAIR_REQUIRED');
	assert.equal(repair().ok, true, 'a lost anchor is restored from rows the epoch file also names');
	assert.equal(load().count, 1);
	fs.writeFileSync(intent, JSON.stringify({ before: { count: 5, digest: '1'.repeat(64) }, after: { count: 6, digest: '2'.repeat(64) }, at: new Date(NOW).toISOString() }));
	assert.equal(repair().ok, false, 'an intent that names neither the before nor the after state is refused');
	fs.rmSync(intent);
	fs.rmSync(path.join(fx.common, 'kit-memory', 'tombstones.jsonl'));
	assert.match(repair().reason, /missing file is not zero rows/);
	// A second append through the lock keeps the chain and the anchor in step.
	const fx2 = fixture();
	assert.equal((await retireA(fx2)).ok, true);
	const more = appendTombstones({ common: fx2.common, guardDir: fx2.guardDir, key: fx2.key, by: 'id', ids: ['l3-b', 'l3-c'], scope: scopeHashOf('id', 'l3-b', ['l3-b', 'l3-c']), now: NOW });
	assert.deepEqual(more, { ok: true, added: 2, count: 2 });
	assert.equal(loadTombstones({ common: fx2.common, guardDir: fx2.guardDir, key: fx2.key }).count, 2);
	assert.equal(appendTombstones({ common: fx2.common, guardDir: fx2.guardDir, key: fx2.key, by: 'id', ids: ['l3-b'], scope: '3'.repeat(64), now: NOW }).added, 0, 'an id already retired adds no row');
});

// why: catches the repair or the tombstone write running from an agent shell
test('#192 ownerTerminal is false in a shell that holds any of the 17 agent, CI or vendor variables', async () => {
	const { ownerTerminal, OWNER_TTY_MARKERS } = await import(MOD);
	assert.equal(OWNER_TTY_MARKERS.length, 17);
	assert.equal(ownerTerminal({ env: {}, isTTY: true }), true);
	assert.equal(ownerTerminal({ env: {}, isTTY: false }), false);
	for (const m of OWNER_TTY_MARKERS) assert.equal(ownerTerminal({ env: { [m]: '1' }, isTTY: true }), false, m);
	assert.equal(ownerTerminal({ env: { ANTIGRAVITY_APP_DATA: 'x' }, isTTY: true }), true, 'the app-data folder is not a session marker');
});

// why: catches a proof owner-yes.cjs signs that memory-tombstone.mjs cannot verify, or a proof for the wrong act or scope
test('#192 owner-yes.cjs ownerProof verifies under memory-tombstone.mjs and nowhere else', async () => {
	const { verifyOwnerProof, scopeHashOf } = await import(MOD);
	const { ownerProof, toolMarkers } = require(OWNER_YES);
	const key = crypto.randomBytes(32);
	const scope = scopeHashOf('id', 'l3-a', ['l3-a']);
	const proof = ownerProof(scope, { key, now: NOW });
	assert.match(proof.recordId, /^[0-9a-f]{16}$/);
	assert.equal(proof.alg, 'hmac-sha256');
	assert.equal(verifyOwnerProof(proof, { key, scope, now: NOW }).ok, true);
	assert.equal(verifyOwnerProof(proof, { key: crypto.randomBytes(32), scope, now: NOW }).ok, false);
	assert.equal(verifyOwnerProof({ ...proof, recordId: 'f'.repeat(16) }, { key, scope, now: NOW }).ok, false);
	assert.throws(() => ownerProof('not-a-scope', { key }), /64-hex/);
	assert.throws(() => ownerProof(scope, { dirs: ['Z:/no/such/project'], claudeHome: path.resolve('no-such-claude-home') }), /red-run key/);
	const tools = toolMarkers();
	for (const m of ['CLAUDECODE', 'AI_AGENT', 'CODEX_THREAD_ID', 'CURSOR_AGENT']) assert.ok(tools.includes(m), m);
	assert.ok(!tools.includes('CLAUDE_CODE_SESSION_ID'), 'a session marker is never in toolMarkers: an in-session owner pop-up push stays open');
	assert.ok(!tools.includes('CI'), 'a CI marker is never in toolMarkers');
});

// why: guard proof: catches agent-markers.json dropping a core marker, or a tampered registry (link, folder, bad JSON) failing open
test('#214 owner-yes.cjs reads toolMarkers only, adds to the core floor, fails closed on a bad registry, and falls back to the floor when it is absent', async () => {
	// Two folders down, so the copy's repo-root fallback (two levels up, kit.mjs present) points at a folder with no kit in it.
	const dir = path.join(makeDir(), 'a', 'b');
	fs.mkdirSync(dir, { recursive: true });
	const copy = path.join(dir, 'owner-yes.cjs');
	fs.copyFileSync(OWNER_YES, copy);
	const reg = path.join(dir, 'agent-markers.json');
	const load = () => {
		delete require.cache[require.resolve(copy)];
		return require(copy);
	};
	assert.deepEqual(load().toolMarkers(), ['CLAUDECODE', 'AI_AGENT'], 'ENOENT: the hard-coded floor, nothing else');
	fs.writeFileSync(reg, JSON.stringify({ toolMarkers: ['NEW_TOOL'], sessionMarkers: ['SESSION_ONLY'], ciMarkers: ['CI_ONLY'] }));
	const added = load().toolMarkers();
	assert.deepEqual(added, ['CLAUDECODE', 'AI_AGENT', 'NEW_TOOL'], 'toolMarkers only: never sessionMarkers or ciMarkers');
	fs.writeFileSync(reg, JSON.stringify({ toolMarkers: [], sessionMarkers: [], ciMarkers: [] }));
	assert.deepEqual(load().toolMarkers(), ['CLAUDECODE', 'AI_AGENT'], 'an emptied registry never drops a core marker');
	for (const bad of ['{not json', '[]', '{"toolMarkers":["ok"],"sessionMarkers":[]}', '{"toolMarkers":["bad name"],"sessionMarkers":[],"ciMarkers":[]}', '{"toolMarkers":"CLAUDECODE","sessionMarkers":[],"ciMarkers":[]}']) {
		fs.writeFileSync(reg, bad);
		assert.throws(() => load().toolMarkers(), /cannot be trusted/, bad);
	}
	fs.rmSync(reg);
	fs.mkdirSync(reg);
	assert.throws(() => load().toolMarkers(), /not a plain file/, 'a folder in its place fails closed');
	fs.rmSync(reg, { recursive: true });
	const target = path.join(dir, 'real.json');
	fs.writeFileSync(target, JSON.stringify({ toolMarkers: [], sessionMarkers: [], ciMarkers: [] }));
	let linked = true;
	try { fs.symlinkSync(target, reg); } catch { linked = false; }
	if (linked) assert.throws(() => load().toolMarkers(), /not a plain file/, 'a symlink fails closed');
	fs.rmSync(reg, { force: true });
	const src = fs.readFileSync(OWNER_YES, 'utf8');
	assert.match(src, /const TOOL_MARKERS_FLOOR = \['CLAUDECODE', 'AI_AGENT'\];/);
	assert.doesNotMatch(src, /reg\.(sessionMarkers|ciMarkers)\b/, 'only toolMarkers is read at the recordCli site');
});
