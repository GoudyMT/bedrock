// Tests for scripts/order-lint.mjs (EVT-0445 draft-PR full CI before recall, edges as data, hash table, ci.yml trigger, shadow replay, lstatSync refusal).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	ORDER_NODES,
	ORDER_EDGES,
	HASH_TABLE,
	SHADOW_CONTRACT,
	checkEdges,
	checkHashTable,
	checkAfterReceipt,
	checkCiTrigger,
	checkMergeGateF1,
	computeRowSha256,
	validateShadowRow,
	replayShadowLog,
	lintRepo,
} from '../scripts/order-lint.mjs';

kitTemp.sessionRoot();
const { makeTemp } = kitTemp;
const KIT = path.resolve('.');
const SCRIPT = path.join(KIT, 'scripts', 'order-lint.mjs');

function makeRow(over = {}) {
	const base = {
		id: 'r1',
		at: '2026-12-15T12:00:00.000Z',
		build: 'v2.3.1',
		head: '098dac312104',
		order: 'ci-first',
		ciGreenAtRecall: true,
		recallRuns: 1,
		wastedMin: 0,
		lint: 'pass',
		canary: false,
		hookFault: false,
		...over,
	};
	return { ...base, rowSha256: over.rowSha256 ?? computeRowSha256(base) };
}

// why: catches a cyclic or inverted EVT-0445 recall order graph letting recall run before full CI green or Ready flip before receipt push
test('U5 order-lint validates ORDER_EDGES as a cycle-free DAG enforcing draft-pr -> full-ci-green -> recall -> receipt-push -> ready-for-review -> merge-gate', () => {
	assert.ok(Array.isArray(ORDER_NODES) && ORDER_NODES.length >= 7, 'ORDER_NODES defines the workflow stages');
	assert.ok(Array.isArray(ORDER_EDGES) && ORDER_EDGES.length >= 6, 'ORDER_EDGES encodes edges as data');
	const ok = checkEdges(ORDER_EDGES);
	assert.equal(ok.ok, true, ok.faults.join('; '));
	assert.ok(ok.order.indexOf('full-ci-green') < ok.order.indexOf('recall'), 'full-ci-green must precede recall');
	assert.ok(ok.order.indexOf('receipt-push') < ok.order.indexOf('ready-for-review'), 'receipt-push must precede ready-for-review');
	assert.ok(ok.order.indexOf('non-draft-kit-tests') < ok.order.indexOf('merge-gate'), 'non-draft-kit-tests must precede merge-gate');

	// Cycle is refused.
	const cyclic = [...ORDER_EDGES, { from: 'merge-gate', to: 'draft-pr', rule: 'bad', why: 'cycle' }];
	const cycRes = checkEdges(cyclic);
	assert.equal(cycRes.ok, false, 'cyclic graph must fail');
	assert.match(cycRes.faults.join('\n'), /cycle/i);

	// Ready-first inversion (ready-for-review before receipt-push) is refused.
	const inverted = ORDER_EDGES.map((e) => {
		if (e.from === 'recall' && e.to === 'receipt-push') return { ...e, to: 'ready-for-review' };
		if (e.from === 'receipt-push' && e.to === 'ready-for-review') return { ...e, from: 'ready-for-review', to: 'receipt-push' };
		if (e.from === 'ready-for-review' && e.to === 'non-draft-kit-tests') return { ...e, from: 'receipt-push' };
		return e;
	});
	const invRes = checkEdges(inverted);
	assert.equal(invRes.ok, false, 'ready-first inversion must fail');
	assert.match(invRes.faults.join('\n'), /receipt-push.*ready-for-review/i);
});

