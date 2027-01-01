// M7 (EVT-0269 option 2, intake 101 and 104 option 2b): user/kit-tools/kit-approve.cjs, the owner's yes as a passkey tap.
// Each test plays the authenticator itself (a P-256 key from node's crypto) against the real verifier, in a throwaway
// Claude folder and a throwaway git repo, so a check that is switched off shows as a yes that should have been a no.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const SRC = path.resolve('user/kit-tools/kit-approve.cjs');
const A = require(SRC);
const T = A.testing;
const PORT = 47999;
const ORIGIN = `http://localhost:${PORT}`;
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...a) => { const r = spawnSync('git', [...ID, ...a], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

// A repo with one script that imports one sibling, committed on main.
function repo() {
	const dir = kitTemp.makeTemp('ka-repo-');
	git(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'scripts'));
	fs.writeFileSync(path.join(dir, 'scripts', 's.mjs'), "import { x } from './lib.mjs';\nconsole.log(x);\n");
	fs.writeFileSync(path.join(dir, 'scripts', 'lib.mjs'), 'export const x = 1;\n');
	git(dir, 'add', '.');
	git(dir, 'commit', '-qm', 'init');
	return dir;
}

// CBOR the tests need to build a registration: a byte string header, the COSE key and the attestation object.
const bytesHead = (n) => (n < 24 ? Buffer.from([0x40 + n]) : n < 256 ? Buffer.from([0x58, n]) : Buffer.from([0x59, n >> 8, n & 255]));
const text = (s) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);
const cose = (x, y, alg = -7, kty = 2, crv = 1) => Buffer.concat([Buffer.from([0xa5, 0x01, kty, 0x03, alg < 0 ? 0x20 - 1 - alg - 0 : alg, 0x20, crv, 0x21, 0x58, 32]), x, Buffer.from([0x22, 0x58, 32]), y]);

// An authenticator: one P-256 key, its credential id, and the flags and counter it reports.
function authenticator(o = {}) {
	const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
	const jwk = publicKey.export({ format: 'jwk' });
	const credId = crypto.randomBytes(16);
	const me = { privateKey, publicKey, credId, id: b64u(credId), be: 1, bs: 1, count: 0, ...o };
	const flagsOf = (extra = 0x05) => extra | (me.be ? 0x08 : 0) | (me.bs ? 0x10 : 0);
	me.register = ({ challenge, origin = ORIGIN, alg = -7, curveByte = 1, flags } = {}) => {
		const rpId = new URL(origin).hostname;
		const x = Buffer.from(jwk.x, 'base64url');
		const y = Buffer.from(jwk.y, 'base64url');
		const key = cose(x, y, alg, 2, curveByte);
		const authData = Buffer.concat([sha(rpId), Buffer.from([flags ?? flagsOf(0x45)]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, credId.length]), credId, key]);
		const obj = Buffer.concat([Buffer.from([0xa3]), text('fmt'), text('none'), text('attStmt'), Buffer.from([0xa0]), text('authData'), bytesHead(authData.length), authData]);
		const client = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin }));
		return { id: me.id, rawId: me.id, response: { attestationObject: b64u(obj), clientDataJSON: b64u(client) } };
	};
	me.sign = ({ challenge, origin = ORIGIN, rpId = new URL(origin).hostname, flags, count = me.count, type = 'webauthn.get', extra = {}, p1363 = false, tamper = false } = {}) => {
		const authData = Buffer.concat([sha(rpId), Buffer.from([flags ?? flagsOf()]), Buffer.from([count >>> 24, count >>> 16, count >>> 8, count].map((n) => n & 255))]);
		const client = Buffer.from(JSON.stringify({ type, challenge, origin, ...extra }));
		const sig = crypto.sign('sha256', Buffer.concat([authData, sha(client)]), { key: privateKey, dsaEncoding: p1363 ? 'ieee-p1363' : 'der' });
		if (tamper) authData[36] ^= 1;
		return { id: me.id, rawId: me.id, response: { authenticatorData: b64u(authData), clientDataJSON: b64u(client), signature: b64u(sig) } };
	};
	return me;
}

// The world: a Claude folder, a repo, a clock, an approver over them, and (unless told) an enrolled authenticator.
function world({ enroll = true, auth = {}, deps = {} } = {}) {
	const home = kitTemp.makeTemp('ka-home-');
	const dir = repo();
	const clock = { t: 1796904000000 }; // 2026-12-10T12:00:00Z, a fixed stamp
	const ap = T.makeApprover({ home, now: () => clock.t, ...deps });
	const me = authenticator(auth);
	if (enroll) {
		const b = ap.beginEnroll();
		assert.equal(b.ok, true, b.why);
		const f = ap.finishEnroll(me.register({ challenge: b.challenge }), PORT);
		assert.equal(f.ok, true, f.why);
	}
	const action = (kind = 'run-script', args = ['node', 'scripts/s.mjs', 'a']) => T.actionOf(kind, args, dir);
	const ask = (act = action()) => { const r = ap.request(act); assert.equal(r.ok, true, r.why); return r; };
	return { home, dir, clock, ap, me, action, ask, state: () => JSON.parse(fs.readFileSync(path.join(home, 'kit-guard', 'kit-approve-state.json'), 'utf8')) };
}
const approve = (w, r, o = {}) => w.ap.submit(w.me.sign({ challenge: r.challenge, ...o }), PORT);

// why: guards rule:security-standards (the challenge is what the key signs; one changed field must be a different challenge)
test('the challenge is the base64url SHA-256 of the canonical request, whatever the key order', () => {
	const a = { v: 'kit-approve/v1', kind: 'run-script', n: 1, nested: { b: 2, a: [1, 'x'] } };
	const b = { nested: { a: [1, 'x'], b: 2 }, n: 1, kind: 'run-script', v: 'kit-approve/v1' };
	assert.equal(T.canon(a), T.canon(b));
	assert.equal(T.challengeOf(a), b64u(crypto.createHash('sha256').update(T.canon(a)).digest()));
	assert.notEqual(T.challengeOf(a), T.challengeOf({ ...a, n: 2 }));
	assert.throws(() => T.canon({ f() {} }));
	assert.throws(() => T.canon({ n: NaN }));
});

// why: guards rule:security-standards (a tap approves the request it was shown, signed ES256 in DER or P1363 form)
test('a valid assertion approves exactly the request asked, in DER and in P1363 signature form', () => {
	for (const p1363 of [false, true]) {
		const w = world();
		const r = w.ask();
		assert.equal(w.ap.isApproved(w.action()), false, 'asked is not yet approved');
		const got = approve(w, r, { p1363, count: 0 });
		assert.equal(got.ok, true, got.why);
		assert.equal(w.ap.isApproved(w.action()), true);
		assert.equal(w.ap.isApproved(w.action('run-script', ['node', 'scripts/s.mjs', 'b'])), false, 'other arguments');
		assert.equal(w.ap.isApproved(w.action('test-scope', ['node', '--test', 'scripts/s.mjs'])), false, 'another kind');
	}
});

