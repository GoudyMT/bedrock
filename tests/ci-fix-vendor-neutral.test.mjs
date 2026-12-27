// Intake #223-C1: Vendor-neutral & phone-friendly WebAuthn ES256 passkey owner-act for ci-fix.mjs and closeout.mjs.
// Uses a real Node P-256 software WebAuthn authenticator against the real ES256 verifier and real ci-fix.mjs / closeout.mjs
// entrypoints in isolated temporary git repositories (zero mocks).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const REPO_ROOT = process.cwd();
const KIT_APPROVE_PATH = path.resolve(REPO_ROOT, 'user/kit-tools/kit-approve.cjs');
const CI_FIX_PATH = path.resolve(REPO_ROOT, 'user/kit-tools/ci-fix.mjs');
const CLOSEOUT_PATH = path.resolve(REPO_ROOT, 'user/kit-tools/closeout.mjs');
const A = require(KIT_APPROVE_PATH);
const T = A.testing;

const PORT = 47991;
const ORIGIN = `http://localhost:${PORT}`;
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false'];

function git(cwd, ...args) {
	const r = spawnSync('git', [...ID, ...args], { cwd, encoding: 'utf8', windowsHide: true });
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout.trim();
}

const bytesHead = (n) => (n < 24 ? Buffer.from([0x40 + n]) : n < 256 ? Buffer.from([0x58, n]) : Buffer.from([0x59, n >> 8, n & 255]));
const textCbor = (s) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);
const cose = (x, y, alg = -7, kty = 2, crv = 1) => Buffer.concat([Buffer.from([0xa5, 0x01, kty, 0x03, alg < 0 ? 0x20 - 1 - alg : alg, 0x20, crv, 0x21, 0x58, 32]), x, Buffer.from([0x22, 0x58, 32]), y]);

function makeAuthenticator(opts = {}) {
	const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
	const jwk = publicKey.export({ format: 'jwk' });
	const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
	const spkiB64u = b64u(spkiDer);
	const spkiHash = crypto.createHash('sha256').update(spkiDer).digest('hex');
	const credId = crypto.randomBytes(16);
	const me = { privateKey, publicKey, spkiB64u, spkiHash, credId, id: b64u(credId), be: 1, bs: 1, count: 0, ...opts };
	const flagsOf = (extra = 0x05) => extra | (me.be ? 0x08 : 0) | (me.bs ? 0x10 : 0);
	me.register = ({ challenge, origin = ORIGIN } = {}) => {
		const rpId = new URL(origin).hostname;
		const x = Buffer.from(jwk.x, 'base64url');
		const y = Buffer.from(jwk.y, 'base64url');
		const key = cose(x, y, -7, 2, 1);
		const authData = Buffer.concat([sha(rpId), Buffer.from([flagsOf(0x45)]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, credId.length]), credId, key]);
		const obj = Buffer.concat([Buffer.from([0xa3]), textCbor('fmt'), textCbor('none'), textCbor('attStmt'), Buffer.from([0xa0]), textCbor('authData'), bytesHead(authData.length), authData]);
		const client = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin }));
		return { id: me.id, rawId: me.id, response: { attestationObject: b64u(obj), clientDataJSON: b64u(client) } };
	};
	me.sign = ({ challenge, origin = ORIGIN, rpId = new URL(origin).hostname, flags, count = me.count, p1363 = false, tamper = false } = {}) => {
		const authData = Buffer.concat([sha(rpId), Buffer.from([flags ?? flagsOf()]), Buffer.from([count >>> 24, count >>> 16, count >>> 8, count].map((n) => n & 255))]);
		const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
		const sig = crypto.sign('sha256', Buffer.concat([authData, sha(client)]), { key: privateKey, dsaEncoding: p1363 ? 'ieee-p1363' : 'der' });
		if (tamper) authData[36] ^= 1;
		return { id: me.id, rawId: me.id, response: { authenticatorData: b64u(authData), clientDataJSON: b64u(client), signature: b64u(sig) } };
	};
	return me;
}

function enrollHome(auth, { origin = ORIGIN, tailscaleHost = null } = {}) {
	const home = kitTemp.makeTemp('vn-claude-');
	if (tailscaleHost) {
		fs.mkdirSync(path.join(home, 'kit-guard'), { recursive: true });
		fs.writeFileSync(path.join(home, 'kit-guard', 'kit-approve-config.json'), JSON.stringify({ tailscaleHost }));
	}
	const ap = T.makeApprover({ home });
	const b = ap.beginEnroll();
	assert.equal(b.ok, true, b.why);
	const f = ap.finishEnroll(auth.register({ challenge: b.challenge, origin }), PORT);
	assert.equal(f.ok, true, f.why);
	return { home, ap };
}

function tapOwnerAct(ap, auth, cwd, act, { origin = ORIGIN, p1363 = false } = {}) {
	const action = T.actionOf('owner-act', [act], cwd);
	assert.ok(action, `actionOf refused ${act}`);
	const req = ap.request(action);
	assert.equal(req.ok, true, req.why);
	const sub = ap.submit(auth.sign({ challenge: req.challenge, origin, p1363 }), PORT);
	assert.equal(sub.ok, true, sub.why);
	return req.challenge;
}

