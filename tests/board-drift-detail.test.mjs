// Unit U2 (v2.6.6, #226-C3 DRIFT-BOARD): static-import unit tests for user/kit-tools/drift-detail.mjs.
// Pure ASCII, static ES imports only, zero CRITICAL imports, zero classifier-trap strings.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as mod from '../user/kit-tools/drift-detail.mjs';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRIFT_DETAIL = path.join(SRC, 'user', 'kit-tools', 'drift-detail.mjs');
const CANONICAL_CAP = 512 * 1024;

function makeTempDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
	try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
}

function git(dir, ...args) {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], {
		cwd: dir,
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

function writeParts(root, parts, text) {
	const target = path.join(root, ...parts);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, text, 'utf8');
	return target;
}

const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

// why: catches empty ledgers or absent common logs crashing buildDriftDetail, inventing a fake exploring status, or mutating the stream descriptor
test('U2 empty ledgers and absent logs return clean zeroed driftDetail with frozen descriptor and zero exploring states', () => {
	const root = makeTempDir('drift-empty-');
	try {
		git(root, 'init', '-q', '-b', 'main');
		const d = mod.buildDriftDetail({ root, common: path.join(root, '.git'), findings: [], asks: [] });
		assert.equal(d.schemaVersion, 1);
		assert.equal(d.guardOpen.totalRows, 0);
		assert.equal(d.guardOpen.symlinkBlocked, false);
		assert.equal(d.guardOpen.readError, null);
		assert.equal(d.driftObservations.totalRows, 0);
		assert.equal(d.driftObservations.symlinkBlocked, false);
		assert.equal(d.driftObservations.readError, null);
		assert.equal(d.findings.groupCount, 0);
		assert.equal(d.findings.recurringCount, 0);
		assert.equal(d.findings.ledgerErrors, 0);
		assert.equal(d.asks.groupCount, 0);
		assert.equal(d.asks.ledgerErrors, 0);
		assert.deepEqual(d.ledgerErrors, { findings: 0, asks: 0 });
		assert.ok(!JSON.stringify(d).includes('"exploring"'));
		assert.equal(mod.MAX_LOG_BYTES, CANONICAL_CAP);
		assert.equal(mod.MAX_LEDGER_BYTES, CANONICAL_CAP);
		assert.equal(Object.isFrozen(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR), true);
		assert.equal(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR.id, 'driftDetail');
		assert.equal(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR.key, 'driftDetail');
		assert.equal(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR.schemaVersion, 1);
		assert.equal(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR.readOnly, true);
		assert.equal(typeof mod.DRIFT_DETAIL_STREAM_DESCRIPTOR.build, 'function');
		assert.equal(Object.isFrozen(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR.sources), true);
		assert.ok(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR.sources.length >= 4);
	} finally {
		rmSafe(root);
	}
});