// why: guards rule:security-standards (each WebAuthn field the verifier reads must be able to refuse)
test('an assertion with a wrong type, origin, challenge, rp id, flag, signature or credential is refused', () => {
	const bad = [
		['type', { type: 'webauthn.create' }, /webauthn\.get/],
		['origin', { origin: 'http://localhost:1' }, /origin/],
		['challenge', { challenge: 'AAAA' }, /challenge|waiting/],
		['rp id', { rpId: 'example.com' }, /relying party/],
		['user presence', { flags: 0x04 | 0x08 | 0x10 }, /presence/],
		['user verification', { flags: 0x01 | 0x08 | 0x10 }, /verification/],
		['cross origin', { extra: { crossOrigin: true } }, /cross-origin/],
		['signature', { tamper: true }, /signature/],
	];
	for (const [what, o, want] of bad) {
		const w = world();
		const r = w.ask();
		const got = approve(w, r, o);
		assert.equal(got.ok, false, what);
		assert.match(got.why, want, what);
		assert.equal(w.ap.isApproved(w.action()), false, what);
	}
	const w = world();
	const r = w.ask();
	const other = authenticator();
	const got = w.ap.submit(other.sign({ challenge: r.challenge }), PORT);
	assert.equal(got.ok, false, 'another authenticator');
	// Safari writes crossOrigin: false; that is allowed.
	assert.equal(approve(w, r, { extra: { crossOrigin: false } }).ok, true);
});

// why: guards rule:security-standards (R3: one algorithm, ES256 on P-256; no soft Ed25519 key, no other curve)
test('enrollment takes only an ES256 P-256 key and only once, and R3 holds no Ed25519 in the source', () => {
	for (const o of [{ alg: -8 }, { curveByte: 2 }, { flags: 0x05 }, { flags: 0x04 | 0x40 }]) {
		const w = world({ enroll: false });
		const b = w.ap.beginEnroll();
		const f = w.ap.finishEnroll(w.me.register({ challenge: b.challenge, ...o }), PORT);
		assert.equal(f.ok, false, JSON.stringify(o));
		assert.equal(w.ap.status().enrolled, false);
	}
	const w = world();
	assert.equal(w.ap.status().enrolled, true);
	assert.equal(w.ap.beginEnroll().ok, false, 'a second enrollment');
	assert.equal(/ed25519/i.test(fs.readFileSync(SRC, 'utf8')), false);
	const wrongOrigin = world({ enroll: false });
	const b = wrongOrigin.ap.beginEnroll();
	assert.equal(wrongOrigin.ap.finishEnroll(wrongOrigin.me.register({ challenge: b.challenge, origin: 'https://evil.example' }), PORT).ok, false);
	const local = world({ enroll: false });
	const b2 = local.ap.beginEnroll();
	assert.equal(local.ap.finishEnroll(local.me.register({ challenge: b2.challenge, origin: 'https://box.local' }), PORT).ok, false, 'a .local page');
});

// why: guards rule:security-standards (R1-v2 C4 C5: the counter policy, case by case)
test('counterVerdict: a synced key may stay at 0, nothing else may go back, stand still or flip BE', () => {
	const v = (o) => T.counterVerdict({ stored: 0, counterRequired: false, enrolledBe: 1, be: 1, bs: 1, signCount: 0, ...o });
	assert.equal(v({}), '', 'counterRequired false, synced BE=1 BS=1, 0 to 0');
	assert.match(v({ stored: 5 }), /above 0 back to 0/, '>0 to 0');
	assert.match(v({ stored: 5, signCount: 3 }), /backwards/, 'regression');
	assert.match(v({ stored: 5, signCount: 5 }), /backwards|stood still/, 'no step');
	assert.equal(v({ stored: 5, signCount: 6 }), '', 'a counting synced key still goes up');
	assert.match(v({ counterRequired: true }), /must count/, 'counterRequired true with 0');
	assert.equal(v({ counterRequired: true, signCount: 1 }), '');
	assert.match(v({ counterRequired: true, stored: 4, signCount: 4 }), /did not go up/);
	assert.match(v({ bs: 1, be: 0, enrolledBe: 0 }), /without backup eligibility/, 'BS without BE');
	assert.match(v({ be: 0, bs: 0 }), /backup eligibility changed|synced/, 'BE mutation');
	assert.match(v({ enrolledBe: 0, be: 1 }), /backup eligibility changed/, 'BE mutation upward');
	assert.match(v({ bs: 0 }), /synced passkey/, 'zero from a key that is not backed up');
});

// why: guards rule:security-standards (a counter that goes wrong is refused at the verifier, and the counter is kept)
test('the counter is held across asks: a hardware-style key must count up and a replayed count is refused', () => {
	const w = world({ auth: { be: 0, bs: 0 } });
	assert.equal(w.state().counter, 0);
	const r1 = w.ask();
	assert.match(approve(w, r1, { count: 0 }).why, /must count/);
	assert.equal(approve(w, r1, { count: 7 }).ok, true);
	assert.equal(w.state().counter, 7);
	const r2 = w.ask(w.action('run-script', ['node', 'scripts/s.mjs', 'again']));
	assert.match(approve(w, r2, { count: 7 }).why, /did not go up/);
	assert.equal(w.state().counter, 7, 'a refused tap does not move the counter');
	assert.equal(approve(w, r2, { count: 8 }).ok, true);
	const synced = world();
	const s1 = synced.ask();
	assert.equal(approve(synced, s1, { count: 0 }).ok, true, 'synced key 0 to 0');
	const s2 = synced.ask(synced.action('run-script', ['node', 'scripts/s.mjs', 'x']));
	assert.equal(approve(synced, s2, { count: 3 }).ok, true);
	const s3 = synced.ask(synced.action('run-script', ['node', 'scripts/s.mjs', 'y']));
	assert.match(approve(synced, s3, { count: 0 }).why, /above 0 back to 0/, '>0 to 0 once it has counted');
});

// why: guards rule:security-standards (spentChallenges: one signed answer is one yes, kept on disk)
test('a signed answer is spent: it cannot be sent twice, even to a new process on the same folder', () => {
	const w = world();
	const r = w.ask();
	const signed = w.me.sign({ challenge: r.challenge });
	assert.equal(w.ap.submit(signed, PORT).ok, true);
	assert.match(w.ap.submit(signed, PORT).why, /already used/);
	const again = T.makeApprover({ home: w.home, now: () => w.clock.t });
	assert.match(again.submit(signed, PORT).why, /already used/);
	assert.ok(w.state().spent[r.challenge], 'the spent challenge is on disk');
});

// why: guards rule:security-standards (TTL at most 30 minutes, on the request and on the disk copy of it)
test('a yes lasts 30 minutes at most, and a request or approval edited on disk to last longer is not honoured', () => {
	const w = world();
	const r = w.ask();
	assert.equal(r.payload.expiresAt - r.payload.issuedAt, 30 * 60 * 1000);
	approve(w, r);
	w.clock.t += 29 * 60 * 1000;
	assert.equal(w.ap.isApproved(w.action()), true, 'at 29 minutes');
	w.clock.t += 2 * 60 * 1000;
	assert.equal(w.ap.isApproved(w.action()), false, 'at 31 minutes');
	// A request asked now, then waiting past its 30 minutes, cannot be answered.
	const late = world();
	const r2 = late.ask();
	late.clock.t += 31 * 60 * 1000;
	assert.match(late.me && approve(late, r2).why, /waiting|30 minutes/);
	// A payload whose window was stretched on disk fails the challenge or the TTL check.
	const edit = world();
	const r3 = edit.ask();
	const s = edit.state();
	s.pending[r3.challenge].payload.expiresAt += 3600 * 1000;
	fs.writeFileSync(path.join(edit.home, 'kit-guard', 'kit-approve-state.json'), JSON.stringify(s));
	assert.match(approve(edit, r3).why, /does not match its challenge|30 minutes/);
	const stretched = world();
	const r4 = stretched.ask();
	approve(stretched, r4);
	const s2 = stretched.state();
	const a = s2.approvals[r4.challenge];
	a.payload.expiresAt += 3600 * 1000;
	a.expiresAt += 3600 * 1000;
	fs.writeFileSync(path.join(stretched.home, 'kit-guard', 'kit-approve-state.json'), JSON.stringify(s2));
	assert.equal(stretched.ap.isApproved(stretched.action()), false, 'a stretched approval is not found under its challenge');
});