function makeBuildRepo({ version = '2.6.1', pin = undefined, withOrigin = true } = {}) {
	const root = kitTemp.makeTemp('vn-repo-');
	git(root, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(root, 'VERSION'), `${version}\n`);
	fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(root, 'tests', 'sample.test.mjs'), "test('s', { timeout: 30000 }, () => {});\n");
	fs.mkdirSync(path.join(root, 'docs', 'builds'), { recursive: true });
	const cfg = pin === undefined ? { version } : { version, approvePubkeySha256: pin };
	fs.writeFileSync(path.join(root, 'kit.config.json'), `${JSON.stringify(cfg, null, 2)}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'init main');
	const mainSha = git(root, 'rev-parse', 'HEAD');
	if (withOrigin) {
		git(root, 'update-ref', 'refs/remotes/origin/main', mainSha);
	}
	git(root, 'checkout', '-qb', 'feat/test-branch');
	// Write a sweep build record + closeout file at base so closeout checks gate changes from base..HEAD
	const buildRec = {
		version,
		status: 'open',
		sweep: { commit: mainSha, tier: 'Feature', findings: { critical: 0, high: 0, medium: 0, low: 0 }, fixes: [] },
	};
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.json`), `${JSON.stringify(buildRec, null, 2)}\n`);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.closeout.json`), `${JSON.stringify({ version, head: mainSha, findings: [], tickets: [] }, null, 2)}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'chore: open build record');
	const branchHead = git(root, 'rev-parse', 'HEAD');
	return { root, version, mainSha, branchHead };
}

function cleanEnv(extra = {}) {
	const env = { ...process.env };
	delete env.CLAUDE_CODE_SESSION_ID;
	delete env.CLAUDE_CONFIG_DIR;
	delete env.ANTIGRAVITY_CONVERSATION_ID;
	delete env.ANTIGRAVITY_APP_DATA;
	delete env.GITHUB_ACTIONS;
	delete env.GITHUB_BASE_REF;
	delete env.PR_BASE;
	return { ...env, ...extra };
}

function runCiFix(root, args, envExtra = {}) {
	return spawnSync(process.execPath, [CI_FIX_PATH, ...args], {
		cwd: root,
		encoding: 'utf8',
		windowsHide: true,
		env: cleanEnv(envExtra),
	});
}

function runCloseout(root, envExtra = {}) {
	return spawnSync(process.execPath, [CLOSEOUT_PATH, 'check', '--root', root], {
		cwd: root,
		encoding: 'utf8',
		windowsHide: true,
		env: cleanEnv(envExtra),
	});
}

function writeRedState(root, { run = 101, key = 'test:sample', name = 'sample', file = 'tests/sample.test.mjs' } = {}) {
	const common = path.resolve(root, git(root, 'rev-parse', '--git-common-dir'));
	const shaHead = git(root, 'rev-parse', 'HEAD');
	const state = {
		sha: shaHead,
		run,
		verdict: 'red',
		settled: true,
		failed: [{ n: 1, key, name, kind: 'other', file }],
	};
	fs.writeFileSync(path.join(common, 'kit-ci-state.json'), JSON.stringify(state));
}

function raiseSampleTimeout(root, newMs = 60000) {
	const line = `test('s', { timeout: ${newMs} }, () => {});`;
	fs.writeFileSync(path.join(root, 'tests', 'sample.test.mjs'), `${line}\n`);
	return line;
}

// ---- 1..13: Functional, parity, rotation & edge tests -----------------------------------------------------------

// why: guards rule:security-standards (owner-act allowlist restricts passkey acts to ci-fix gate-yes and attempt-2 only)
test('1. owner-act allowlist accepts ci-fix gate-yes/attempt-2 and refuses control chars, backticks and other acts', () => {
	assert.ok(A.KINDS.has('owner-act'), 'owner-act is in KINDS');
	assert.ok(T.actionOf('owner-act', ['ci-fix gate-yes tests/sample.test.mjs:timeout: 60000'], REPO_ROOT));
	assert.ok(T.actionOf('owner-act', ['ci-fix attempt-2 test:sample'], REPO_ROOT));
	assert.equal(T.actionOf('owner-act', ['ci-fix gate-yes tests/a.mjs:`rm -rf`'], REPO_ROOT), null);
	assert.equal(T.actionOf('owner-act', ['ci-fix gate-yes tests/a.mjs\nline2'], REPO_ROOT), null);
	assert.equal(T.actionOf('owner-act', ['git push --force origin main'], REPO_ROOT), null);
	assert.notEqual(T.banReason('test-scope:x', ['node', '--test', 'a.mjs']), '');
});