// why: catches drift between recall.mjs graded-tree regexes and safe release metadata or hook edits voiding a receipt (T2, T3, T4, C2)
test('U5 order-lint verifies recall.mjs hash table and flags C2 hook edits after receipt while keeping release meta safe', () => {
	assert.ok(HASH_TABLE.graded.length > 0 && HASH_TABLE.scoredTreeOnly.length > 0 && HASH_TABLE.safeMeta.length > 0);
	const res = checkHashTable(KIT);
	assert.equal(res.ok, true, res.faults.join('; '));

	// C2 canary: hook edit after receipt voids the scored tree hash; release metadata stays safe.
	const c2 = checkAfterReceipt(['VERSION', 'CHANGELOG.md', 'README.md', '.github/workflows/ci.yml', 'scripts/verify.mjs', 'project/.claude/guard-outward.cjs'], KIT);
	assert.equal(c2.ok, false, 'hook edit after receipt must void receipt (C2)');
	assert.deepEqual(c2.voided, ['project/.claude/guard-outward.cjs']);
	assert.ok(c2.safe.includes('VERSION') && c2.safe.includes('CHANGELOG.md') && c2.safe.includes('.github/workflows/ci.yml'));

	const safeOnly = checkAfterReceipt(['VERSION', 'CHANGELOG.md', 'README.md', 'docs/evals/results/recall-scores.md', '.github/workflows/ci.yml', 'scripts/verify.mjs'], KIT);
	assert.equal(safeOnly.ok, true, safeOnly.faults.join('; '));
	assert.deepEqual(safeOnly.voided, []);

	// Drifted recall.mjs that drops project/.claude/*.cjs from TEXT_GRADED is caught.
	const badRoot = makeTemp('order-lint-hash-');
	fs.mkdirSync(path.join(badRoot, 'scripts'), { recursive: true });
	const drifted = fs.readFileSync(path.join(KIT, 'scripts', 'recall.mjs'), 'utf8')
		.replace('project/\\\\.claude/[^/]+\\\\.cjs$|', '');
	fs.writeFileSync(path.join(badRoot, 'scripts', 'recall.mjs'), drifted);
	const driftedRes = checkHashTable(badRoot);
	assert.equal(driftedRes.ok, false, 'drifted TEXT_GRADED missing hook coverage must fail');
	assert.match(driftedRes.faults.join('\n'), /guard-outward\.cjs/);
});

// why: catches ci.yml dropping ready_for_review, softening the recall gate outside DRAFT=="true", or omitting order-lint and merge-gate F1
test('U5 order-lint verifies ci.yml ready_for_review trigger, exact DRAFT=="true" recall guard, order-lint wire, and merge-gate F1', () => {
	const ciOk = checkCiTrigger(KIT);
	assert.equal(ciOk.ok, true, ciOk.faults.join('; '));
	const mgOk = checkMergeGateF1(KIT);
	assert.equal(mgOk.ok, true, mgOk.faults.join('; '));

	// Removing ready_for_review from ci.yml fails checkCiTrigger.
	const noReady = makeTemp('order-lint-ci-');
	fs.mkdirSync(path.join(noReady, '.github', 'workflows'), { recursive: true });
	const ciSrc = fs.readFileSync(path.join(KIT, '.github', 'workflows', 'ci.yml'), 'utf8');
	fs.writeFileSync(path.join(noReady, '.github', 'workflows', 'ci.yml'), ciSrc.replace(', ready_for_review', ''));
	const noReadyRes = checkCiTrigger(noReady);
	assert.equal(noReadyRes.ok, false, 'missing ready_for_review must fail');
	assert.match(noReadyRes.faults.join('\n'), /ready_for_review/);

	// Dropping K198 owner-accepted guard from recall step fails checkCiTrigger.
	const noK198 = makeTemp('order-lint-k198-');
	fs.mkdirSync(path.join(noK198, '.github', 'workflows'), { recursive: true });
	fs.writeFileSync(path.join(noK198, '.github', 'workflows', 'ci.yml'), ciSrc.replace(/owner-accepted/g, 'omitted'));
	const noK198Res = checkCiTrigger(noK198);
	assert.equal(noK198Res.ok, false, 'missing K198 owner-accepted guard must fail');
	assert.match(noK198Res.faults.join('\n'), /owner-accepted/);
});