// why: guards rule:security-standards (the yes is for this repo, this HEAD, this base and these exact bytes)
test('the yes ends when HEAD moves, a script or an import changes, or the worktree changes under it', () => {
	const w = world();
	const r = w.ask();
	approve(w, r);
	assert.equal(w.ap.isApproved(w.action()), true);
	fs.appendFileSync(path.join(w.dir, 'scripts', 'lib.mjs'), '// changed\n');
	assert.equal(w.ap.isApproved(w.action()), false, 'an imported file changed (closure and dirty hash)');
	fs.writeFileSync(path.join(w.dir, 'scripts', 'lib.mjs'), 'export const x = 1;\n');
	assert.equal(w.ap.isApproved(w.action()), true, 'put back, it is the approved state again');
	fs.writeFileSync(path.join(w.dir, 'scripts', 'new.txt'), 'x');
	assert.equal(w.ap.isApproved(w.action()), false, 'a new untracked file changes the worktree hash');
	fs.rmSync(path.join(w.dir, 'scripts', 'new.txt'));
	assert.equal(w.ap.isApproved(w.action()), true);
	fs.writeFileSync(path.join(w.dir, 'other.txt'), 'x');
	git(w.dir, 'add', '.');
	git(w.dir, 'commit', '-qm', 'next');
	assert.equal(w.ap.isApproved(w.action()), false, 'HEAD moved');
	// The base ref and the repo root come from live git too.
	const base = world({ deps: { gitResolver: (cwd) => ({ ...T.liveGit(cwd), baseRef: 'main' }) } });
	const rb = base.ask();
	approve(base, rb);
	assert.equal(base.ap.isApproved(base.action()), true);
	const moved = T.makeApprover({ home: base.home, now: () => base.clock.t, gitResolver: (cwd) => ({ ...T.liveGit(cwd), baseRef: 'develop' }) });
	assert.equal(moved.isApproved(base.action()), false, 'another base ref');
	const elsewhere = T.makeApprover({ home: base.home, now: () => base.clock.t, gitResolver: (cwd) => ({ ...T.liveGit(cwd), repoRoot: '/some/other/repo' }) });
	assert.equal(elsewhere.isApproved(base.action()), false, 'another repo root');
	// The repo moving between the ask and the tap is refused at the tap.
	const mid = world();
	const rm = mid.ask();
	fs.writeFileSync(path.join(mid.dir, 'z.txt'), 'x');
	git(mid.dir, 'add', '.');
	git(mid.dir, 'commit', '-qm', 'moved');
	assert.match(approve(mid, rm).why, /repo moved/);
});

// why: guards rule:security-standards (R2-v2 C7 C8: closureSha256 fails closed on what it cannot hash)
test('closureSha256 hashes the files a script reaches, and fails closed on bare, unresolved and computed imports', () => {
	const dir = kitTemp.makeTemp('ka-closure-');
	const put = (rel, body) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
	put('a.mjs', "import fs from 'node:fs';\nimport p from 'path';\nimport { b } from './sub/b.mjs';\nconst c = require('./c.cjs');\n");
	put('sub/b.mjs', "export const b = 1;\nimport('../d.js');\n");
	put('c.cjs', "module.exports = 1;\n");
	put('d.js', 'export default 1;\n');
	const h1 = T.closureSha256(dir, ['a.mjs']);
	assert.match(h1, /^[0-9a-f]{64}$/);
	assert.equal(T.closureSha256(dir, ['a.mjs']), h1, 'stable');
	put('d.js', 'export default 2;\n');
	assert.notEqual(T.closureSha256(dir, ['a.mjs']), h1, 'a file two imports deep changed it');
	for (const [name, body, want] of [
		['bare.mjs', "import x from 'lodash';\n", /lodash/],
		['gone.mjs', "import x from './missing.mjs';\n", /does not resolve/],
		['dyn.mjs', 'const m = await import(name);\n', /computed name/],
		['req.cjs', 'const m = require(name);\n', /computed name/],
		['tpl.cjs', 'const m = require(`./x${1}`);\n', /computed name/],
		['abs.mjs', "import x from '/etc/passwd';\n", /not a file in the repo/],
		['reex.mjs', "export * from 'left-pad';\n", /left-pad/],
	]) {
		put(name, body);
		assert.throws(() => T.closureSha256(dir, [name]), want, name);
	}
	put('esc.mjs', "import x from '../outside.mjs';\n");
	assert.throws(() => T.closureSha256(dir, ['esc.mjs']), /outside the repo|does not resolve/);
	for (const [name, body] of [['alias.mjs', "import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);\nr('./c.cjs');\n"], ['held.cjs', 'const r = require;\nr("./c.cjs");\n'], ['lit.mjs', "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('./c.cjs');\n"]]) {
		put(name, body);
		assert.throws(() => T.closureSha256(dir, [name]), /another name for require/, name);
	}
	// A file git ignores never shows in the worktree hash, so the closure refuses it.
	const w = world({ enroll: false });
	fs.writeFileSync(path.join(w.dir, '.gitignore'), 'scripts/ign.mjs\n');
	fs.writeFileSync(path.join(w.dir, 'scripts', 'ign.mjs'), 'export const i = 1;\n');
	fs.writeFileSync(path.join(w.dir, 'scripts', 'uses.mjs'), "import { i } from './ign.mjs';\n");
	assert.throws(() => T.closureSha256(w.dir, ['scripts/uses.mjs']), /ignored by git/);
	assert.match(T.closureSha256(w.dir, ['scripts/s.mjs']), /^[0-9a-f]{64}$/, 'a tracked closure still hashes');
	put('.claude/g.mjs', 'export {};\n');
	assert.throws(() => T.closureSha256(dir, ['.claude/g.mjs']), /no tap approves/, 'a guard folder');
});

// why: guards rule:security-standards (test-scope:*, destructive, outward and bypass commands are never approved by a tap)
test('a request for a banned kind or command is refused before it is written', () => {
	const w = world();
	const ban = (kind, args) => { const act = { kind, args, cwd: w.dir, files: ['scripts/s.mjs'] }; const r = w.ap.request(act); assert.equal(r.ok, false, `${kind} ${args.join(' ')}`); return r.why; };
	assert.match(ban('test-scope:skip', ['node', '--test', 'scripts/s.mjs']), /test-scope:\*/);
	assert.match(ban('anything-else', ['node', 'scripts/s.mjs']), /not one a tap approves/);
	for (const cmd of ['rm -rf x', 'git clean -fdx', 'git reset --hard', 'Remove-Item x']) assert.match(ban('run-script', ['node', 'scripts/s.mjs', ...cmd.split(' ')]), /destructive/, cmd);
	for (const cmd of ['git push origin main', 'gh pr merge 1', 'curl http://x', 'npm publish']) assert.match(ban('run-script', ['node', 'scripts/s.mjs', ...cmd.split(' ')]), /outward/, cmd);
	for (const cmd of ['--no-verify', 'core.hooksPath=x', 'NODE_OPTIONS=--require', 'GIT_DIR=x', 'KIT_PUSH_APPROVED=1', 'eval x']) assert.match(ban('run-script', ['node', 'scripts/s.mjs', cmd]), /bypass/, cmd);
	assert.equal(w.state().pending && Object.keys(w.state().pending).length, 0, 'nothing banned was written');
	// Command shapes that are not one plain script run are not actions at all.
	for (const [kind, args] of [['run-script', ['node', '-e', 'x']], ['run-script', ['node', '--require', 'x', 'a.mjs']], ['run-script', ['python', 'a.py']], ['run-script', ['node']], ['test-scope', ['node', 'a.mjs']], ['run-script', ['node', '/abs/a.mjs']], ['run-script', ['node', 'a.txt']]]) {
		assert.equal(T.actionOf(kind, args, w.dir), null, `${kind} ${args.join(' ')}`);
	}
	assert.equal(T.parseCommand('node a.mjs; rm x'), null);
	assert.equal(T.parseCommand('node a.mjs $(x)'), null);
	assert.equal(T.parseCommand('node a.mjs | cat'), null);
	assert.deepEqual(T.parseCommand('node "my dir/a.mjs" \'b c\' d'), ['node', 'my dir/a.mjs', 'b c', 'd']);
	assert.equal(T.parseCommand('node "unterminated'), null);
});