// why: guards rule:security-standards (owner-act submit archives ES256-signed receipt in DER and P1363 formats)
test('2. kit-approve owner-act archives signed receipts in kit-approve-receipts for DER and P1363 signatures', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	for (const p1363 of [false, true]) {
		const act = `ci-fix gate-yes tests/sample.test.mjs:timeout: ${p1363 ? 61000 : 60000}`;
		const ch = tapOwnerAct(ap, auth, root, act, { p1363 });
		const recFile = path.join(home, 'kit-guard', 'kit-approve-receipts', `${ch}.json`);
		assert.equal(fs.existsSync(recFile), true, 'receipt archived');
		const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
		assert.equal(rec.kind, 'owner-act');
		assert.equal(rec.challenge, ch);
		assert.equal(rec.spki, auth.spkiB64u);
		const v = A.verifyOwnerActReceipt({ receipt: rec, acts: [act], pins: [auth.spkiHash] });
		assert.equal(v.ok, true, v.reason);
	}
});

// why: guards rule:security-standards (ci-fix gate-yes works vendor-neutrally with passkey m7 grant and no CLAUDE_CODE_SESSION_ID)
test('3. ci-fix gate-yes succeeds with passkey m7 grant without CLAUDE_CODE_SESSION_ID and embeds receipt', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 60000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	const ch = tapOwnerAct(ap, auth, root, act);
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home });
	assert.equal(r.status, 0, r.stderr);
	const cfLines = fs.readFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(cfLines.length, 1);
	assert.equal(cfLines[0].grant, `m7:${ch}`);
	assert.equal(cfLines[0].proof.kind, 'm7');
	assert.equal(cfLines[0].proof.receipt.challenge, ch);
});

// why: guards rule:security-standards (ci-fix diagnose attempt 2 works vendor-neutrally with passkey m7 grant)
test('4. ci-fix diagnose attempt 2 succeeds with passkey --grant m7:<challenge> without CLAUDE_CODE_SESSION_ID', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({ run: 100, key: 'test:sample', cause: 'code', fix: 'first attempt fix with six words here', files: ['src/a.mjs'], attempt: 1 })}\n`);
	writeRedState(root, { run: 101, key: 'test:sample' });
	const act = 'ci-fix attempt-2 test:sample';
	const ch = tapOwnerAct(ap, auth, root, act);
	const r = runCiFix(root, ['diagnose', '1', '--cause', 'code', '--fix', 'second attempt fix with six clear words', '--files', 'src/a.mjs', '--grant', `m7:${ch}`], { CLAUDE_CONFIG_DIR: home });
	assert.equal(r.status, 0, r.stderr);
	const cfLines = fs.readFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(cfLines[1].grant, `m7:${ch}`);
	assert.equal(cfLines[1].proof.kind, 'm7');
});

// why: guards rule:security-standards (phone .ts.net tailnet origin passkey tap passes ci-fix and closeout)
test('5. phone .ts.net tailnet passkey enrollment and owner-act tap passes ci-fix and closeout', () => {
	const auth = makeAuthenticator();
	const tsOrigin = 'https://phone-box.tail9999.ts.net';
	const { home, ap } = enrollHome(auth, { origin: tsOrigin, tailscaleHost: 'phone-box.tail9999.ts.net' });
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 60000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	tapOwnerAct(ap, auth, root, act, { origin: tsOrigin });
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home });
	assert.equal(r.status, 0, r.stderr);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): update timeout with phone passkey');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(co.status, 0, co.stderr);
});

// why: guards rule:security-standards (closeout verifies m7 gate-yes receipt locally and in GITHUB_ACTIONS=true)
test('6. closeout accepts valid passkey m7 gate-yes locally and under GITHUB_ACTIONS=true when pinned', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 65000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	tapOwnerAct(ap, auth, root, act);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): raise timeout with passkey');
	const localCo = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(localCo.status, 0, localCo.stderr);
	const ciCo = runCloseout(root, { GITHUB_ACTIONS: 'true' });
	assert.equal(ciCo.status, 0, ciCo.stderr);
});

// why: guards rule:security-standards (closeout verifies m7 attempt-2 receipt locally and in GITHUB_ACTIONS=true)
test('7. closeout accepts valid passkey m7 attempt-2 locally and under GITHUB_ACTIONS=true when pinned', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({ run: 100, key: 'test:sample', cause: 'code', fix: 'first attempt fix with six words here', files: ['src/a.mjs'], attempt: 1 })}\n`);
	writeRedState(root, { run: 101, key: 'test:sample' });
	const ch = tapOwnerAct(ap, auth, root, 'ci-fix attempt-2 test:sample');
	assert.equal(runCiFix(root, ['diagnose', '1', '--cause', 'code', '--fix', 'second attempt fix with six clear words', '--files', 'src/a.mjs', '--grant', `m7:${ch}`], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'chore: record attempt 2');
	assert.equal(runCloseout(root, { CLAUDE_CONFIG_DIR: home }).status, 0);
	assert.equal(runCloseout(root, { GITHUB_ACTIONS: 'true' }).status, 0);
});

// why: guards rule:security-standards (owner-act receipt survives worktree edits and follow-up commits on the same PR branch)
test('8. owner-act survives dirty worktree edits and follow-up commits on the same PR branch', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 70000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	tapOwnerAct(ap, auth, root, act);
	fs.writeFileSync(path.join(root, 'notes.txt'), 'dirty worktree change\n');
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): timeout raise');
	fs.writeFileSync(path.join(root, 'notes.txt'), 'follow-up commit on same branch\n');
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'chore: follow-up commit');
	assert.equal(runCloseout(root, { CLAUDE_CONFIG_DIR: home }).status, 0);
});