// why: catches oversized, non-ASCII, non-null rollbackLatchPath, or ciGreenAtRecall=false non-canary shadow rows in soak replay
test('U5 order-lint validates <= 400 B pure ASCII shadow rows and flags ciGreenAtRecall=false in non-canary rows while permitting C1 canaries', () => {
	assert.equal(SHADOW_CONTRACT.maxBytes, 400);
	assert.equal(SHADOW_CONTRACT.rollbackLatchPath, null);

	const goodLine = JSON.stringify(makeRow());
	assert.ok(Buffer.byteLength(goodLine, 'utf8') <= 400, `row byte length: ${Buffer.byteLength(goodLine, 'utf8')}`);
	assert.equal(validateShadowRow(goodLine).ok, true);

	// > 400 B row refused.
	const overLine = JSON.stringify(makeRow({ build: 'v'.repeat(350) }));
	assert.ok(Buffer.byteLength(overLine, 'utf8') > 400);
	const overRes = validateShadowRow(overLine);
	assert.equal(overRes.ok, false, 'row > 400 B must be refused');
	assert.match(overRes.faults.join('\n'), /400/);

	// Non-ASCII row refused.
	const nonAscii = JSON.stringify(makeRow({ build: 'v2.3.1-\u00e9' }));
	const asciiRes = validateShadowRow(nonAscii);
	assert.equal(asciiRes.ok, false, 'non-ASCII row must be refused');
	assert.match(asciiRes.faults.join('\n'), /ASCII/i);

	// Agent-writable rollbackLatchPath refused (NG #242).
	const latchLine = JSON.stringify(makeRow({ rollbackLatchPath: '/tmp/disable' }));
	const latchRes = validateShadowRow(latchLine);
	assert.equal(latchRes.ok, false, 'non-null rollbackLatchPath must be refused');
	assert.match(latchRes.faults.join('\n'), /rollbackLatchPath/);

	// Replay: clean non-canary + C1 canary (canary:true, ciGreenAtRecall:false) passes.
	const dir = makeTemp('order-lint-replay-');
	const cleanLog = path.join(dir, 'clean.jsonl');
	const c1Canary = makeRow({ id: 'c1', canary: true, ciGreenAtRecall: false });
	fs.writeFileSync(cleanLog, `${goodLine}\n${JSON.stringify(c1Canary)}\n`);
	const cleanReplay = replayShadowLog(cleanLog);
	assert.equal(cleanReplay.ok, true, cleanReplay.faults.join('; '));
	assert.equal(cleanReplay.nonCanary, 1);
	assert.equal(cleanReplay.canaries, 1);

	// Replay: non-canary row with ciGreenAtRecall=false fails (F4 / C1).
	const badLog = path.join(dir, 'bad.jsonl');
	const liveMiss = makeRow({ id: 'live-miss', canary: false, ciGreenAtRecall: false });
	fs.writeFileSync(badLog, `${goodLine}\n${JSON.stringify(liveMiss)}\n`);
	const badReplay = replayShadowLog(badLog);
	assert.equal(badReplay.ok, false, 'non-canary ciGreenAtRecall=false must fail replay');
	assert.match(badReplay.faults.join('\n'), /ciGreenAtRecall=false/);

	// Absent shadow file returns clean present=false.
	const absent = replayShadowLog(path.join(dir, 'does-not-exist.jsonl'));
	assert.equal(absent.ok, true);
	assert.equal(absent.present, false);
});