// why: guards rule:security-standards (lstatSync: a link in place of a guard file or folder is never read through)
test('a link in place of the state file, the key file or the guard folder fails closed', () => {
	const mk = () => { const w = world(); const r = w.ask(); approve(w, r); assert.equal(w.ap.isApproved(w.action()), true); return w; };
	const w = mk();
	const dir = path.join(w.home, 'kit-guard');
	// A folder link (a junction on Windows needs no privilege).
	const moved = path.join(w.home, 'kit-guard-real');
	fs.renameSync(dir, moved);
	fs.symlinkSync(moved, dir, 'junction');
	assert.equal(w.ap.isApproved(w.action()), false, 'guard folder is a link');
	assert.equal(w.ap.request(w.action()).ok, false);
	fs.rmSync(dir);
	fs.renameSync(moved, dir);
	assert.equal(w.ap.isApproved(w.action()), true, 'back in place');
	// A file link, where the platform lets the test make one.
	for (const name of ['kit-approve-state.json', 'kit-approve-pubkey.json']) {
		const w2 = mk();
		const f = path.join(w2.home, 'kit-guard', name);
		const real = `${f}.real`;
		fs.renameSync(f, real);
		try { fs.symlinkSync(real, f, 'file'); } catch { continue; }
		assert.equal(w2.ap.isApproved(w2.action()), false, `${name} is a link`);
	}
});

// why: guards rule:security-standards (fail-closed kit-approve-rollback.json: its presence in any form turns the tap off)
test('the rollback file in any form turns the tap off, and removing it turns it back on', () => {
	for (const make of [(f) => fs.writeFileSync(f, '{}'), (f) => fs.writeFileSync(f, ''), (f) => fs.mkdirSync(f)]) {
		const w = world();
		const r = w.ask();
		approve(w, r);
		assert.equal(w.ap.isApproved(w.action()), true);
		const f = path.join(w.home, 'kit-guard', 'kit-approve-rollback.json');
		make(f);
		assert.equal(w.ap.isApproved(w.action()), false, 'rolled back');
		assert.equal(w.ap.request(w.action()).ok, false);
		assert.equal(w.ap.status().rolledBack, true);
		fs.rmSync(f, { recursive: true });
		assert.equal(w.ap.isApproved(w.action()), true, 'rollback removed');
	}
});

// why: guards rule:security-standards (locked atomic post-verify writes: a fault before the write leaves no half yes)
test('a fault after the checks and before the write leaves the state and counter as they were, and a held lock refuses', () => {
	for (const stage of ['verified', 'before-write']) {
		const state = { fail: false };
		const w = world({ deps: { faultInjector: (s) => { if (state.fail && s === stage) throw new Error('boom'); } } });
		const r = w.ask();
		const before = fs.readFileSync(path.join(w.home, 'kit-guard', 'kit-approve-state.json'), 'utf8');
		state.fail = true;
		assert.throws(() => approve(w, r, { count: 0 }), /boom/);
		assert.equal(fs.readFileSync(path.join(w.home, 'kit-guard', 'kit-approve-state.json'), 'utf8'), before, stage);
		assert.equal(fs.existsSync(path.join(w.home, 'kit-guard', 'kit-approve.lock')), false, 'the lock is released after a fault');
		assert.equal(w.ap.isApproved(w.action()), false);
		state.fail = false;
		assert.equal(approve(w, r).ok, true, 'the same tap works once the fault is gone');
	}
	const w = world();
	const r = w.ask();
	fs.writeFileSync(path.join(w.home, 'kit-guard', 'kit-approve.lock'), '');
	assert.match(approve(w, r).why, /writing/);
	assert.equal(w.ap.isApproved(w.action()), false);
});