// why: guards rule:security-standards (unenrolled and unpinned repo reports passkey not required so legacy fallback stays intact)
test('9. unenrolled and unpinned repo reports isPasskeyRequired=false for legacy fallback parity', () => {
	assert.equal(typeof A.isPasskeyRequired, 'function', 'kit-approve exports isPasskeyRequired');
	const emptyHome = kitTemp.makeTemp('vn-empty-');
	const { root } = makeBuildRepo({ pin: undefined });
	const req = A.isPasskeyRequired(root, { homeDir: emptyHome });
	assert.equal(req.ok, true);
	assert.equal(req.required, false);
	assert.equal(req.enrolled, false);
	assert.equal(req.pinned, false);
});

// why: guards rule:security-standards (R2 fold-in: 2-key rotation list in approvePubkeySha256 accepts both keys and safe PR transition)
test('10. R2 2-key rotation list in approvePubkeySha256 accepts both keys and enforces intersection on PR rotation', () => {
	const keyA = makeAuthenticator();
	const keyB = makeAuthenticator();
	const { home: homeA, ap: apA } = enrollHome(keyA);
	const { home: homeB, ap: apB } = enrollHome(keyB);
	const { root } = makeBuildRepo({ pin: [keyA.spkiHash, keyB.spkiHash] });
	// Both keyA and keyB are accepted when main pins [A, B]
	const line1 = raiseSampleTimeout(root, 61000);
	tapOwnerAct(apA, keyA, root, `ci-fix gate-yes tests/sample.test.mjs:${line1}`);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', line1], { CLAUDE_CONFIG_DIR: homeA }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): keyA tap');
	assert.equal(runCloseout(root, { CLAUDE_CONFIG_DIR: homeA }).status, 0);
	// Now PR drops old keyA (HEAD=[B] while origin/main=[A, B]): intersection is [B], so keyB passes
	const cfgPath = path.join(root, 'kit.config.json');
	const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
	cfg.approvePubkeySha256 = keyB.spkiHash;
	fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
	const line2 = raiseSampleTimeout(root, 62000);
	git(root, 'add', 'kit.config.json');
	git(root, 'commit', '-qm', 'chore: rotate pin to keyB');
	tapOwnerAct(apB, keyB, root, `ci-fix gate-yes tests/sample.test.mjs:${line2}`);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', line2], { CLAUDE_CONFIG_DIR: homeB }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): keyB tap');
	const co = runCloseout(root, { GITHUB_ACTIONS: 'true' });
	assert.equal(co.status, 0, co.stderr);
});

// why: guards rule:security-standards (kit-approve CLI approve --kind owner-act refuses disallowed acts with exit 2)
test('11. kit-approve CLI approve --kind owner-act validates acts and refuses disallowed acts with exit 2', () => {
	const helpOut = [];
	A.main([], (s) => helpOut.push(s));
	assert.match(helpOut.join(''), /owner-act/, 'CLI help lists owner-act kind');
	const out = [];
	const code = A.main(['approve', '--kind', 'owner-act', '--', 'rm', '-rf', '/'], (s) => out.push(s));
	assert.equal(code, 2);
	assert.match(out.join(''), /refused/i);
	assert.match(out.join(''), /owner-act/i);
});

// why: guards rule:security-standards (linked worktrees share repoCommonDirSha256 and spent-grants anti-replay ledger)
test('12. linked git worktree shares repoCommonDirSha256 and spent-grants ledger with main worktree', () => {
	assert.equal(typeof A.liveOwnerActGit, 'function', 'kit-approve exports liveOwnerActGit');
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const wt = kitTemp.makeTemp('vn-wt-');
	fs.rmSync(wt, { recursive: true, force: true });
	git(root, 'worktree', 'add', '-q', '-b', 'feat/wt-branch', wt, 'HEAD');
	try {
		const g1 = A.liveOwnerActGit(root);
		const g2 = A.liveOwnerActGit(wt);
		assert.equal(g1.repoCommonDirSha256, g2.repoCommonDirSha256);
		const line = raiseSampleTimeout(root, 63000);
		tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${line}`);
		assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', line], { CLAUDE_CONFIG_DIR: home }).status, 0);
		// Replaying the same tap in the linked worktree must be refused by the shared common-dir spent ledger
		raiseSampleTimeout(wt, 63000);
		const replay = runCiFix(wt, ['gate-yes', 'tests/sample.test.mjs', line], { CLAUDE_CONFIG_DIR: home });
		assert.equal(replay.status, 1);
	} finally {
		git(root, 'worktree', 'remove', '--force', wt);
	}
});

// why: guards rule:security-standards (R2 fold-in passing control for P1-5b: branch 1 with headSha in history passes closeout)
test('13. R2 passing control for P1-5b: original branch with receipt headSha in history passes closeout', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 64000);
	tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${newLine}`);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): branch 1 valid passkey receipt');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(co.status, 0, co.stderr);
});

// ---- 14..31: Adversarial security tests (with exact error reasons on all 13 negative closeout tests) ------------