// why: catches symlink, directory junction, or hardlink (nlink!=1) spoofing on the shadow-evt-0445-order-flip.jsonl soak log
test('U5 order-lint lstatSync refuses hardlink nlink!=1, directory junction, and file symlink on shadow log', () => {
	const dir = makeTemp('order-lint-lstat-');
	const realShadowDir = path.join(dir, 'real-shadow');
	fs.mkdirSync(realShadowDir, { recursive: true });
	const realLog = path.join(realShadowDir, 'shadow-evt-0445-order-flip.jsonl');
	fs.writeFileSync(realLog, `${JSON.stringify(makeRow())}\n`);

	// Control: regular file with nlink === 1 passes.
	const ctrl = replayShadowLog(realLog);
	assert.equal(ctrl.ok, true, ctrl.faults.join('; '));
	assert.equal(ctrl.hookFault, false);

	// Hardlink (nlink === 2 !== 1) is refused.
	const hardLink = path.join(realShadowDir, 'hardlink.jsonl');
	fs.linkSync(realLog, hardLink);
	const hardRes = replayShadowLog(hardLink);
	assert.equal(hardRes.ok, false, 'hardlink with nlink != 1 must be refused');
	assert.equal(hardRes.hookFault, true);
	assert.match(hardRes.faults.join('\n'), /nlink/i);
	fs.unlinkSync(hardLink);

	// Directory junction / symlink parent is refused.
	const junctionDir = path.join(dir, 'shadow-junction');
	fs.symlinkSync(realShadowDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
	const juncRes = replayShadowLog(path.join(junctionDir, 'shadow-evt-0445-order-flip.jsonl'));
	assert.equal(juncRes.ok, false, 'directory junction/symlink parent must be refused');
	assert.equal(juncRes.hookFault, true);
	assert.match(juncRes.faults.join('\n'), /symlink|junction/i);

	// File symlink (when OS permits creation) is refused.
	const fileLink = path.join(dir, 'file-symlink.jsonl');
	let madeFileLink = false;
	try {
		fs.symlinkSync(realLog, fileLink, 'file');
		madeFileLink = true;
	} catch (e) {
		if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
	}
	if (madeFileLink) {
		const symRes = replayShadowLog(fileLink);
		assert.equal(symRes.ok, false, 'file symlink must be refused');
		assert.equal(symRes.hookFault, true);
		assert.match(symRes.faults.join('\n'), /symlink|junction/i);
	}
});

// why: catches CLI argument handling or exit-code regressions when CI invokes scripts/order-lint.mjs
test('U5 order-lint CLI passes on this repo with --root and --json, exits 1 on bad shadow log, and exits 2 on bad args', () => {
	const full = lintRepo({ root: KIT });
	assert.equal(full.ok, true, full.faults.join('; '));

	const okCli = spawnSync(process.execPath, [SCRIPT, '--root', KIT, '--json'], { cwd: KIT, encoding: 'utf8' });
	assert.equal(okCli.status, 0, okCli.stdout + okCli.stderr);
	const parsed = JSON.parse(okCli.stdout);
	assert.equal(parsed.ok, true);

	const dir = makeTemp('order-lint-cli-');
	const badLog = path.join(dir, 'shadow.jsonl');
	fs.writeFileSync(badLog, `${JSON.stringify(makeRow({ canary: false, ciGreenAtRecall: false }))}\n`);
	const failCli = spawnSync(process.execPath, [SCRIPT, '--root', KIT, '--shadow', badLog, '--json'], { cwd: KIT, encoding: 'utf8' });
	assert.equal(failCli.status, 1, failCli.stdout + failCli.stderr);
	assert.equal(JSON.parse(failCli.stdout).ok, false);

	const badArg = spawnSync(process.execPath, [SCRIPT, '--bogus-flag'], { cwd: KIT, encoding: 'utf8' });
	assert.equal(badArg.status, 2, 'unknown flag must exit 2');
});

// why: catches tampered shadow-evt-0445-order-flip.jsonl rows passing replay with a stale or forged rowSha256
test('U5 order-lint R1 rejects tampered shadow row whose rowSha256 does not match computeRowSha256', () => {
	const row = makeRow({ ciGreenAtRecall: true });
	const tampered = { ...row, wastedMin: 99 };
	const res = validateShadowRow(JSON.stringify(tampered));
	assert.equal(res.ok, false, 'tampered rowSha256 must be rejected');
	assert.match(res.faults.join('\n'), /rowSha256 mismatch/i);
});

// why: catches cross-unit rowSha256 canonicalization mismatch between recall.mjs appendOrderShadowRow and order-lint.mjs replayShadowLog
test('U5 order-lint replays shadow row emitted by recall.mjs checkHeadCiGreenForRecall with matching sorted-key rowSha256', async () => {
	const { checkHeadCiGreenForRecall, RECALL_ORDER_SHADOW } = await import('../scripts/recall.mjs');
	const commonDir = makeTemp('order-lint-cross-sha-');
	const headSha = 'a'.repeat(40);
	const res = checkHeadCiGreenForRecall({
		headSha,
		commonDir,
		ciStatus: { green: true, conclusion: 'success' },
		build: 'v231',
		canary: false,
		recordShadow: true,
	});
	assert.equal(res.ok, true, res.error || 'expected green check');
	const logPath = path.join(commonDir, 'shadow', RECALL_ORDER_SHADOW);
	const replay = replayShadowLog(logPath);
	assert.equal(replay.ok, true, replay.faults.join('; '));
	assert.equal(replay.rows, 1);
	assert.equal(replay.nonCanary, 1);
});

// why: catches non-canary C1 refusal shadow rows with recallRuns===0 poisoning order-lint replay while keeping recallRuns>0 faults
test('U5 order-lint replayShadowLog accepts non-canary C1 refusal with recallRuns===0 and rejects ciGreenAtRecall=false when recallRuns>0', async () => {
	const { checkHeadCiGreenForRecall, RECALL_ORDER_SHADOW } = await import('../scripts/recall.mjs');
	const commonDir = makeTemp('order-lint-c1-refusal-');
	const headSha = 'b'.repeat(40);
	const refused = checkHeadCiGreenForRecall({
		headSha,
		commonDir,
		ciStatus: { green: false, conclusion: 'failure' },
		build: 'v231',
		canary: false,
		recordShadow: true,
	});
	assert.deepEqual([refused.ok, refused.code], [false, 'CI_NOT_GREEN']);
	const logPath = path.join(commonDir, 'shadow', RECALL_ORDER_SHADOW);
	const cleanReplay = replayShadowLog(logPath);
	assert.equal(cleanReplay.ok, true, cleanReplay.faults.join('; '));
	assert.equal(cleanReplay.rows, 1);
	assert.equal(cleanReplay.nonCanary, 1);

	// A live recall run (recallRuns > 0) with ciGreenAtRecall=false still fails replay.
	const violation = makeRow({ id: 'live-ran', canary: false, ciGreenAtRecall: false, recallRuns: 1 });
	fs.appendFileSync(logPath, `${JSON.stringify(violation)}\n`);
	const badReplay = replayShadowLog(logPath);
	assert.equal(badReplay.ok, false, 'ciGreenAtRecall=false with recallRuns > 0 must fail replay');
	assert.match(badReplay.faults.join('\n'), /ciGreenAtRecall=false/);
});

// planted: {"file":"scripts/order-lint.mjs","was":"if (!/export function nonDraftKitTestsFaults\\b/.test(src)) {","to":"if (false) {"}
// planted: {"file":"scripts/order-lint.mjs","was":"if (/continue-on-error:\\s*true|set\\s+\\+e|\\|\\|\\s*(true|exit\\s+0|:)(\\s|$)/.test(recall)) {","to":"if (false) {"}
// why: catches softened ci.yml recall or order-lint steps and missing merge-gate F1 guards bypassing order-lint checks
test('U5 order-lint checkCiTrigger and checkMergeGateF1 reject softened CI steps and missing F1 merge-gate guards', () => {
	const ciSrc = fs.readFileSync(path.join(KIT, '.github', 'workflows', 'ci.yml'), 'utf8');
	const mgSrc = fs.readFileSync(path.join(KIT, 'user', 'kit-tools', 'merge-gate.mjs'), 'utf8');

	// Negative checkCiTrigger: continue-on-error: true on recall step.
	const softCi = makeTemp('order-lint-soft-ci-');
	fs.mkdirSync(path.join(softCi, '.github', 'workflows'), { recursive: true });
	fs.writeFileSync(
		path.join(softCi, '.github', 'workflows', 'ci.yml'),
		ciSrc.replace('- name: Rule changes carry a passing recall score\n', '- name: Rule changes carry a passing recall score\n        continue-on-error: true\n'),
	);
	const softRes = checkCiTrigger(softCi);
	assert.equal(softRes.ok, false, 'continue-on-error on recall step must fail');
	assert.match(softRes.faults.join('\n'), /continue-on-error/i);

	// Negative checkCiTrigger: missing Order lint step.
	const noOrderCi = makeTemp('order-lint-no-order-');
	fs.mkdirSync(path.join(noOrderCi, '.github', 'workflows'), { recursive: true });
	fs.writeFileSync(
		path.join(noOrderCi, '.github', 'workflows', 'ci.yml'),
		ciSrc.replace('- name: Order lint', '- name: Something else'),
	);
	const noOrderRes = checkCiTrigger(noOrderCi);
	assert.equal(noOrderRes.ok, false, 'missing Order lint step must fail');
	assert.match(noOrderRes.faults.join('\n'), /Order lint/i);

	// Negative checkMergeGateF1: missing exported nonDraftKitTestsFaults, ready_for_review, and kit-tests check-runs lookup.
	const badMg1 = makeTemp('order-lint-mg1-');
	fs.mkdirSync(path.join(badMg1, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(badMg1, 'user', 'kit-tools', 'merge-gate.mjs'), mgSrc.replace(/nonDraftKitTestsFaults/g, 'omittedFn'));
	const mgRes1 = checkMergeGateF1(badMg1);
	assert.equal(mgRes1.ok, false, 'missing nonDraftKitTestsFaults must fail');
	assert.match(mgRes1.faults.join('\n'), /nonDraftKitTestsFaults/);

	const badMg2 = makeTemp('order-lint-mg2-');
	fs.mkdirSync(path.join(badMg2, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(badMg2, 'user', 'kit-tools', 'merge-gate.mjs'), mgSrc.replace(/ready_for_review/g, 'omitted_event'));
	const mgRes2 = checkMergeGateF1(badMg2);
	assert.equal(mgRes2.ok, false, 'missing ready_for_review guard must fail');
	assert.match(mgRes2.faults.join('\n'), /ready_for_review/);

	const badMg3 = makeTemp('order-lint-mg3-');
	fs.mkdirSync(path.join(badMg3, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(badMg3, 'user', 'kit-tools', 'merge-gate.mjs'), mgSrc.replace(/check-runs\?check_name=kit-tests/g, 'omitted-lookup'));
	const mgRes3 = checkMergeGateF1(badMg3);
	assert.equal(mgRes3.ok, false, 'missing kit-tests check-runs lookup must fail');
	assert.match(mgRes3.faults.join('\n'), /kit-tests/);
});