// why: guards rule:security-standards (R3: nothing a caller or the environment passes reaches a production call)
test('R3: the production hook call ignores a seam argument and the environment, and the source reads no KIT_ variable', () => {
	const w = world();
	const r = w.ask();
	approve(w, r);
	const input = { tool_name: 'Bash', tool_input: { command: 'node scripts/s.mjs a' }, cwd: w.dir };
	// This test's own Claude folder is the repo's user/ folder: no key is enrolled there, so the answer is no whatever is passed.
	const seam = { home: w.home, now: () => w.clock.t, gitResolver: () => ({}), expectedRpId: 'localhost', pubkeyPath: path.join(w.home, 'kit-guard', 'kit-approve-pubkey.json'), faultInjector: () => {} };
	assert.equal(A.ownerApproved(input, 'run-script', seam), false);
	assert.equal(A.ownerApproved.length <= 2, true);
	const src = fs.readFileSync(SRC, 'utf8');
	assert.equal(/process\.env\.KIT_|process\.env\[/.test(src), false, 'no environment variable is read');
	assert.equal(/tailscale['"]?,\s*\[?['"]funnel/i.test(src) || /spawnSync\(\s*['"]tailscale/.test(src), false, 'no tailscale is started');
	assert.equal(/[A-Za-z]:[\\/]Users|\/home\/[a-z]/i.test(src), false, 'no host path');
	assert.equal(/[^\x00-\x7e]/.test(src), false, 'pure ASCII');
	const out = [];
	for (const flag of ['--rp-id=x', '--pubkey', '--origin=http://x', '--now', '--home', '--funnel', '--resolver']) assert.equal(A.main(['status', flag], (s) => out.push(s)), 2, flag);
	assert.equal(A.main(['status', '--port', '80'], (s) => out.push(s)), 2);
});

// why: guards rule:security-standards (R3: an installed copy has no test seam, and its hook call reads its own Claude folder only)
test('R3: an installed copy exports no testing seam, and its hook call takes a real tap from its own folder whatever a caller passes', () => {
	// Two Claude folders on the real clock, each with an installed copy and a real enrolled key; only the first holds a tap.
	const mk = () => { const w = world({ deps: { now: undefined } }); fs.mkdirSync(path.join(w.home, 'kit-tools')); fs.copyFileSync(SRC, path.join(w.home, 'kit-tools', 'kit-approve.cjs')); if (fs.existsSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'))) fs.copyFileSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'), path.join(w.home, 'kit-tools', 'kit-tools-util-core.mjs')); return w; };
	const tapped = mk();
	assert.equal(approve(tapped, tapped.ask()).ok, true);
	const bare = mk();
	const input = { tool_name: 'Bash', tool_input: { command: 'node scripts/s.mjs a' }, cwd: tapped.dir };
	const child = (w, seam) => {
		const code = "const A = require(process.argv[1]); const input = JSON.parse(process.argv[2]); const seam = { home: process.argv[3], now: () => 0, gitResolver: () => ({}) };\nprocess.stdout.write(JSON.stringify({ testing: A.testing === undefined ? 'none' : typeof A.testing, yes: A.ownerApproved(input, 'run-script', seam), approval: A.ownerApproval(input, 'run-script', seam) }));";
		const r = spawnSync(process.execPath, ['-e', code, path.join(w.home, 'kit-tools', 'kit-approve.cjs'), JSON.stringify(input), seam], { encoding: 'utf8', timeout: 60000, env: { ...process.env, CLAUDE_CONFIG_DIR: seam, KIT_CLAUDE_HOME: seam } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const own = child(tapped, bare.home);
	assert.equal(own.testing, 'none', 'an installed copy hands out no seam');
	assert.equal(own.yes, true, 'the real tap in its own folder is a yes');
	assert.equal(typeof own.approval.challenge, 'string');
	const moved = child(bare, tapped.home);
	assert.deepEqual([moved.testing, moved.yes, moved.approval], ['none', false, null], 'a seam or environment naming the tapped folder moves nothing');
	assert.equal(typeof T, 'object', 'the source copy keeps the seam for these tests');
});

// why: guards rule:security-standards (R1-F2: a yes on disk counts only with the owner's signature over its challenge)
test('a forged approval in the state file, unsigned or carrying another challenge\'s signature, is no yes', () => {
	const w = world();
	const r = w.ask();
	assert.equal(approve(w, r).ok, true);
	const file = path.join(w.home, 'kit-guard', 'kit-approve-state.json');
	const s = w.state();
	assert.ok(s.approvals[r.challenge].assertion, 'the signed answer is kept');
	assert.deepEqual(Object.keys(s.approvals[r.challenge].assertion).sort(), ['authenticatorData', 'clientDataJSON', 'signature'], 'the signed answer is kept');
	const other = w.action('run-script', ['node', 'scripts/s.mjs', 'b']);
	const p = w.ap.request(other);
	const forged = w.state();
	const { payload } = forged.pending[p.challenge];
	forged.approvals[p.challenge] = { payload, approvedAt: w.clock.t, expiresAt: payload.expiresAt };
	fs.writeFileSync(file, JSON.stringify(forged));
	assert.equal(w.ap.approvalOf(other), null, 'no signature');
	forged.approvals[p.challenge].assertion = s.approvals[r.challenge].assertion;
	fs.writeFileSync(file, JSON.stringify(forged));
	assert.equal(w.ap.approvalOf(other), null, 'a signature over another challenge');
	forged.approvals[p.challenge].assertion = { ...w.me.sign({ challenge: p.challenge }).response };
	forged.approvals[p.challenge].assertion.signature = s.approvals[r.challenge].assertion.signature;
	fs.writeFileSync(file, JSON.stringify(forged));
	assert.equal(w.ap.approvalOf(other), null, 'a borrowed signature');
	assert.notEqual(w.ap.approvalOf(w.action()), null, 'the real tap still counts');
});

// why: guards rule:security-standards (R7-F1: the loop's own script is approvable through request, which hands absolute paths)
test('request approves node .claude/loop.mjs with its named helpers hashed, and a change to a helper ends the yes', () => {
	const w = world();
	fs.mkdirSync(path.join(w.dir, '.claude'));
	fs.writeFileSync(path.join(w.dir, '.claude', 'loop.mjs'), "import { createRequire } from 'node:module';\nconst y = createRequire(import.meta.url)('./owner-yes.cjs');\nconsole.log(y);\n");
	fs.writeFileSync(path.join(w.dir, '.claude', 'owner-yes.cjs'), 'module.exports = 1;\nif (require.main === module) console.log(1);\n');
	git(w.dir, 'add', '.');
	git(w.dir, 'commit', '-qm', 'loop');
	const act = w.action('run-script', ['node', '.claude/loop.mjs', 'visual-check', 'abcdef']);
	const r = w.ap.request(act);
	assert.equal(r.ok, true, r.why);
	assert.equal(approve(w, r).ok, true);
	assert.notEqual(w.ap.approvalOf(act), null);
	fs.appendFileSync(path.join(w.dir, '.claude', 'owner-yes.cjs'), '// changed\n');
	assert.equal(w.ap.approvalOf(act), null, 'owner-yes.cjs is in the hashed closure');
	assert.equal(w.ap.request(w.action('run-script', ['node', '.claude/owner-yes.cjs'])).ok, false, 'another .claude file is still refused');
});

// why: guards rule:security-standards (the hook's yes needs a plain script run in the asked repo, from a shell tool)
test('ownerApproved says no to a non-shell tool, a compound command and an unapproved script', () => {
	assert.equal(A.ownerApproved({ tool_name: 'Edit', tool_input: { command: 'node a.mjs' }, cwd: '.' }, 'run-script'), false);
	assert.equal(A.ownerApproved({ tool_name: 'Bash', tool_input: { command: 'node a.mjs; node b.mjs' }, cwd: '.' }, 'run-script'), false);
	assert.equal(A.ownerApproved({ tool_name: 'Bash', tool_input: { command: 'node a.mjs' }, cwd: '.' }, 'test-scope:x'), false);
	assert.equal(A.ownerApproved(null, 'run-script'), false);
	assert.equal(A.ownerApproved({ tool_name: 'Bash', tool_input: {}, cwd: '.' }, 'run-script'), false);
});

// A raw HTTP call to the ceremony server.
const call = (port, { method = 'GET', url = '/', host, headers = {}, body } = {}) => new Promise((resolve, reject) => {
	const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: host ?? `127.0.0.1:${port}`, ...headers } }, (res) => {
		let data = '';
		res.on('data', (c) => { data += c; });
		res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
	});
	req.on('error', reject);
	if (body) req.write(body);
	req.end();
});