// why: guards rule:security-standards (P0-1a: ci-fix refuses downgrade to legacy pop-up when passkey is enrolled)
test('14. P0-1a: ci-fix blocks downgrade to legacy pop-up when passkey is enrolled', () => {
	const auth = makeAuthenticator();
	const { home } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: undefined });
	const newLine = raiseSampleTimeout(root, 66000);
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /passkey owner-act/i);
});

// why: guards rule:security-standards (P0-1b: closeout blocks downgrade to legacy proof when passkey is enrolled or pinned)
test('15. P0-1b: closeout blocks downgrade to legacy proof with exact reason passkey_required_no_downgrade', () => {
	const auth = makeAuthenticator();
	const { home } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 66000);
	const forgedLine = {
		run: 0,
		key: `gate:tests/sample.test.mjs:${newLine}`,
		cause: 'env',
		fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'],
		attempt: 1,
		grant: 'legacy-grant-1',
		proof: { session: '00000000-0000-4000-8000-000000000001', id: 'legacy-grant-1', act: `ci-fix gate-yes tests/sample.test.mjs:${newLine}`, at: Date.now() },
	};
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify(forgedLine)}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): downgrade attempt');
	const coLocal = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(coLocal.status, 1);
	assert.match(coLocal.stderr, /passkey_required_no_downgrade/);
	const coCi = runCloseout(root, { GITHUB_ACTIONS: 'true' });
	assert.equal(coCi.status, 1);
	assert.match(coCi.stderr, /passkey_required_no_downgrade/);
});