// why: catches cross-build recurrence misgrouping findings or asks, fabricating ask recurrence without rootId, or diverging from canonical DRIFT_STATUSES
test('U2 deterministic O(N log N) recurrence groups findings by rootId, keeps asks without rootId ungrouped, and marks later-build recurrence regressed', () => {
	assert.deepEqual([...mod.DRIFT_STATUSES], ['open', 'tracked', 'verified', 'regressed']);
	assert.equal(mod.driftGroupKey({ rootId: 'plan-check-reader-scan' }), 'root:plan-check-reader-scan');
	assert.equal(mod.driftGroupKey({ guardTarget: 'app/sample-check.mjs' }), null);
	assert.equal(mod.normBuildRef('v2.6.0'), '2.6.0');
	assert.deepEqual(mod.parseSemver('v2.6.6'), { major: 2, minor: 6, patch: 6, pre: null });
	assert.equal(mod.compareSemver(mod.parseSemver('v2.6.6'), mod.parseSemver('v2.6.5')), 1);

	const findings = [
		{ id: 'F-1', build: 'v2.5.4', ts: '2026-12-20T10:00:00Z', evRef: 'EVT-1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'plan-check-reader-scan', guardTarget: 'app/sample-check.mjs', count: 2 },
		{ id: 'F-2', build: 'v2.5.5', ts: '2026-12-22T10:00:00Z', evRef: 'EVT-2', stage: 'ci', severity: 'high', verdict: 'confirmed', rootId: 'plan-check-reader-scan', guardTarget: 'app/sample-check.mjs', count: 1 },
		{ id: 'F-3', build: 'v2.6.0', ts: '2026-12-25T10:00:00Z', evRef: 'EVT-3', stage: 'sweep', severity: 'medium', verdict: 'confirmed', rootId: 'plan-check-reader-scan', guardTarget: 'app/sample-check.mjs', count: 1, trackedIn: 'intake#226', fixToPrevent: 'Add static scan gate' },
		{ id: 'F-4', build: 'v2.5.5', ts: '2026-12-22T12:00:00Z', evRef: 'EVT-4', stage: 'build', severity: 'low', verdict: 'fixed', rootId: 'minor-lint', count: 1 },
		{ id: 'F-5', build: 'v2.6.0', ts: '2026-12-25T12:00:00Z', evRef: 'EVT-5', stage: 'review', severity: 'high', verdict: 'fixed', rootId: 'verified-root', count: 1, trackedIn: 'intake#226', verifiedInBuild: 'v2.6.0' },
		{ id: 'F-6', build: 'v2.6.0', ts: '2026-12-25T13:00:00Z', evRef: 'EVT-6', stage: 'sweep', severity: 'low', verdict: 'confirmed', rootId: '__proto__', count: 1 },
		{ id: 'F-7a', build: 'v2.5.4', ts: '2026-12-21T09:00:00Z', evRef: 'EVT-7a', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'reopened-a', count: 1 },
		{ id: 'F-7', build: 'v2.5.5', ts: '2026-12-22T09:00:00Z', evRef: 'EVT-7', stage: 'sweep', severity: 'high', verdict: 'fixed', rootId: 'reopened-a', count: 1, trackedIn: 'intake#226', verifiedInBuild: 'v2.5.5' },
		{ id: 'F-8', build: 'v2.6.0', ts: '2026-12-25T09:00:00Z', evRef: 'EVT-8', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'reopened-a', count: 1 },
		{ id: 'F-9', build: 'v2.6.1', ts: '2026-12-26T09:00:00Z', evRef: 'EVT-9', stage: 'ci', severity: 'high', verdict: 'confirmed', rootId: 'reopened-b', count: 1 },
		{ id: 'F-9a', build: 'v2.5.5', ts: '2026-12-24T09:00:00Z', evRef: 'EVT-9a', stage: 'ci', severity: 'high', verdict: 'confirmed', rootId: 'reopened-b', count: 1 },
		{ id: 'F-10', build: 'v2.6.0', ts: '2026-12-25T09:00:00Z', evRef: 'EVT-10', stage: 'ci', severity: 'high', verdict: 'fixed', rootId: 'reopened-b', count: 1, trackedIn: 'intake#226', verifiedInBuild: 'v2.6.0' },
		{ id: 'F-11', build: 'v2.6.0', ts: '2026-12-20T08:00:00Z', evRef: 'EVT-11', stage: 'sweep', severity: 'medium', verdict: 'confirmed', rootId: 'intermediate-stay-verified', count: 1 },
		{ id: 'F-12', build: 'v2.6.2', ts: '2026-12-22T08:00:00Z', evRef: 'EVT-12', stage: 'sweep', severity: 'medium', verdict: 'fixed', rootId: 'intermediate-stay-verified', count: 1, trackedIn: 'pr#101', verifiedInBuild: 'v2.6.2' },
		{ id: 'F-13', build: 'v2.6.1', ts: '2026-12-24T08:00:00Z', evRef: 'EVT-13', stage: 'sweep', severity: 'medium', verdict: 'confirmed', rootId: 'intermediate-stay-verified', count: 1 },
		{ id: 'F-14', build: 'v2.6.0', ts: '2026-12-25T14:00:00Z', evRef: 'EVT-14', stage: 'sweep', severity: 'low', verdict: 'refuted', rootId: 'refuted-only', count: 1 },
	];

	const fg = mod.groupFindingsRecurrence(findings);
	assert.equal(fg.totalRows, 16);
	assert.equal(fg.groupCount, 7);
	assert.equal(fg.recurringCount, 4);
	const sumVals = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);
	assert.equal(sumVals(fg.byStage), fg.totalCount, 'byStage total must equal counted totalCount');
	assert.equal(sumVals(fg.bySeverity), fg.totalCount, 'bySeverity total must equal counted totalCount');

	const top = fg.groups[0];
	assert.equal(top.groupKey, 'root:plan-check-reader-scan');
	assert.equal(top.rootId, 'plan-check-reader-scan');
	assert.deepEqual(top.builds, ['v2.5.4', 'v2.5.5', 'v2.6.0']);
	assert.equal(top.buildCount, 3);
	assert.equal(top.repeatLabel, 'Repeat 3x');
	assert.equal(top.seenInLabel, 'Seen in v2.5.4, v2.5.5, v2.6.0');
	assert.deepEqual(top.stages, ['ci', 'sweep']);
	assert.deepEqual(top.guardTargets, ['app/sample-check.mjs']);
	assert.equal(top.occurrences, 4);
	assert.equal(top.totalCount, 4);
	assert.equal(top.status, 'tracked');
	assert.equal(top.trackedIn, 'intake#226');
	assert.equal(top.fixToPrevent, 'Add static scan gate');

	const byId = Object.fromEntries(fg.groups.map((g) => [g.rootId, g]));
	assert.equal(byId['refuted-only'], undefined);
	assert.equal(byId['minor-lint'].status, 'open');
	assert.equal(byId['verified-root'].status, 'verified');
	assert.deepEqual(byId['verified-root'].builds, ['v2.6.0']);
	assert.equal(byId['__proto__'].status, 'open');
	assert.equal(byId['reopened-a'].status, 'regressed');
	assert.equal(byId['reopened-a'].repeatLabel, 'Repeat 2x');
	assert.equal(byId['reopened-b'].status, 'regressed');
	assert.deepEqual(byId['reopened-b'].builds, ['v2.5.5', 'v2.6.1']);
	assert.equal(byId['reopened-b'].repeatLabel, 'Repeat 2x');
	assert.equal(byId['intermediate-stay-verified'].status, 'verified');
	for (const g of fg.groups) {
		assert.ok(mod.DRIFT_STATUSES.includes(g.status), `unexpected status ${g.status}`);
		assert.notEqual(g.status, 'exploring');
		assert.notEqual(g.status, 'resolved');
	}

	const asks = [
		{ id: 'A-1', build: 'v2.5.4', ts: '2026-12-20T11:00:00Z', evRef: 'EVT-1', kind: 'correction', askSha256: sha256('ask1'), rootCause: 'missing guard check on push bound', guardTarget: 'app/sample-guard.mjs', rootId: 'push-bound-gap' },
		{ id: 'A-2', build: 'v2.6.0', ts: '2026-12-25T11:00:00Z', evRef: 'EVT-3', kind: 'correction', askSha256: sha256('ask2'), rootCause: 'repeated guard check on push bound', guardTarget: 'app/sample-guard.mjs', rootId: 'push-bound-gap', trackedIn: 'intake#226' },
		{ id: 'A-3', build: 'v2.5.4', ts: '2026-12-20T12:00:00Z', evRef: 'EVT-4', kind: 'correction', askSha256: sha256('ask3'), rootCause: 'unrelated ask one without a rootId field', guardTarget: 'push-bound-gap' },
		{ id: 'A-4', build: 'v2.6.0', ts: '2026-12-25T12:00:00Z', evRef: 'EVT-5', kind: 'correction', askSha256: sha256('ask4'), rootCause: 'unrelated ask two without a rootId field', guardTarget: 'push-bound-gap' },
	];
	const ag = mod.groupAsksRecurrence(asks);
	assert.equal(ag.groupCount, 3, '1 rootId group + 2 ungrouped asks');
	assert.equal(ag.recurringCount, 1, 'only rootId-backed group counts as recurring');
	assert.equal(ag.groups[0].groupKey, 'root:push-bound-gap');
	assert.equal(ag.groups[0].grouped, true);
	assert.equal(ag.groups[0].repeatLabel, 'Repeat 2x');
	assert.equal(ag.groups[0].seenInLabel, 'Seen in v2.5.4, v2.6.0');
	assert.equal(ag.groups[0].status, 'tracked');
	const ungrouped = ag.groups.filter((g) => !g.grouped);
	assert.equal(ungrouped.length, 2);
	for (const u of ungrouped) {
		assert.equal(u.rootId, null);
		assert.equal(u.repeatLabel, null);
		assert.ok(u.groupKey.startsWith('ask:'));
	}
	assert.equal(ag.byGuardTarget['app/sample-guard.mjs'], 2);

	const dupAsks = [
		{ id: 'A-dup-1', build: 'v2.6.0', ts: '2026-12-25T10:00:00Z', evRef: 'EVT-D1', kind: 'correction', askSha256: sha256('dup1'), rootCause: 'literal suffixed ask id placed first', guardTarget: 'app/guard.mjs' },
		{ id: 'A-dup', build: 'v2.6.0', ts: '2026-12-25T10:01:00Z', evRef: 'EVT-D2', kind: 'correction', askSha256: sha256('dup2'), rootCause: 'first base ask id without rootId', guardTarget: 'app/guard.mjs' },
		{ id: 'A-dup', build: 'v2.6.0', ts: '2026-12-25T10:02:00Z', evRef: 'EVT-D3', kind: 'correction', askSha256: sha256('dup3'), rootCause: 'second base ask id colliding with suffixed id', guardTarget: 'app/guard.mjs' },
	];
	const dupAg = mod.groupAsksRecurrence(dupAsks);
	assert.equal(new Set(dupAg.groups.map((g) => g.groupKey)).size, 3, 'duplicate ungrouped ask IDs produce 3 unique groupKeys');
});