// why: guards rule:security-standards (C1-C3: a real WebAuthn page, action text escaped, loopback only, never public)
test('the ceremony page runs real WebAuthn, escapes the action text, and the server answers loopback hosts only', async () => {
	const w = world();
	const evil = '<img src=x onerror=alert(1)>"&';
	const act = T.actionOf('run-script', ['node', 'scripts/s.mjs', evil.replace(/\s/g, '_')], w.dir);
	const r = w.ask(act);
	const html = T.pageHtml({ mode: 'approve', challenge: r.challenge, rpId: r.rpId, credentialId: r.credentialId, display: { kind: 'run-script', command: `node scripts/s.mjs ${evil}` }, payload: r.payload, nonce: 'N0NCE' });
	assert.match(html, /navigator\.credentials\.get/);
	assert.match(html, /userVerification: 'required'/);
	assert.match(html, /nonce="N0NCE"/);
	assert.equal(html.includes('<img src=x'), false, 'the action text is escaped');
	// pin: 3 frozen text (HTML-escaped action payload)
	assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;&quot;&amp;/);
	assert.equal(/\.local/.test(html), false);
	assert.equal(T.esc(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
	const port = 47981;
	const server = T.startServer(w.ap, { port, mode: 'approve' });
	await new Promise((res) => server.once('listening', res));
	try {
		assert.equal(server.address().address, '127.0.0.1', 'bound to loopback only');
		assert.equal(server.address().port, port);
		const page = await call(port, { url: `/?c=${r.challenge}` });
		assert.equal(page.status, 200);
		assert.match(page.headers['content-security-policy'], /default-src 'none'/);
		assert.match(page.body, /navigator\.credentials\.get/);
		assert.equal((await call(port, { host: 'evil.example' })).status, 421, 'a foreign Host header');
		assert.equal((await call(port, { host: 'box.local' })).status, 421, 'a .local name');
		assert.equal((await call(port, { host: 'box.tail1234.ts.net' })).status, 421, 'a tailnet name nobody configured');
		assert.equal((await call(port, { url: '/nope' })).status, 404);
		const good = JSON.stringify(w.me.sign({ challenge: r.challenge, origin: ORIGIN }));
		const post = (o) => call(port, { method: 'POST', url: '/assert', host: `localhost:${port}`, body: good, headers: { 'content-type': 'application/json', ...o } });
		assert.equal((await post({ origin: 'http://evil.example' })).status, 403, 'a foreign Origin');
		assert.equal((await post({ origin: ORIGIN, 'content-type': 'text/plain' })).status, 403, 'not JSON');
		const wrongPort = await post({ origin: `http://localhost:${port}` });
		assert.equal(wrongPort.status, 400, 'the enrolled page is not served on this port');
		assert.equal(w.ap.isApproved(w.action()), false);
	} finally { server.close(); }
});

// why: guards rule:security-standards (the phone page is gated on a tailnet name, never a .local name or funnel)
test('a tailnet name is served only when the owner configured one ending .ts.net; funnel and .local refuse', async () => {
	const w = world();
	const cfg = path.join(w.home, 'kit-guard', 'kit-approve-config.json');
	assert.deepEqual(w.ap.originsFor(PORT), [ORIGIN]);
	for (const bad of [{ tailscaleHost: 'box.local' }, { tailscaleHost: 'example.com' }, { tailscaleHost: 'x.ts.net.evil.com' }, { tailscaleHost: 'a.ts.net', funnel: true }, { tailscaleHostFunnel: 1 }, []]) {
		fs.writeFileSync(cfg, JSON.stringify(bad));
		assert.throws(() => w.ap.config(), /ts\.net|funnel|object/i, JSON.stringify(bad));
	}
	fs.writeFileSync(cfg, JSON.stringify({ tailscaleHost: 'box.tail1234.ts.net' }));
	assert.deepEqual(w.ap.originsFor(PORT), [ORIGIN, 'https://box.tail1234.ts.net']);
	const port = 47982;
	const r = w.ask();
	const server = T.startServer(w.ap, { port, mode: 'approve' });
	await new Promise((res) => server.once('listening', res));
	try {
		const page = await call(port, { host: 'box.tail1234.ts.net', url: `/?c=${r.challenge}` });
		assert.equal(page.status, 200, 'the configured tailnet name reaches the page');
		assert.equal((await call(port, { host: 'other.tail1234.ts.net' })).status, 421);
	} finally { server.close(); }
	// An approval over the tailnet origin: a key enrolled at the https page signs for that origin only.
	const phone = world({ enroll: false });
	fs.mkdirSync(path.join(phone.home, 'kit-guard'), { recursive: true });
	fs.writeFileSync(path.join(phone.home, 'kit-guard', 'kit-approve-config.json'), JSON.stringify({ tailscaleHost: 'box.tail1234.ts.net' }));
	const b = phone.ap.beginEnroll();
	assert.equal(phone.ap.finishEnroll(phone.me.register({ challenge: b.challenge, origin: 'https://box.tail1234.ts.net' }), PORT).ok, true);
	const rp = phone.ask();
	assert.equal(approve(phone, rp, { origin: ORIGIN }).ok, false, 'the localhost origin is not the enrolled one');
	assert.equal(approve(phone, rp, { origin: 'https://box.tail1234.ts.net' }).ok, true);
	assert.equal(phone.ap.isApproved(phone.action()), true);
});

// why: guards rule:security-standards (the enrollment page and its POST are served, then the key is kept)
test('the enrollment server serves its page once and stores the key a registration posts', async () => {
	const w = world({ enroll: false });
	const port = 47983;
	let done = null;
	const enrollCode = 'CAFEBABE';
	const server = T.startServer(w.ap, { port, mode: 'enroll', enrollCode, onDone: (r) => { done = r; } });
	await new Promise((res) => server.once('listening', res));
	try {
		const page = await call(port, { host: `localhost:${port}` });
		assert.equal(page.status, 200);
		assert.match(page.body, /navigator\.credentials\.create/);
		assert.match(page.body, /alg: -7/);
		assert.equal(/alg: -8|EdDSA/.test(page.body), false);
		const challenge = w.state().enroll.challenge;
		const body = JSON.stringify({ ...w.me.register({ challenge, origin: `http://localhost:${port}` }), enrollCode });
		const r = await call(port, { method: 'POST', url: '/enroll', host: `localhost:${port}`, body, headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` } });
		assert.equal(r.status, 200, r.body);
		assert.equal(done && done.ok, true);
		assert.equal(w.ap.status().enrolled, true);
		assert.equal((await call(port, { host: `localhost:${port}` })).status, 409, 'no second enrollment page');
	} finally { server.close(); }
});

// why: guards rule:security-standards (the command line, run as the launcher's copy sits in a Claude folder)
test('the installed copy reports its status, refuses a seam flag and keeps its files beside itself', () => {
	const home = kitTemp.makeTemp('ka-cli-');
	fs.mkdirSync(path.join(home, 'kit-tools'));
	const file = path.join(home, 'kit-tools', 'kit-approve.cjs');
	fs.copyFileSync(SRC, file);
	if (fs.existsSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'))) fs.copyFileSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'), path.join(home, 'kit-tools', 'kit-tools-util-core.mjs'));
	const run = (...a) => spawnSync(process.execPath, [file, ...a], { encoding: 'utf8', env: { ...process.env, KIT_APPROVE_HOME: path.join(home, 'elsewhere'), KIT_CLAUDE_HOME: path.join(home, 'elsewhere') } });
	const s = run('status');
	assert.equal(s.status, 0, s.stderr);
	assert.equal(JSON.parse(s.stdout).enrolled, false);
	assert.equal(run('status', '--funnel').status, 2);
	assert.equal(run('approve', '--kind', 'run-script', '--', 'node', 'a.mjs').status, 1, 'no key enrolled, so no request');
	assert.equal(fs.existsSync(path.join(home, 'elsewhere')), false, 'the environment moved nothing');
	assert.match(run('help').stdout, /kit-approve/);
});

// why: guards rule:security-standards (enrollment requires a TTY and a one-time terminal code on POST /enroll)
test('enrollment requires a TTY on CLI and a one-time terminal code on POST /enroll', async () => {
	const home = kitTemp.makeTemp('ka-tty-');
	fs.mkdirSync(path.join(home, 'kit-tools'));
	const file = path.join(home, 'kit-tools', 'kit-approve.cjs');
	fs.copyFileSync(SRC, file);
	if (fs.existsSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'))) fs.copyFileSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'), path.join(home, 'kit-tools', 'kit-tools-util-core.mjs'));
	const nonTty = spawnSync(process.execPath, [file, 'enroll'], { encoding: 'utf8', timeout: 5000 });
	assert.equal(nonTty.status, 1, 'enroll refuses a non-TTY subprocess');
	assert.match(nonTty.stdout, /TTY/i);
	const w = world({ enroll: false });
	const port = 47985;
	const enrollCode = 'A1B2C3D4';
	let done = null;
	const server = T.startServer(w.ap, { port, mode: 'enroll', enrollCode, onDone: (r) => { done = r; } });
	await new Promise((res) => server.once('listening', res));
	try {
		const page = await call(port, { host: `localhost:${port}` });
		assert.match(page.body, /id="code"/, 'enrollment page asks for the terminal code');
		const challenge = w.state().enroll.challenge;
		const reg = w.me.register({ challenge, origin: `http://localhost:${port}` });
		const noCode = await call(port, { method: 'POST', url: '/enroll', host: `localhost:${port}`, body: JSON.stringify(reg), headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` } });
		assert.equal(noCode.status, 403, 'missing terminal code is refused');
		const badCode = await call(port, { method: 'POST', url: '/enroll', host: `localhost:${port}`, body: JSON.stringify({ ...reg, enrollCode: '00000000' }), headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` } });
		assert.equal(badCode.status, 403, 'wrong terminal code is refused');
		const ok = await call(port, { method: 'POST', url: '/enroll', host: `localhost:${port}`, body: JSON.stringify({ ...reg, enrollCode }), headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` } });
		assert.equal(ok.status, 200, ok.body);
		assert.equal(done && done.ok, true);
	} finally { server.close(); }
});

// why: guards rule:security-standards (node flags that take a value or =form cannot shift closureSha256 away from the executed file)
test('actionOf refuses valued, =form, and unknown node flags in run-script and test-scope', () => {
	const cwd = process.cwd();
	assert.equal(T.actionOf('run-script', ['node', '--title', 'scripts/ok.mjs', '../evil.mjs'], cwd), null);
	assert.equal(T.actionOf('run-script', ['node', '--env-file=../e.js', 'scripts/ok.mjs'], cwd), null);
	assert.equal(T.actionOf('run-script', ['node', '--bogus', 'scripts/ok.mjs'], cwd), null);
	assert.equal(T.actionOf('test-scope', ['node', '--test', '--test-reporter=../evil.mjs', 'tests/a.test.mjs'], cwd), null);
	assert.equal(T.actionOf('test-scope', ['node', '--test', '--env-file=../e.js', 'tests/a.test.mjs'], cwd), null);
	assert.equal(T.actionOf('test-scope', ['node', '--test', '--title', 'tests/a.test.mjs', '../evil.mjs'], cwd), null);
	assert.notEqual(T.actionOf('run-script', ['node', '--no-warnings', 'scripts/ok.mjs'], cwd), null);
	assert.notEqual(T.actionOf('test-scope', ['node', '--test', 'tests/a.test.mjs'], cwd), null);
});

// why: guards rule:security-standards (M7 passkey single-use tap id and since-bound approvedAt for approve.mjs)
test('approvalOf returns newest challenge and approvedAt for a live approval, and null when unapproved or rolled back', () => {
	const w = world();
	assert.equal(w.ap.approvalOf(w.action()), null, 'unapproved returns null');
	const r1 = w.ask();
	w.clock.t += 1000;
	const t1 = w.clock.t;
	assert.equal(approve(w, r1).ok, true);
	assert.deepEqual(w.ap.approvalOf(w.action()), { challenge: r1.challenge, approvedAt: t1 });
	w.clock.t += 5000;
	const r2 = w.ask();
	w.clock.t += 2000;
	const t2 = w.clock.t;
	assert.equal(approve(w, r2).ok, true);
	assert.deepEqual(w.ap.approvalOf(w.action()), { challenge: r2.challenge, approvedAt: t2 }, 'newest live approval wins');
	const rb = path.join(w.home, 'kit-guard', 'kit-approve-rollback.json');
	fs.writeFileSync(rb, '{}');
	assert.equal(w.ap.approvalOf(w.action()), null, 'rollback returns null');
	fs.rmSync(rb);
	w.clock.t += 31 * 60 * 1000;
	assert.equal(w.ap.approvalOf(w.action()), null, 'past its 30 minutes returns null');
	assert.equal(typeof A.ownerApproval, 'function');
	assert.equal(A.ownerApproval.length <= 2, true);
	assert.equal(A.ownerApproval({ tool_name: 'Bash', tool_input: { command: 'node scripts/s.mjs a' }, cwd: w.dir }, 'run-script'), null);
});

// why: guards rule:security-standards (M7 test-scope lift never wipes merged denies or lifts for subagents)
test('plugin-launch liftOwnerHold lifts only a lone main-session test-scope hold, never merged denies or subagents', () => {
	const PL = require(path.join(path.dirname(SRC), 'plugin-launch.cjs'));
	const w = world({ deps: { now: undefined } });
	fs.mkdirSync(path.join(w.home, 'kit-tools'), { recursive: true });
	const installed = path.join(w.home, 'kit-tools', 'kit-approve.cjs');
	fs.copyFileSync(SRC, installed);
	if (fs.existsSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'))) fs.copyFileSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'), path.join(w.home, 'kit-tools', 'kit-tools-util-core.mjs'));
	const hash = crypto.createHash('sha256').update(fs.readFileSync(installed)).digest('hex');
	fs.writeFileSync(path.join(w.home, 'kit-install.json'), JSON.stringify({ files: { 'kit-tools/kit-approve.cjs': hash } }));
	fs.mkdirSync(path.join(w.dir, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(w.dir, 'tests', 'a.test.mjs'), 'export {};\n');
	git(w.dir, 'add', '.');
	git(w.dir, 'commit', '-qm', 'add test');
	const act = w.action('test-scope', ['node', '--test', 'tests/a.test.mjs']);
	assert.equal(approve(w, w.ask(act)).ok, true);
	const mkDeny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
	const baseInput = { tool_name: 'Bash', tool_input: { command: 'node --test tests/a.test.mjs' }, cwd: w.dir };
	const lone = mkDeny("Owner's yes needed: a local test run past the changed tests (tests/a.test.mjs).");
	assert.equal(PL.liftOwnerHold(lone, baseInput, w.home, w.home), null, 'lone main-session test-scope hold is lifted');
	const mergedRight = mkDeny("Owner's yes needed: a local test run past the changed tests (tests/a.test.mjs). | Held: secret");
	assert.equal(PL.liftOwnerHold(mergedRight, baseInput, w.home, w.home), mergedRight, 'merged Held: deny is never wiped');
	const mergedLeft = mkDeny("Never by a tool: edit | Owner's yes needed: a local test run past the changed tests (tests/a.test.mjs).");
	assert.equal(PL.liftOwnerHold(mergedLeft, baseInput, w.home, w.home), mergedLeft, 'co-occurring Never by a tool: deny is never wiped');
	for (const sub of [{ ...baseInput, agent_id: 'a1' }, { ...baseInput, agentId: 'a2' }, { ...baseInput, agent_type: 'checker' }]) {
		assert.equal(PL.liftOwnerHold(lone, sub, w.home, w.home), lone, `subagent ${JSON.stringify(sub)} is never lifted`);
	}
});

// why: catches kit-approve shadow-101 and evt-0485 telemetry emitters breaking fail-open, following symlinks or hardlinks, leaking secrets, or violating R3
test('EVT-0485 C3 kit-approve.cjs emits fail-open kit-approve-shadow.jsonl and shadow-evt-0485-shadow-telemetry.jsonl honoring R3 and Tier-0 invariants', () => {
	const canon = (v) => {
		if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
		if (typeof v === 'number') {
			if (!Number.isFinite(v)) throw new Error('canon: not a finite number');
			return JSON.stringify(v);
		}
		if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
		if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
		throw new Error('canon: not plain data');
	};
	const sha = (obj) => {
		const copy = { ...obj };
		delete copy.rowSha256;
		return crypto.createHash('sha256').update(canon(copy)).digest('hex');
	};
	const src = fs.readFileSync(SRC, 'utf8');
	assert.equal(src.includes('kit-approve-shadow.jsonl'), true, 'kit-approve.cjs must reference kit-approve-shadow.jsonl');
	assert.equal(src.includes('shadow-evt-0485-shadow-telemetry.jsonl'), true, 'kit-approve.cjs must reference shadow-evt-0485-shadow-telemetry.jsonl');
	assert.equal(/process\.env\.KIT_|process\.env\[/.test(src), false, 'R3: still reads no KIT_ or bracketed env var');
	assert.equal(typeof T.emitApproveShadow, 'function', 'testing exports emitApproveShadow');
	assert.equal(typeof T.emitShadowTelemetry, 'function', 'testing exports emitShadowTelemetry');
	assert.equal(T.SHADOW_CONFIG && T.SHADOW_CONFIG.rollbackLatchPath, null, 'rollbackLatchPath must be null');

	const outDir = kitTemp.makeTemp('ka-shadow-');
	const shadowFile = path.join(outDir, 'kit-approve-shadow.jsonl');
	const telemetryFile = path.join(outDir, 'shadow-evt-0485-shadow-telemetry.jsonl');

	// Production approver emits fail-open rows on submit() and approvalOf() when shadow paths are configured.
	const w = world({ deps: { shadowLogPath: shadowFile, telemetryLogPath: telemetryFile } });
	const r = w.ask();
	assert.equal(approve(w, r).ok, true);
	assert.equal(w.ap.isApproved(w.action()), true);

	const sLines = fs.readFileSync(shadowFile, 'latin1').split('\n').filter(Boolean);
	assert.ok(sLines.length >= 2, `expected >=2 kit-approve-shadow rows, got ${sLines.length}`);
	for (const line of sLines) {
		assert.ok(line.length <= 400, 'shadow row <= 400 bytes');
		assert.match(line, /^[\x20-\x7e]+$/, 'shadow row pure ASCII');
		const row = JSON.parse(line);
		assert.equal(row.canary, false);
		assert.equal(row.mode, 'live-build-soak');
		assert.equal(row.hookFault, false);
		assert.equal(row.rowSha256, sha(row), 'shadow rowSha256 matches canonical payload');
		assert.equal(Object.hasOwn(row, 'evRef'), false);
	}
	assert.equal(JSON.parse(sLines[0]).decision, 'allow');
	assert.equal(JSON.parse(sLines[0]).verified, true);
	if (process.platform !== 'win32') assert.equal(fs.statSync(shadowFile).mode & 0o777, 0o600);

	const tLines = fs.readFileSync(telemetryFile, 'latin1').split('\n').filter(Boolean);
	assert.ok(tLines.length >= 1, 'expected >=1 shadow-evt-0485-shadow-telemetry row');
	const tRow = JSON.parse(tLines[0]);
	assert.ok(tLines[0].length <= 400 && /^[\x20-\x7e]+$/.test(tLines[0]));
	assert.equal(tRow.canary, false);
	assert.equal(tRow.shadowId, 'shadow-101-m7-approve');
	assert.equal(tRow.mode, 'live-build-soak');
	assert.equal(tRow.hookFault, false);
	assert.equal(tRow.rowSha256, sha(tRow), 'telemetry rowSha256 matches canonical payload');

	// Distinct batch-soak mode never rewritten as live-build-soak.
	const batchRes = T.emitShadowTelemetry({ shadowId: 'shadow-101-m7-approve', mode: 'batch-soak', canary: false, ok: true, fp: 0 }, { filePath: telemetryFile });
	assert.equal(batchRes.ok, true);
	const tSecond = JSON.parse(fs.readFileSync(telemetryFile, 'latin1').trim().split('\n').pop());
	assert.equal(tSecond.mode, 'batch-soak', 'batch-soak mode preserved distinctly');
	assert.equal(tSecond.rowSha256, sha(tSecond));

	// Default no-op under NODE_TEST_CONTEXT without explicit filePath.
	assert.equal(T.emitApproveShadow({ decision: 'allow', verified: true }).skipped, true, 'default no-op in NODE_TEST_CONTEXT');
	assert.equal(T.emitShadowTelemetry({ shadowId: 'shadow-101-m7-approve' }).skipped, true, 'default telemetry no-op in NODE_TEST_CONTEXT');

	// Junction and hardlink (nlink !== 1) refusal + fail-open submit()/approvalOf().
	const outside = kitTemp.makeTemp('ka-shadow-out-');
	const jFile = path.join(outDir, 'junction.jsonl');
	fs.symlinkSync(outside, jFile, 'junction');
	assert.equal(T.emitApproveShadow({ decision: 'allow', verified: true }, { filePath: jFile }).hookFault, true, 'junction refused');
	assert.equal(T.emitShadowTelemetry({ shadowId: 'shadow-101-m7-approve' }, { filePath: jFile }).hookFault, true, 'telemetry junction refused');
	assert.deepEqual(fs.readdirSync(outside), [], 'junction target untouched');

	const ancReal = kitTemp.makeTemp('ka-anc-real-');
	fs.mkdirSync(path.join(ancReal, 'scratch'));
	const ancLink = path.join(outDir, 'anc-link');
	fs.symlinkSync(ancReal, ancLink, 'junction');
	assert.equal(T.emitApproveShadow({ decision: 'allow', verified: true }, { filePath: path.join(ancLink, 'scratch', 'ka.jsonl') }).hookFault, true, 'ancestor junction refused');
	assert.equal(T.emitShadowTelemetry({ shadowId: 'shadow-101-m7-approve' }, { filePath: path.join(ancLink, 'brand-new', 'tel.jsonl') }).hookFault, true, 'missing subdir under ancestor junction refused');
	assert.deepEqual(fs.readdirSync(path.join(ancReal, 'scratch')), [], 'ancestor junction existing subdir untouched');
	assert.equal(fs.existsSync(path.join(ancReal, 'brand-new')), false, 'ancestor junction missing subdir not created');

	const wFailOpen = world({ deps: { shadowLogPath: jFile, telemetryLogPath: jFile } });
	const rFo = wFailOpen.ask();
	assert.equal(approve(wFailOpen, rFo).ok, true, 'submit() succeeds fail-open when shadow path is a junction');
	assert.equal(wFailOpen.ap.isApproved(wFailOpen.action()), true, 'isApproved() succeeds fail-open when shadow path is a junction');

	const hlBase = path.join(outDir, 'hl-base.jsonl');
	const hlAlias = path.join(outDir, 'hl-alias.jsonl');
	fs.writeFileSync(hlBase, '');
	fs.linkSync(hlBase, hlAlias);
	const hlRes = T.emitApproveShadow({ decision: 'allow', verified: true }, { filePath: hlBase });
	assert.equal(hlRes.ok, false);
	assert.equal(hlRes.hookFault, true, 'hardlink nlink!==1 refused with hookFault');
	assert.equal(fs.readFileSync(hlBase, 'utf8'), '', 'hardlink untouched');

	// Secret redaction + non-ASCII + >400B cap.
	const redFile = path.join(outDir, 'redacted.jsonl');
	const bearer = ['Authorization: Bearer ', 'Z'.repeat(24)].join('');
	const oa = ['sk', 'proj', 'Y'.repeat(36)].join('-');
	const redRes = T.emitApproveShadow({ action: `${bearer}-${String.fromCharCode(0xe9)}-${'a'.repeat(300)}`, kind: `${oa}-${'b'.repeat(200)}`, decision: 'allow', verified: true }, { filePath: redFile });
	assert.equal(redRes.ok, true);
	const redLine = fs.readFileSync(redFile, 'latin1').trim();
	assert.ok(redLine.length <= 400);
	assert.match(redLine, /^[\x20-\x7e]+$/);
	assert.equal(redLine.includes(bearer), false, 'Bearer header redacted');
	assert.equal(redLine.includes(oa), false, 'OpenAI key redacted');
	assert.equal(JSON.parse(redLine).rowSha256, sha(JSON.parse(redLine)), 'rowSha256 valid after redaction');
});