// why: guards rule:security-standards (P0-2a: HOME/CLAUDE_CONFIG_DIR swap to unenrolled dir while pinned fails closed)
test('16. P0-2a: swapping CLAUDE_CONFIG_DIR to unenrolled dir while pinned fails ci-fix exit 2 and closeout exit 1', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const emptyHome = kitTemp.makeTemp('vn-swap-empty-');
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 67000);
	tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${newLine}`);
	// ci-fix with swapped empty CLAUDE_CONFIG_DIR exits 2
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: emptyHome });
	assert.equal(r.status, 2, r.stderr);
	assert.match(r.stderr, /passkey_pinned_but_not_enrolled/);
	// Commit valid receipt with real home, then run closeout with swapped empty home -> fails closed
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): valid tap');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: emptyHome });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_pinned_but_not_enrolled/);
});

// why: guards rule:security-standards (P0-2b: swapping HOME to attacker key while pinned fails closed locally and in CI)
test('17. P0-2b: swapping CLAUDE_CONFIG_DIR to attacker key while pinned fails ci-fix exit 2 and closeout exit 1 local+CI', () => {
	const owner = makeAuthenticator();
	const attacker = makeAuthenticator();
	const { home: attackerHome, ap: attackerAp } = enrollHome(attacker);
	const { root, version } = makeBuildRepo({ pin: owner.spkiHash });
	const newLine = raiseSampleTimeout(root, 68000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	const ch = tapOwnerAct(attackerAp, attacker, root, act);
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: attackerHome });
	assert.equal(r.status, 2, r.stderr);
	assert.match(r.stderr, /passkey_pin_mismatch/);
	// Even if attacker hand-crafts the cifix line with their own signed receipt, closeout rejects locally and in CI
	const rec = JSON.parse(fs.readFileSync(path.join(attackerHome, 'kit-guard', 'kit-approve-receipts', `${ch}.json`), 'utf8'));
	const lineObj = {
		run: 0,
		key: `gate:tests/sample.test.mjs:${newLine}`,
		cause: 'env',
		fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'],
		attempt: 1,
		grant: `m7:${ch}`,
		proof: { kind: 'm7', id: `m7:${ch}`, act, at: rec.approvedAt, receipt: rec },
	};
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify(lineObj)}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): attacker key receipt');
	const coLocal = runCloseout(root, { CLAUDE_CONFIG_DIR: attackerHome });
	assert.equal(coLocal.status, 1);
	assert.match(coLocal.stderr, /passkey_pin_mismatch/);
	const coCi = runCloseout(root, { GITHUB_ACTIONS: 'true' });
	assert.equal(coCi.status, 1);
	assert.match(coCi.stderr, /passkey_pin_mismatch/);
});

// why: guards rule:security-standards (P1-3a: rewinding local main to unpinned commit does not disable origin/main pin)
test('18. P1-3a: rewound unpinned local main still enforces origin/main pin in closeout', () => {
	const owner = makeAuthenticator();
	const attacker = makeAuthenticator();
	const { home: attackerHome, ap: attackerAp } = enrollHome(attacker);
	const { root, version } = makeBuildRepo({ pin: undefined, withOrigin: false });
	const unpinnedSha = git(root, 'rev-parse', 'main');
	// Advance origin/main to a pinned commit while leaving local main rewound to unpinnedSha
	git(root, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(root, 'kit.config.json'), `${JSON.stringify({ version, approvePubkeySha256: owner.spkiHash }, null, 2)}\n`);
	git(root, 'add', 'kit.config.json');
	git(root, 'commit', '-qm', 'chore: pin owner key');
	const pinnedSha = git(root, 'rev-parse', 'HEAD');
	git(root, 'update-ref', 'refs/remotes/origin/main', pinnedSha);
	git(root, 'reset', '--hard', '-q', unpinnedSha);
	git(root, 'checkout', '-q', 'feat/test-branch');
	const newLine = raiseSampleTimeout(root, 69000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	const ch = tapOwnerAct(attackerAp, attacker, root, act);
	const rec = JSON.parse(fs.readFileSync(path.join(attackerHome, 'kit-guard', 'kit-approve-receipts', `${ch}.json`), 'utf8'));
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({
		run: 0, key: `gate:tests/sample.test.mjs:${newLine}`, cause: 'env', fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'], attempt: 1, grant: `m7:${ch}`,
		proof: { kind: 'm7', id: `m7:${ch}`, act, at: rec.approvedAt, receipt: rec },
	})}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): attacker on rewound main');
	const co = runCloseout(root, { GITHUB_ACTIONS: 'true' });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_pin_mismatch/);
});

// why: guards rule:security-standards (P1-3b: conflicting approvePubkeySha256 pins across refs fail closed)
test('19. P1-3b: conflicting approvePubkeySha256 pins across refs fail ci-fix exit 2 and closeout exit 1 with passkey_pin_conflict', () => {
	const keyA = makeAuthenticator();
	const keyB = makeAuthenticator();
	const { home: homeA } = enrollHome(keyA);
	const { root, version } = makeBuildRepo({ pin: keyA.spkiHash });
	// Change HEAD kit.config.json to disjoint keyB
	fs.writeFileSync(path.join(root, 'kit.config.json'), `${JSON.stringify({ version, approvePubkeySha256: keyB.spkiHash }, null, 2)}\n`);
	const newLine = raiseSampleTimeout(root, 71000);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'chore: conflicting pin on HEAD');
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: homeA });
	assert.equal(r.status, 2);
	assert.match(r.stderr, /passkey_pin_conflict/);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({
		run: 0, key: `gate:tests/sample.test.mjs:${newLine}`, cause: 'env', fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'], attempt: 1, grant: 'm7:fake',
		proof: { kind: 'm7', id: 'm7:fake', act: `ci-fix gate-yes tests/sample.test.mjs:${newLine}`, at: Date.now(), receipt: {} },
	})}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): dummy');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: homeA });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_pin_conflict/);
});

// why: guards rule:security-standards (P1-3c: malformed approvePubkeySha256 pins fail closed)
test('20. P1-3c: malformed approvePubkeySha256 pins fail ci-fix exit 2 and closeout exit 1 with passkey_pin_malformed', () => {
	const auth = makeAuthenticator();
	const { home } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: 'not-a-64-hex-pin' });
	const newLine = raiseSampleTimeout(root, 72000);
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home });
	assert.equal(r.status, 2);
	assert.match(r.stderr, /passkey_pin_malformed/);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({
		run: 0, key: `gate:tests/sample.test.mjs:${newLine}`, cause: 'env', fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'], attempt: 1, grant: 'm7:fake',
		proof: { kind: 'm7', id: 'm7:fake', act: `ci-fix gate-yes tests/sample.test.mjs:${newLine}`, at: Date.now(), receipt: {} },
	})}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): malformed pin');
	const co = runCloseout(root, { GITHUB_ACTIONS: 'true' });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_pin_malformed/);
});

// why: guards rule:security-standards (P1-4: faked GITHUB_ACTIONS=true never bypasses ES256 crypto verification)
test('21. P1-4: faked GITHUB_ACTIONS=true still runs ES256 checkAssertion and fails on bad signature', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 73000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	const ch = tapOwnerAct(ap, auth, root, act);
	const rec = JSON.parse(fs.readFileSync(path.join(home, 'kit-guard', 'kit-approve-receipts', `${ch}.json`), 'utf8'));
	// Corrupt signature byte
	rec.assertion.signature = b64u(Buffer.alloc(64, 0xaa));
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({
		run: 0, key: `gate:tests/sample.test.mjs:${newLine}`, cause: 'env', fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'], attempt: 1, grant: `m7:${ch}`,
		proof: { kind: 'm7', id: `m7:${ch}`, act, at: rec.approvedAt, receipt: rec },
	})}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): bad sig under GITHUB_ACTIONS');
	const co = runCloseout(root, { GITHUB_ACTIONS: 'true' });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_signature_invalid/);
});

// why: guards rule:security-standards (P1-5a: spent-grants ledger blocks reusing the same owner-act receipt in ci-fix)
test('22. P1-5a: kit-approve-spent.jsonl blocks reusing the same passkey receipt in ci-fix', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 74000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	tapOwnerAct(ap, auth, root, act);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	// Even if cifix.jsonl is cleared, the common-dir spent ledger still blocks reuse
	fs.rmSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), { force: true });
	const replay = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home });
	assert.equal(replay.status, 1);
	assert.match(replay.stderr, /no fresh unspent passkey owner-act/i);
});

// why: guards rule:security-standards (P1-5b: cross-branch replay fails closeout when receipt headSha is not in branch history)
test('23. P1-5b: cross-branch replay blocked by closeout with exact reason passkey_head_not_in_history', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root, version, mainSha } = makeBuildRepo({ pin: auth.spkiHash });
	// Branch 1 adds a commit and gets a valid tap on branch 1's headSha
	fs.writeFileSync(path.join(root, 'b1.txt'), 'branch 1\n');
	git(root, 'add', 'b1.txt');
	git(root, 'commit', '-qm', 'chore: branch 1 commit');
	const newLine = raiseSampleTimeout(root, 75000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	const ch = tapOwnerAct(ap, auth, root, act);
	const rec = JSON.parse(fs.readFileSync(path.join(home, 'kit-guard', 'kit-approve-receipts', `${ch}.json`), 'utf8'));
	// Switch to Branch 2 forked from mainSha (does NOT contain branch 1's headSha) and replay the receipt
	git(root, 'checkout', '-qb', 'feat/branch-2', mainSha);
	fs.mkdirSync(path.join(root, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.json`), `${JSON.stringify({ version, status: 'open', sweep: { commit: mainSha, tier: 'Feature', findings: { critical: 0, high: 0, medium: 0, low: 0 }, fixes: [] } }, null, 2)}\n`);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.closeout.json`), `${JSON.stringify({ version, head: mainSha, findings: [], tickets: [] }, null, 2)}\n`);
	raiseSampleTimeout(root, 75000);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({
		run: 0, key: `gate:tests/sample.test.mjs:${newLine}`, cause: 'env', fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'], attempt: 1, grant: `m7:${ch}`,
		proof: { kind: 'm7', id: `m7:${ch}`, act, at: rec.approvedAt, receipt: rec },
	})}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): replayed receipt on branch 2');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_head_not_in_history/);
});

// why: guards rule:security-standards (P1-5c: later-version post-merge replay blocked by baseSha mismatch in closeout)
test('24. P1-5c: later-version post-merge replay blocked by closeout with exact reason passkey_base_sha_mismatch', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 76000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	const ch = tapOwnerAct(ap, auth, root, act);
	const rec = JSON.parse(fs.readFileSync(path.join(home, 'kit-guard', 'kit-approve-receipts', `${ch}.json`), 'utf8'));
	// Advance main + origin/main (simulating a merged PR / later version), then fork a new branch from new main
	git(root, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(root, 'release.txt'), 'v2.6.2\n');
	git(root, 'add', 'release.txt');
	git(root, 'commit', '-qm', 'chore: advance main');
	const newMain = git(root, 'rev-parse', 'HEAD');
	git(root, 'update-ref', 'refs/remotes/origin/main', newMain);
	git(root, 'checkout', '-qb', 'feat/next-version', newMain);
	fs.mkdirSync(path.join(root, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.json`), `${JSON.stringify({ version, status: 'open', sweep: { commit: newMain, tier: 'Feature', findings: { critical: 0, high: 0, medium: 0, low: 0 }, fixes: [] } }, null, 2)}\n`);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.closeout.json`), `${JSON.stringify({ version, head: newMain, findings: [], tickets: [] }, null, 2)}\n`);
	raiseSampleTimeout(root, 76000);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({
		run: 0, key: `gate:tests/sample.test.mjs:${newLine}`, cause: 'env', fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'], attempt: 1, grant: `m7:${ch}`,
		proof: { kind: 'm7', id: `m7:${ch}`, act, at: rec.approvedAt, receipt: rec },
	})}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): post-merge replayed receipt');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_base_sha_mismatch/);
});

// why: guards rule:security-standards (forged m7 grant missing proof.receipt fails closeout with passkey_missing_receipt)
test('25. forged m7 grant missing proof.receipt fails closeout with exact reason passkey_missing_receipt', () => {
	const auth = makeAuthenticator();
	const { home } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 77000);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({
		run: 0, key: `gate:tests/sample.test.mjs:${newLine}`, cause: 'env', fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'], attempt: 1, grant: 'm7:forgedchallenge',
		proof: { kind: 'm7', id: 'm7:forgedchallenge', act: `ci-fix gate-yes tests/sample.test.mjs:${newLine}`, at: Date.now() },
	})}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): missing receipt');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_missing_receipt/);
});

// why: guards rule:security-standards (tampered payload or authenticatorData fails closeout with passkey_signature_invalid)
test('26. tampered payload.act or authenticatorData in m7 receipt fails closeout with passkey_signature_invalid', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root, version } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 78000);
	const act = `ci-fix gate-yes tests/sample.test.mjs:${newLine}`;
	const ch = tapOwnerAct(ap, auth, root, act);
	const rec = JSON.parse(fs.readFileSync(path.join(home, 'kit-guard', 'kit-approve-receipts', `${ch}.json`), 'utf8'));
	// Tamper authenticatorData bit
	const ad = Buffer.from(rec.assertion.authenticatorData, 'base64url');
	ad[36] ^= 1;
	rec.assertion.authenticatorData = b64u(ad);
	fs.writeFileSync(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`), `${JSON.stringify({
		run: 0, key: `gate:tests/sample.test.mjs:${newLine}`, cause: 'env', fix: 'the owner accepted this gate line change',
		files: ['tests/sample.test.mjs'], attempt: 1, grant: `m7:${ch}`,
		proof: { kind: 'm7', id: `m7:${ch}`, act, at: rec.approvedAt, receipt: rec },
	})}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): tampered authData');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_signature_invalid/);
});

// why: guards rule:security-standards (rollback latch while pinned fails closed in ci-fix and closeout)
test('27. rollback latch while pinned fails ci-fix exit 2 and closeout exit 1 with passkey_rolled_back', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 79000);
	tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${newLine}`);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): valid before rollback');
	fs.writeFileSync(path.join(home, 'kit-guard', 'kit-approve-rollback.json'), '{}');
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home });
	assert.equal(r.status, 2);
	assert.match(r.stderr, /passkey_rolled_back/);
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_rolled_back/);
});