// why: catches plain fixed recurrence masking, dropped verify recurrences, mixed build prefixes, key collisions, raw secret or host-path leakage in groupKey, or timezone tie-break drift
test('U2 handles plain fixed regressions, verify recurrences, mixed build prefixes, sanitized hashed groupKeys, and mixed timezone fallbacks in agreement with evaluateDriftClosure', () => {
	const longPrefix = 'root-' + 'a'.repeat(116);
	const longA = `${longPrefix}-one`;
	const longB = `${longPrefix}-two`;
	const glTok = ['glpat', '1234567890abcdefghij'].join('-');
	const secretRootId = `leak-${glTok}`;
	const hostRootPath = ['C:', 'Users', 'Alice', 'secret.txt'].join('\\');
	const hostRootId = `path-${hostRootPath}`;

	const findings = [
		{ id: 'F-p1-1', build: 'v2.6.0', ts: '2026-12-20T00:00:00Z', evRef: 'EVT-P1-1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'R-plain-fixed-regress', count: 1 },
		{ id: 'F-p1-2', build: 'v2.6.2', ts: '2026-12-22T00:00:00Z', evRef: 'EVT-P1-2', stage: 'sweep', severity: 'high', verdict: 'fixed', rootId: 'R-plain-fixed-regress', trackedIn: 'pr#226', verifiedInBuild: 'v2.6.2', count: 1 },
		{ id: 'F-p1-3', build: 'v2.6.3', ts: '2026-12-24T00:00:00Z', evRef: 'EVT-P1-3', stage: 'sweep', severity: 'high', verdict: 'fixed', rootId: 'R-plain-fixed-regress', count: 1 },
		{ id: 'F-v2-1', build: 'v2.6.0', ts: '2026-12-20T00:00:00Z', evRef: 'EVT-V2-1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'R-second-verify', count: 1 },
		{ id: 'F-v2-2', build: 'v2.6.2', ts: '2026-12-22T00:00:00Z', evRef: 'EVT-V2-2', stage: 'sweep', severity: 'high', verdict: 'fixed', rootId: 'R-second-verify', trackedIn: 'pr#227', verifiedInBuild: 'v2.6.2', count: 1 },
		{ id: 'F-v2-3', build: 'v2.6.4', ts: '2026-12-24T00:00:00Z', evRef: 'EVT-V2-3', stage: 'sweep', severity: 'high', verdict: 'fixed', rootId: 'R-second-verify', trackedIn: 'pr#228', verifiedInBuild: 'v2.6.4', count: 1 },
		{ id: 'F-mp-1', build: '2.6.0', ts: '2026-12-20T00:00:00Z', evRef: 'EVT-MP-1', stage: 'sweep', severity: 'medium', verdict: 'confirmed', rootId: 'R-mixed-prefix', count: 1 },
		{ id: 'F-mp-2', build: 'v2.6.0', ts: '2026-12-21T00:00:00Z', evRef: 'EVT-MP-2', stage: 'ci', severity: 'medium', verdict: 'confirmed', rootId: 'R-mixed-prefix', count: 1 },
		{ id: 'F-lk-1', build: 'v2.6.0', ts: '2026-12-20T00:00:00Z', evRef: 'EVT-LK-1', stage: 'sweep', severity: 'low', verdict: 'confirmed', rootId: longA, count: 1 },
		{ id: 'F-lk-2', build: 'v2.6.1', ts: '2026-12-21T00:00:00Z', evRef: 'EVT-LK-2', stage: 'sweep', severity: 'low', verdict: 'confirmed', rootId: longB, count: 1 },
		{ id: 'F-sec-1', build: 'v2.6.1', ts: '2026-12-21T01:00:00Z', evRef: 'EVT-SEC-1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: secretRootId, count: 1 },
		{ id: 'F-hp-1', build: 'v2.6.1', ts: '2026-12-21T01:05:00Z', evRef: 'EVT-HP-1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: hostRootId, count: 1 },
		{ id: 'F-tz-1', build: 'v2.6.0', ts: '2026-12-25T10:00:00+02:00', evRef: 'EVT-TZ-1', stage: 'sweep', severity: 'high', verdict: 'fixed', rootId: 'R-tz-regress', trackedIn: 'pr#229', verifiedInBuild: 'v2.6.0', count: 1 },
		{ id: 'F-tz-2', build: 'non-semver-later', ts: '2026-12-25T09:00:00Z', evRef: 'EVT-TZ-2', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'R-tz-regress', count: 1 },
		{ id: 'F-tz-3', build: 'v2.6.0', ts: '2026-12-25T10:00:00+02:00', evRef: 'EVT-TZ-3', stage: 'sweep', severity: 'high', verdict: 'fixed', rootId: 'R-tz-stay', trackedIn: 'pr#230', verifiedInBuild: 'v2.6.0', count: 1 },
		{ id: 'F-tz-4', build: 'non-semver-earlier', ts: '2026-12-25T07:00:00Z', evRef: 'EVT-TZ-4', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'R-tz-stay', count: 1 },
	];

	const asks = [
		{ id: 'A-p1-1', build: 'v2.6.0', ts: '2026-12-20T00:00:00Z', evRef: 'EVT-AP1-1', kind: 'correction', askSha256: sha256('ask-p1-1'), rootCause: 'missing guard check on push bound path', guardTarget: 'app/sample-guard.mjs', rootId: 'A-plain-fixed-regress' },
		{ id: 'A-p1-2', build: 'v2.6.2', ts: '2026-12-22T00:00:00Z', evRef: 'EVT-AP1-2', kind: 'correction', askSha256: sha256('ask-p1-2'), rootCause: 'verified guard check on push bound path', guardTarget: 'app/sample-guard.mjs', rootId: 'A-plain-fixed-regress', verdict: 'fixed', trackedIn: 'pr#226', verifiedInBuild: 'v2.6.2' },
		{ id: 'A-p1-3', build: 'v2.6.3', ts: '2026-12-24T00:00:00Z', evRef: 'EVT-AP1-3', kind: 'correction', askSha256: sha256('ask-p1-3'), rootCause: 'recurrence fixed same PR without verify', guardTarget: 'app/sample-guard.mjs', rootId: 'A-plain-fixed-regress', verdict: 'fixed' },
		{ id: 'A-sec-1', build: 'v2.6.1', ts: '2026-12-21T01:00:00Z', evRef: 'EVT-ASEC-1', kind: 'correction', askSha256: sha256('ask-sec-1'), rootCause: 'secret token appeared in rootId field', guardTarget: 'app/drift-sample.mjs', rootId: secretRootId },
	];

	const longKeyA = `root:${longA.slice(0, 120)}#${sha256(`root:${longA}`).slice(0, 8)}`;
	const longKeyB = `root:${longB.slice(0, 120)}#${sha256(`root:${longB}`).slice(0, 8)}`;
	const secretKey = `root:leak-[redacted]#${sha256(`root:${secretRootId}`).slice(0, 8)}`;
	const hostKey = `root:path-<path>#${sha256(`root:${hostRootId}`).slice(0, 8)}`;
	assert.notEqual(longKeyA, longKeyB);

	const fg = mod.groupFindingsRecurrence(findings);
	const byKey = new Map(fg.groups.map((g) => [g.groupKey, g]));

	assert.equal(byKey.get('root:R-plain-fixed-regress').status, 'regressed');
	assert.equal(byKey.get('root:R-plain-fixed-regress').occurrences, 2);
	assert.deepEqual(byKey.get('root:R-plain-fixed-regress').builds, ['v2.6.0', 'v2.6.3']);

	assert.equal(byKey.get('root:R-second-verify').status, 'verified');
	assert.equal(byKey.get('root:R-second-verify').verifiedInBuild, 'v2.6.4');
	assert.equal(byKey.get('root:R-second-verify').occurrences, 2);
	assert.deepEqual(byKey.get('root:R-second-verify').builds, ['v2.6.0', 'v2.6.4']);
	assert.equal(byKey.get('root:R-second-verify').repeatLabel, 'Repeat 2x');

	assert.equal(byKey.get('root:R-mixed-prefix').buildCount, 1);
	assert.equal(byKey.get('root:R-mixed-prefix').repeatLabel, null);
	assert.equal(byKey.get('root:R-mixed-prefix').occurrences, 2);

	assert.equal(byKey.has(longKeyA), true, 'longA keeps distinct sanitized groupKey with sha8');
	assert.equal(byKey.has(longKeyB), true, 'longB keeps distinct sanitized groupKey with sha8');
	assert.equal(byKey.has(`root:${longA}`), false, 'raw unsanitized >120-char key is not emitted');
	assert.equal(byKey.has(`root:${longB}`), false, 'raw unsanitized >120-char key is not emitted');
	assert.ok(byKey.get(longKeyA).displayRootId.length <= 120);
	assert.ok(byKey.get(longKeyB).displayRootId.length <= 120);

	assert.equal(byKey.has(secretKey), true, 'secret rootId emits redacted groupKey with sha8');
	assert.equal(byKey.get(secretKey).displayRootId, 'leak-[redacted]');
	assert.equal(byKey.get(secretKey).rootId, 'leak-[redacted]');
	assert.equal(byKey.has(hostKey), true, 'host path rootId emits redacted groupKey with sha8');
	assert.equal(byKey.get(hostKey).displayRootId, 'path-<path>');
	const fgJson = JSON.stringify(fg);
	assert.ok(!fgJson.includes(glTok), 'glpat token must not leak in groupKey or displayRootId');
	assert.ok(!fgJson.includes('Alice'), 'host path must not leak in groupKey or displayRootId');

	assert.equal(byKey.get('root:R-tz-regress').status, 'regressed');
	assert.equal(byKey.get('root:R-tz-stay').status, 'verified');

	const sumVals = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);
	assert.equal(sumVals(fg.byStage), fg.totalCount, 'findings byStage matches counted occurrences');
	assert.equal(sumVals(fg.bySeverity), fg.totalCount, 'findings bySeverity matches counted occurrences');

	const ag = mod.groupAsksRecurrence(asks);
	const aByKey = new Map(ag.groups.map((g) => [g.groupKey, g]));
	assert.equal(aByKey.get('root:A-plain-fixed-regress').status, 'regressed');
	assert.equal(aByKey.get('root:A-plain-fixed-regress').occurrences, 2);
	assert.equal(ag.totalCount, 3, 'closing verify row A-p1-2 excluded from totalCount');
	assert.equal(ag.byKind.correction, 3, 'closing verify row A-p1-2 excluded from byKind');
	assert.equal(ag.byGuardTarget['app/sample-guard.mjs'], 2, 'closing verify row A-p1-2 excluded from byGuardTarget');
	assert.equal(aByKey.has(secretKey), true, 'ask secret rootId emits redacted groupKey with sha8');
	assert.equal(aByKey.get(secretKey).displayRootId, 'leak-[redacted]');
	assert.ok(!JSON.stringify(ag).includes(glTok), 'glpat token must not leak in ask groupKey or displayRootId');

	// Agreement with direct evaluateDriftClosure export
	const toPublicKey = (k) => (
		k === `root:${longA}` ? longKeyA
			: k === `root:${longB}` ? longKeyB
				: k === `root:${secretRootId}` ? secretKey
					: k === `root:${hostRootId}` ? hostKey
						: k
	);
	const evalF = new Map(mod.evaluateDriftClosure(findings).map((g) => [toPublicKey(g.key), g]));
	assert.deepEqual([...byKey.keys()].sort(), [...evalF.keys()].sort());
	for (const [k, g2] of evalF.entries()) {
		const g3 = byKey.get(k);
		assert.equal(g3.status, g2.status, `finding status mismatch on ${k}`);
		assert.equal(g3.occurrences, g2.occurrences, `finding occurrences mismatch on ${k}`);
		assert.equal(g3.totalCount, g2.occurrences, `finding totalCount mismatch on ${k}`);
		assert.deepEqual(g3.builds, g2.seenInBuilds, `finding builds mismatch on ${k}`);
	}
});

// why: catches symlink/hardlink bypass, secret or spaced host-path leakage, traversal escape, torn tail crash, or 512 KiB oversize cap bypass on live logs
test('U2 guard-open and drift-observations scrub secrets and host paths, normalize logged paths, tolerate 30% corrupt lines + torn tail, enforce 512 KiB cap, and fail-closed on links', { windows: 'also' }, () => {
	const root = fs.realpathSync.native(makeTempDir('drift-sec-'));
	const aliasBase = fs.realpathSync.native(makeTempDir('drift-alias-'));
	const linkDir = makeTempDir('drift-link-');
	const outside = makeTempDir('drift-out-');
	const hardDir = makeTempDir('drift-hard-');
	const fileSymDir = makeTempDir('drift-filesym-');
	try {
		git(root, 'init', '-q', '-b', 'main');
		const common = path.join(root, '.git');
		const secretTok = ['sk', 'ant', '1234567890123456789012345'].join('-');
		const ghTok = ['ghp', '123456789012345678901234567890123456'].join('_');
		const glTok = ['glpat', '123456789012345678901234'].join('-');
		const hostSecretPath = ['C:', 'Users', 'Alice', 'secret.txt'].join('\\');
		const hostSpacedPath = ['C:', 'Users', 'John Doe', 'secret plans', 'notes.md'].join('\\');
		const hostNotesPath = ['C:', 'Users', 'Alice', 'private', 'notes.md'].join('\\');
		const docsUrl = 'https://github.com/x';

		// 30% SOP-slip mix: 7 valid rows + 3 corrupt/non-object lines + 1 unterminated trailing line.
		const guardLines = [
			JSON.stringify({ at: '2026-12-25T01:00:00Z', hook: 'edit-fence', cause: `blocked token ${secretTok} at ${hostSecretPath}`, file: 'tests/tmp/fixture.mjs', tool: 'Edit', wouldDeny: true }),
			'{corrupt json line',
			JSON.stringify({ at: '2026-12-25T01:01:00Z', hook: 'call-cap', cause: `Bearer ${ghTok}` }),
			'[]',
			JSON.stringify({ at: '2026-12-25T01:02:00Z', hook: 'edit-fence', cause: `gitlab leak ${glTok}`, wouldDeny: true }),
			'123',
			JSON.stringify({ at: '2026-12-25T01:03:00Z', hook: 'path-guard', cause: `blocked at ${hostSpacedPath}; see ${docsUrl}`, file: hostSpacedPath }),
			JSON.stringify({ at: '2026-12-25T01:04:00Z', hook: 'agent-model', cause: `lead review ${docsUrl}` }),
			JSON.stringify({ at: '2026-12-25T01:05:00Z', hook: 'edit-fence', cause: 'unparsable' }),
			JSON.stringify({ at: '2026-12-25T01:06:00Z', hook: 'lock-guard', cause: 'not locked' }),
		].join('\n') + '\n{"at":"unterminated-mid-flush"';
		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), guardLines, 'utf8');

		const gRes = mod.readGuardOpenLog(common);
		assert.equal(gRes.totalRows, 7);
		assert.equal(gRes.skippedLines, 3);
		assert.equal(gRes.truncated, false);
		assert.equal(gRes.symlinkBlocked, false);
		assert.equal(gRes.readError, null);
		assert.equal(gRes.byHook['edit-fence'], 3);
		assert.equal(gRes.recent[0].hook, 'lock-guard', 'recent is newest-first');
		const gJson = JSON.stringify(gRes);
		assert.ok(!gJson.includes(secretTok), 'anthropic secret leaked from kit-guard-open.log');
		assert.ok(!gJson.includes(ghTok), 'github token leaked from kit-guard-open.log');
		assert.ok(!gJson.includes(glTok), 'gitlab glpat token leaked from kit-guard-open.log');
		assert.ok(!gJson.includes('Alice'), 'host path leaked from kit-guard-open.log');
		assert.ok(!gJson.includes('John'), 'spaced host path leaked first segment');
		assert.ok(!gJson.includes('Doe'), 'spaced host path leaked after space');
		assert.ok(!gJson.includes('secret plans'), 'spaced host path leaked folder name');
		assert.ok(!gJson.includes('notes.md'), 'spaced host path leaked basename');
		assert.ok(gJson.includes('[redacted]'));
		assert.ok(gJson.includes('<path>'));
		const spacedRow = gRes.recent.find((r) => r.hook === 'path-guard');
		assert.equal(spacedRow.file, '<path>', 'path-only field starting with host path is redacted whole');
		assert.equal(spacedRow.cause, `blocked at <path>; see ${docsUrl}`, 'spaced host path redacted without corrupting URL');
		const urlRow = gRes.recent.find((r) => r.hook === 'agent-model');
		assert.equal(urlRow.cause, `lead review ${docsUrl}`, 'https URL is preserved');
		const relFileRow = gRes.recent.find((r) => r.file === 'tests/tmp/fixture.mjs');
		assert.ok(relFileRow, 'repo-relative tests/tmp/fixture.mjs is preserved');

		// Drift observations with repo-internal paths, self-root, symlink alias parent, outside host path, traversal escape, and corrupt line.
		const rootAlias = path.join(aliasBase, 'repo-link');
		fs.symlinkSync(root, rootAlias, 'junction');
		const insideAbs = path.join(root, 'app', 'sample-mod.mjs');
		const insideViaAlias = path.join(rootAlias, 'app', 'detail-mod.mjs');
		const insideTmpRel = path.join(root, 'tests', 'tmp', 'fixture.mjs');
		const insideHomeRel = path.join(root, 'src', 'home', 'index.js');
		const insideRootRel = path.join(root, 'app', 'root', 'check.mjs');
		const obsLines = [
			JSON.stringify({ at: '2026-12-25T02:00:00Z', mode: 'observe', path: insideAbs, staleSha: true, dupRead: false, rotate: false }),
			JSON.stringify({ at: '2026-12-25T02:00:10Z', mode: 'observe', path: insideTmpRel, staleSha: false, dupRead: false, rotate: false }),
			JSON.stringify({ at: '2026-12-25T02:00:15Z', mode: 'observe', path: insideHomeRel, staleSha: false, dupRead: false, rotate: false }),
			JSON.stringify({ at: '2026-12-25T02:00:20Z', mode: 'observe', path: insideRootRel, staleSha: false, dupRead: false, rotate: false }),
			JSON.stringify({ at: '2026-12-25T02:00:25Z', mode: 'observe', path: root, staleSha: false, dupRead: false, rotate: false }),
			JSON.stringify({ at: '2026-12-25T02:00:30Z', mode: 'observe', path: insideViaAlias, staleSha: false, dupRead: false, rotate: false }),
			'{broken',
			JSON.stringify({ at: '2026-12-25T02:01:00Z', mode: 'observe', path: hostNotesPath, staleSha: false, dupRead: true, rotate: true }),
			JSON.stringify({ at: '2026-12-25T02:02:00Z', mode: 'observe', path: '../../outside-secret.txt', staleSha: false, dupRead: true, rotate: false }),
		].join('\n') + '\n';
		fs.writeFileSync(path.join(common, 'kit-drift-observations.jsonl'), obsLines, 'utf8');

		const oRes = mod.readDriftObservationsDetail(common, { root });
		assert.equal(oRes.totalRows, 8);
		assert.equal(oRes.skippedLines, 1);
		assert.equal(oRes.truncated, false);
		assert.equal(oRes.symlinkBlocked, false);
		assert.deepEqual(oRes.counts, { staleSha: 1, dupRead: 2, rotate: 1 });
		assert.equal(oRes.recent[0].path, '[outside-repo]/outside-secret.txt');
		assert.equal(oRes.recent[1].path, '[outside-repo]/notes.md');
		assert.equal(oRes.recent[2].path, 'app/detail-mod.mjs');
		assert.equal(oRes.recent[3].path, '.');
		assert.equal(oRes.recent[4].path, ['app', 'root', 'check.mjs'].join('/'));
		assert.equal(oRes.recent[5].path, ['src', 'home', 'index.js'].join('/'));
		assert.equal(oRes.recent[6].path, ['tests', 'tmp', 'fixture.mjs'].join('/'));
		assert.equal(oRes.recent[7].path, 'app/sample-mod.mjs');

		const oNoRoot = mod.readDriftObservationsDetail(common);
		assert.equal(oNoRoot.recent[0].path, '[outside-repo]/outside-secret.txt');

		// Direct normalizeLoggedPath checks
		assert.equal(mod.normalizeLoggedPath(root, root), '.');
		assert.equal(mod.normalizeLoggedPath('../../escape.txt', null), '[outside-repo]/escape.txt');
		assert.equal(mod.normalizeLoggedPath(`../../${secretTok}.txt`, root), '[outside-repo]/[redacted].txt');
		assert.equal(mod.normalizeLoggedPath('', root), '(unknown)');

		// Oversize refusal via safe-read.mjs canonical 512 KiB cap (and custom smaller maxBytes).
		const bigLine = JSON.stringify({ at: '2026-12-25T03:00:00Z', hook: 'big', cause: 'x'.repeat(200) }) + '\n';
		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), bigLine.repeat(10), 'utf8');
		const smallCap = mod.readGuardOpenLog(common, { maxBytes: 512 });
		assert.equal(smallCap.truncated, true);
		assert.equal(smallCap.totalRows, 0);
		assert.equal(smallCap.symlinkBlocked, false);
		assert.equal(smallCap.readError, 'FILE_OVERSIZE');

		// File exceeding canonical 512 KiB cap is refused even if caller asks for a larger maxBytes.
		const overLine = JSON.stringify({ at: '2026-12-25T03:05:00Z', mode: 'observe', path: 'app/a.mjs', pad: 'z'.repeat(1000) }) + '\n';
		const overCount = Math.ceil((CANONICAL_CAP + 4096) / Buffer.byteLength(overLine, 'utf8'));
		fs.writeFileSync(path.join(common, 'kit-drift-observations.jsonl'), overLine.repeat(overCount), 'utf8');
		const overRes = mod.readDriftObservationsDetail(common, { root, maxBytes: CANONICAL_CAP * 2 });
		assert.equal(overRes.truncated, true);
		assert.equal(overRes.totalRows, 0);
		assert.equal(overRes.symlinkBlocked, false);
		assert.equal(overRes.readError, 'FILE_OVERSIZE');

		// Symlink/junction at kit-guard-open.log is refused fail-closed.
		fs.symlinkSync(outside, path.join(linkDir, 'kit-guard-open.log'), 'junction');
		const blocked = mod.readGuardOpenLog(linkDir);
		assert.equal(blocked.symlinkBlocked, true);
		assert.equal(blocked.totalRows, 0);

		// Hardlink (nlink > 1) and file symlink (when platform permits) refused fail-closed.
		const fileTarget = path.join(outside, 'secret.log');
		fs.writeFileSync(fileTarget, JSON.stringify({ at: '2026-12-25T04:00:00Z', hook: 'leak', cause: 'outside' }) + '\n', 'utf8');
		fs.linkSync(fileTarget, path.join(hardDir, 'kit-guard-open.log'));
		const hardBlocked = mod.readGuardOpenLog(hardDir);
		assert.equal(hardBlocked.symlinkBlocked, true);
		assert.equal(hardBlocked.totalRows, 0);

		let madeFileSym = false;
		try {
			fs.symlinkSync(fileTarget, path.join(fileSymDir, 'kit-guard-open.log'), 'file');
			madeFileSym = true;
		} catch (e) {
			if (!e || (e.code !== 'EPERM' && e.code !== 'EACCES')) throw e;
		}
		if (madeFileSym) {
			const fileSymBlocked = mod.readGuardOpenLog(fileSymDir);
			assert.equal(fileSymBlocked.symlinkBlocked, true);
			assert.equal(fileSymBlocked.totalRows, 0);
		}
	} finally {
		rmSafe(root);
		rmSafe(aliasBase);
		rmSafe(linkDir);
		rmSafe(outside);
		rmSafe(hardDir);
		rmSafe(fileSymDir);
	}
});