// why: guards rule:security-standards (rollback latch while unpinned refuses m7 receipt in local closeout)
test('28. rollback latch while unpinned turns passkey off and local closeout refuses m7 receipt with passkey_rolled_back', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: undefined });
	const newLine = raiseSampleTimeout(root, 80000);
	tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${newLine}`);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): unpinned m7');
	fs.writeFileSync(path.join(home, 'kit-guard', 'kit-approve-rollback.json'), '{}');
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: home });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_rolled_back/);
});

// why: guards rule:security-standards (spoofed relative or in-repo CLAUDE_CONFIG_DIR fails closed in ci-fix and closeout)
test('29. spoofed relative or in-repo CLAUDE_CONFIG_DIR fails ci-fix exit 2 and closeout exit 1 with passkey_home_invalid', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 81000);
	tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${newLine}`);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): valid tap');
	const inRepoDir = path.join(root, '.fake-claude');
	fs.mkdirSync(inRepoDir, { recursive: true });
	const rRel = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: 'relative/path' });
	assert.equal(rRel.status, 2);
	assert.match(rRel.stderr, /CLAUDE_CONFIG_DIR must be an absolute path outside the repo/);
	const rIn = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: inRepoDir });
	assert.equal(rIn.status, 2);
	assert.match(rIn.stderr, /CLAUDE_CONFIG_DIR must be an absolute path outside the repo/);
	const co = runCloseout(root, { CLAUDE_CONFIG_DIR: inRepoDir });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_home_invalid/);
	const coRel = runCloseout(root, { CLAUDE_CONFIG_DIR: 'relative/path' });
	assert.equal(coRel.status, 1);
	assert.match(coRel.stderr, /passkey_home_invalid/);
});

// why: guards rule:security-standards (spoofed in-repo HOME fails closed in ci-fix and closeout)
test('30. spoofed in-repo HOME/USERPROFILE fails ci-fix exit 2 and closeout exit 1 with passkey_home_invalid', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 82000);
	tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${newLine}`);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): valid tap');
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { HOME: root, USERPROFILE: root });
	assert.equal(r.status, 2);
	assert.match(r.stderr, /HOME\/\.claude must be outside the repo/);
	const co = runCloseout(root, { HOME: root, USERPROFILE: root });
	assert.equal(co.status, 1);
	assert.match(co.stderr, /passkey_home_invalid/);
});

// why: guards rule:security-standards (unpinned m7 receipt in GITHUB_ACTIONS=true fails closed with passkey_pin_required_in_ci)
test('32. unpinned m7 passkey receipt fails closed under GITHUB_ACTIONS=true with passkey_pin_required_in_ci', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({});
	const newLine = raiseSampleTimeout(root, 84000);
	tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${newLine}`);
	assert.equal(runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home }).status, 0);
	git(root, 'add', '.');
	git(root, 'commit', '-qm', 'fix(ci): unpinned m7');
	const coCi = runCloseout(root, { GITHUB_ACTIONS: 'true' });
	assert.equal(coCi.status, 1);
	assert.match(coCi.stderr, /passkey_pin_required_in_ci/);
});

// why: guards rule:security-standards (corrupt kit-approve-spent.jsonl fails closed with hookFault exit 2 in ci-fix)
test('31. corrupt kit-approve-spent.jsonl fails closed with hookFault exit 2 in ci-fix', () => {
	const auth = makeAuthenticator();
	const { home, ap } = enrollHome(auth);
	const { root } = makeBuildRepo({ pin: auth.spkiHash });
	const newLine = raiseSampleTimeout(root, 83000);
	tapOwnerAct(ap, auth, root, `ci-fix gate-yes tests/sample.test.mjs:${newLine}`);
	const common = path.resolve(root, git(root, 'rev-parse', '--git-common-dir'));
	fs.mkdirSync(path.join(common, 'kit-guard'), { recursive: true });
	fs.writeFileSync(path.join(common, 'kit-guard', 'kit-approve-spent.jsonl'), '{not valid json\n');
	const r = runCiFix(root, ['gate-yes', 'tests/sample.test.mjs', newLine], { CLAUDE_CONFIG_DIR: home });
	assert.equal(r.status, 2, r.stderr);
	assert.match(r.stderr, /kit-approve-spent\.jsonl/);
});