// why: catches deterministic O(N log N) grouping dropping rows or miscounting groups on 2,000 ledger entries
test('U2 deterministic O(N log N) recurrence index groups 2,000 ledger rows with exact counts and ordering', () => {
	const rows = Array.from({ length: 2000 }, (_, i) => ({
		id: `F-${i}`,
		build: `v2.6.${Math.floor(i / 40) % 5}`,
		ts: `2026-12-25T10:${String(i % 60).padStart(2, '0')}:00Z`,
		evRef: 'EVT-9',
		stage: 'sweep',
		severity: 'medium',
		verdict: 'confirmed',
		rootId: `root-${String(i % 40).padStart(2, '0')}`,
		count: 1,
	}));
	const out = mod.groupFindingsRecurrence(rows);
	assert.equal(out.totalRows, 2000);
	assert.equal(out.totalCount, 2000);
	assert.equal(out.groupCount, 40);
	assert.equal(out.recurringCount, 40);
	assert.equal(out.groups[0].rootId, 'root-00');
	assert.equal(out.groups[0].repeatLabel, 'Repeat 5x');
	assert.equal(out.groups[0].totalCount, 50);
});

// why: catches standalone CLI failing to emit valid JSON, following symlinked/hardlinked/oversized ledgers, leaking forbidden telemetry, or creating persistence files
test('U2 standalone CLI emits valid driftDetail JSON, enforces 512 KiB and link fail-closed on ledgers, ignores forbidden telemetry, and writes nothing', { windows: 'also' }, () => {
	const root = fs.realpathSync.native(makeTempDir('drift-cli-'));
	const outside = fs.realpathSync.native(makeTempDir('drift-ledg-out-'));
	const symRepo = fs.realpathSync.native(makeTempDir('drift-ledg-sym-'));
	const hardRepo = fs.realpathSync.native(makeTempDir('drift-ledg-hard-'));
	const overRepo = fs.realpathSync.native(makeTempDir('drift-ledg-over-'));
	try {
		git(root, 'init', '-q', '-b', 'main');
		writeParts(root, ['docs', 'ledger', 'findings.jsonl'], jsonl([
			{ id: 'F-1', build: 'v2.5.4', ts: '2026-12-20T10:00:00Z', evRef: 'EVT-1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'repeat-bug', guardTarget: 'app/sample-check.mjs', count: 1 },
			{ id: 'F-2', build: 'v2.5.5', ts: '2026-12-22T10:00:00Z', evRef: 'EVT-2', stage: 'ci', severity: 'high', verdict: 'confirmed', rootId: 'repeat-bug', guardTarget: 'app/sample-check.mjs', count: 2 },
			{ id: 'F-3', build: 'v2.6.0', ts: '2026-12-25T10:00:00Z', evRef: 'EVT-3', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'repeat-bug', guardTarget: 'app/sample-check.mjs', count: 1 },
		]));
		writeParts(root, ['docs', 'ledger', 'asks.jsonl'], jsonl([
			{ id: 'A-1', build: 'v2.5.5', ts: '2026-12-22T11:00:00Z', evRef: 'EVT-2', kind: 'correction', askSha256: sha256('ask-a'), rootCause: 'missing guard check on push bound', guardTarget: 'app/sample-guard.mjs' },
		]));
		writeParts(root, ['.git', 'kit-guard-open.log'], jsonl([
			{ at: '2026-12-25T10:00:00Z', hook: 'edit-fence', cause: 'lead-ro-shadow', wouldDeny: true },
		]));
		writeParts(root, ['.git', 'kit-drift-observations.jsonl'], jsonl([
			{ at: '2026-12-25T10:01:00Z', mode: 'observe', path: path.join(root, 'app', 'sample-mod.mjs'), staleSha: true, dupRead: false, rotate: false },
		]));
		writeParts(root, ['.git', 'triage-spans.jsonl'], jsonl([{ at: '2026-12-25T10:02:00Z', mark: 'FORBIDDEN_SHADOW_LEAK' }]));

		const r = spawnSync(process.execPath, [DRIFT_DETAIL, '--root', root, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
		assert.equal(r.status, 0, `drift-detail CLI failed: ${r.stderr}`);
		assert.ok(!r.stdout.includes('FORBIDDEN_SHADOW_LEAK'), 'forbidden shadow telemetry leaked into drift-detail output');
		assert.ok(!r.stdout.includes('"exploring"'), 'fake exploring state leaked into drift-detail output');
		const snap = JSON.parse(r.stdout);
		assert.equal(snap.schemaVersion, 1);
		assert.equal(snap.guardOpen.totalRows, 1);
		assert.equal(snap.driftObservations.counts.staleSha, 1);
		assert.equal(snap.findings.recurringCount, 1);
		assert.equal(snap.findings.ledgerErrors, 0);
		assert.equal(snap.findings.groups[0].repeatLabel, 'Repeat 3x');
		assert.equal(snap.findings.groups[0].seenInLabel, 'Seen in v2.5.4, v2.5.5, v2.6.0');
		assert.equal(snap.asks.recurringCount, 0, 'ask without rootId is not counted as recurring');
		assert.equal(snap.asks.ledgerErrors, 0);
		assert.equal(snap.asks.groups[0].repeatLabel, null);
		assert.deepEqual(snap.ledgerErrors, { findings: 0, asks: 0 });
		// NG #265: zero persistence files written
		assert.equal(fs.existsSync(path.join(root, '.kit', 'drift-index.json')), false);

		// Auto-loading via buildDriftDetail({ root }) matches CLI output
		const autoSnap = mod.buildDriftDetail({ root });
		assert.equal(autoSnap.findings.recurringCount, 1);
		assert.equal(autoSnap.asks.groupCount, 1);
		assert.equal(autoSnap.guardOpen.totalRows, 1);

		// Refused ledger rows surface in ledgerErrors instead of silently disappearing
		fs.appendFileSync(path.join(root, 'docs', 'ledger', 'findings.jsonl'), '{"id":"F-bad","verdict":"bogus"}\n');
		fs.appendFileSync(path.join(root, 'docs', 'ledger', 'asks.jsonl'), '{corrupt ask json\n');
		const rErr = spawnSync(process.execPath, [DRIFT_DETAIL, '--root', root, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
		assert.equal(rErr.status, 0, `drift-detail CLI with refused rows failed: ${rErr.stderr}`);
		const snapErr = JSON.parse(rErr.stdout);
		assert.equal(snapErr.findings.recurringCount, 1, 'clean rows still grouped');
		assert.ok(snapErr.findings.ledgerErrors >= 1, 'findings refused row surfaced');
		assert.ok(snapErr.asks.ledgerErrors >= 1, 'asks refused row surfaced');
		assert.equal(snapErr.ledgerErrors.findings, snapErr.findings.ledgerErrors);
		assert.equal(snapErr.ledgerErrors.asks, snapErr.asks.ledgerErrors);

		// Symlinked/junctioned ledger dir pointing outside root refused fail-closed
		const outsideRow = { id: 'F-out-1', build: 'v2.6.0', ts: '2026-12-25T10:00:00Z', evRef: 'EVT-OUT', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'OUTSIDE_LEDGER_LEAK', count: 1 };
		fs.writeFileSync(path.join(outside, 'findings.jsonl'), jsonl([outsideRow]), 'utf8');
		fs.writeFileSync(path.join(outside, 'asks.jsonl'), jsonl([
			{ id: 'A-out-1', build: 'v2.6.0', ts: '2026-12-25T10:00:00Z', evRef: 'EVT-OUT', kind: 'correction', askSha256: sha256('out-ask'), rootCause: 'outside ask symlink should never be read', guardTarget: 'app/guard.mjs', rootId: 'OUTSIDE_ASK_LEAK' },
		]), 'utf8');

		git(symRepo, 'init', '-q', '-b', 'main');
		fs.mkdirSync(path.join(symRepo, 'docs'), { recursive: true });
		fs.symlinkSync(outside, path.join(symRepo, 'docs', 'ledger'), 'junction');
		const rSym = spawnSync(process.execPath, [DRIFT_DETAIL, '--root', symRepo, '--json'], { cwd: symRepo, encoding: 'utf8', windowsHide: true });
		assert.equal(rSym.status, 0, `CLI on symlinked ledger dir failed: ${rSym.stderr}`);
		assert.ok(!rSym.stdout.includes('OUTSIDE_LEDGER_LEAK'));
		assert.ok(!rSym.stdout.includes('OUTSIDE_ASK_LEAK'));
		const snapSym = JSON.parse(rSym.stdout);
		assert.equal(snapSym.findings.groupCount, 0);
		assert.equal(snapSym.asks.groupCount, 0);
		assert.ok(snapSym.findings.ledgerErrors >= 1);
		assert.ok(snapSym.asks.ledgerErrors >= 1);

		// Hardlinked ledger file (nlink > 1) and file symlink (when platform permits) refused fail-closed
		git(hardRepo, 'init', '-q', '-b', 'main');
		fs.mkdirSync(path.join(hardRepo, 'docs', 'ledger'), { recursive: true });
		fs.linkSync(path.join(outside, 'findings.jsonl'), path.join(hardRepo, 'docs', 'ledger', 'findings.jsonl'));
		let madeAskSym = false;
		try {
			fs.symlinkSync(path.join(outside, 'asks.jsonl'), path.join(hardRepo, 'docs', 'ledger', 'asks.jsonl'), 'file');
			madeAskSym = true;
		} catch (e) {
			if (!e || (e.code !== 'EPERM' && e.code !== 'EACCES')) throw e;
		}
		const rHard = spawnSync(process.execPath, [DRIFT_DETAIL, '--root', hardRepo, '--json'], { cwd: hardRepo, encoding: 'utf8', windowsHide: true });
		assert.equal(rHard.status, 0, `CLI on hardlinked ledger failed: ${rHard.stderr}`);
		assert.ok(!rHard.stdout.includes('OUTSIDE_LEDGER_LEAK'));
		const snapHard = JSON.parse(rHard.stdout);
		assert.equal(snapHard.findings.groupCount, 0);
		assert.ok(snapHard.findings.ledgerErrors >= 1);
		if (madeAskSym) {
			assert.ok(!rHard.stdout.includes('OUTSIDE_ASK_LEAK'));
			assert.equal(snapHard.asks.groupCount, 0);
			assert.ok(snapHard.asks.ledgerErrors >= 1);
		}

		// Bounded 512 KiB canonical cap refusal in readLedgerSafe (small custom cap + >512 KiB file)
		const capRes = mod.readLedgerSafe(root, 'findings', 16);
		assert.deepEqual(capRes, { rows: [], ledgerErrors: 1 }, 'oversized ledger refused with ledgerErrors: 1');

		git(overRepo, 'init', '-q', '-b', 'main');
		const validRow = JSON.stringify({ id: 'F-big', build: 'v2.6.0', ts: '2026-12-25T10:00:00Z', evRef: 'EVT-BIG', stage: 'sweep', severity: 'low', verdict: 'confirmed', rootId: 'big-ledger-root', count: 1 }) + '\n';
		const needRows = Math.ceil((CANONICAL_CAP + 4096) / Buffer.byteLength(validRow, 'utf8'));
		writeParts(overRepo, ['docs', 'ledger', 'findings.jsonl'], validRow.repeat(needRows));
		const overLedgerRes = mod.readLedgerSafe(overRepo, 'findings', CANONICAL_CAP * 2);
		assert.deepEqual(overLedgerRes, { rows: [], ledgerErrors: 1 }, 'ledger over canonical 512 KiB cap is refused even with larger requested cap');
	} finally {
		rmSafe(root);
		rmSafe(outside);
		rmSafe(symRepo);
		rmSafe(hardRepo);
		rmSafe(overRepo);
	}
});
