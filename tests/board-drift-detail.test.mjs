// Unit U2 (v2.6.6, #226-C3 DRIFT-BOARD): static-import unit tests for user/kit-tools/drift-detail.mjs.
// Pure ASCII, static ES imports only, zero CRITICAL imports, zero classifier-trap strings.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as mod from '../user/kit-tools/drift-detail.mjs';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRIFT_DETAIL = path.join(SRC, 'user', 'kit-tools', 'drift-detail.mjs');
const CANONICAL_CAP = 512 * 1024;

function makeTempDir(prefix) {
	return kitTemp.makeTemp(prefix);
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
		assert.equal(d.findings.truncated, false);
		assert.equal(d.findings.symlinkBlocked, false);
		assert.equal(d.findings.readError, null);
		assert.equal(d.asks.groupCount, 0);
		assert.equal(d.asks.ledgerErrors, 0);
		assert.equal(d.asks.truncated, false);
		assert.equal(d.asks.symlinkBlocked, false);
		assert.equal(d.asks.readError, null);
		assert.deepEqual(d.ledgerErrors, { findings: 0, asks: 0 });
		assert.ok(!JSON.stringify(d).includes('"exploring"'));
		assert.equal(mod.MAX_LOG_BYTES, CANONICAL_CAP);
		assert.equal(mod.MAX_LEDGER_BYTES, CANONICAL_CAP);
		assert.equal(Object.isFrozen(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR), true);
		assert.equal(Object.isFrozen(mod.DRIFT_DETAIL_ROLLBACK_CONFIG), true);
		assert.equal(mod.DRIFT_DETAIL_ROLLBACK_CONFIG.rollbackLatchPath, null);
		assert.equal(mod.DRIFT_DETAIL_STREAM_DESCRIPTOR.rollbackLatchPath, null);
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
	assert.equal(dupAg.totalCount, 3, 'duplicate ungrouped ask IDs preserve exact totalCount');
	for (const g of dupAg.groups) {
		assert.equal(g.occurrences, 1, `ungrouped ask ${g.groupKey} has occurrences === 1`);
	}
	assert.deepEqual(
		dupAg.groups.map((g) => [g.groupKey, g.rootCause]),
		[
			['ask:A-dup', 'first base ask id without rootId'],
			['ask:A-dup-1', 'literal suffixed ask id placed first'],
			['ask:A-dup-2', 'second base ask id colliding with suffixed id'],
		],
	);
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
		{ id: 'A-vr-1', build: 'v2.6.0', ts: '2026-12-20T02:00:00Z', evRef: 'EVT-AVR-1', kind: 'ruling', askSha256: sha256('ask-vr-1'), rootCause: 'initial ask before verified closure', guardTarget: 'app/vr-guard.mjs', rootId: 'A-verify-then-recur' },
		{ id: 'A-vr-2', build: 'v2.6.1', ts: '2026-12-21T02:00:00Z', evRef: 'EVT-AVR-2', kind: 'ruling', askSha256: sha256('ask-vr-2'), rootCause: 'verified ask closure in build v2.6.1', guardTarget: 'app/vr-guard.mjs', rootId: 'A-verify-then-recur', verdict: 'fixed', trackedIn: 'pr#231', verifiedInBuild: 'v2.6.1' },
		{ id: 'A-vr-3', build: 'v2.6.3', ts: '2026-12-24T02:00:00Z', evRef: 'EVT-AVR-3', kind: 'ruling', askSha256: sha256('ask-vr-3'), rootCause: 'confirmed ask recurrence after verify', guardTarget: 'app/vr-guard.mjs', rootId: 'A-verify-then-recur' },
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
	assert.equal(aByKey.get('root:A-verify-then-recur').status, 'regressed');
	assert.equal(aByKey.get('root:A-verify-then-recur').occurrences, 2);
	assert.deepEqual(aByKey.get('root:A-verify-then-recur').builds, ['v2.6.0', 'v2.6.3']);
	assert.equal(ag.totalCount, 5, 'closing verify rows A-p1-2 and A-vr-2 excluded from totalCount');
	assert.equal(ag.byKind.correction, 3, 'closing verify row A-p1-2 excluded from byKind');
	assert.equal(ag.byKind.ruling, 2, 'closing verify row A-vr-2 excluded from byKind');
	assert.equal(ag.byGuardTarget['app/sample-guard.mjs'], 2, 'closing verify row A-p1-2 excluded from byGuardTarget');
	assert.equal(ag.byGuardTarget['app/vr-guard.mjs'], 2, 'closing verify row A-vr-2 excluded from byGuardTarget');
	assert.equal(aByKey.has(secretKey), true, 'ask secret rootId emits redacted groupKey with sha8');
	assert.equal(aByKey.get(secretKey).displayRootId, 'leak-[redacted]');
	assert.ok(!JSON.stringify(ag).includes(glTok), 'glpat token must not leak in ask groupKey or displayRootId');

	// Agreement with direct evaluateDriftClosure export (findings and rootId-bearing asks)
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
	const evalA = new Map(mod.evaluateDriftClosure(asks).map((g) => [toPublicKey(g.key), g]));
	assert.deepEqual([...aByKey.keys()].sort(), [...evalA.keys()].sort());
	for (const [k, g2] of evalA.entries()) {
		const g3 = aByKey.get(k);
		assert.equal(g3.status, g2.status, `ask status mismatch on ${k}`);
		assert.equal(g3.occurrences, g2.occurrences, `ask occurrences mismatch on ${k}`);
		assert.equal(g3.totalCount, g2.occurrences, `ask totalCount mismatch on ${k}`);
		assert.deepEqual(g3.builds, g2.seenInBuilds, `ask builds mismatch on ${k}`);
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
		assert.equal(gRes.truncated, true);
		assert.equal(gRes.symlinkBlocked, false);
		assert.equal(gRes.readError, null);
		assert.equal(gRes.byHook['edit-fence'], 3);
		assert.equal(gRes.recent[0].hook, 'lock-guard', 'recent is newest-first');
		// Clean newline-terminated log (without torn tail) reports truncated: false and exact 3 skippedLines.
		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), `${guardLines.slice(0, guardLines.lastIndexOf('\n') + 1)}`, 'utf8');
		const gClean = mod.readGuardOpenLog(common);
		assert.equal(gClean.totalRows, 7);
		assert.equal(gClean.skippedLines, 3);
		assert.equal(gClean.truncated, false);
		assert.equal(gClean.readError, null);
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
		assert.equal(oRes.recent[2].path, '[outside-repo]/detail-mod.mjs');
		assert.equal(oRes.recent[3].path, '.');
		assert.equal(oRes.recent[4].path, ['app', 'root', 'check.mjs'].join('/'));
		assert.equal(oRes.recent[5].path, ['src', 'home', 'index.js'].join('/'));
		assert.equal(oRes.recent[6].path, ['tests', 'tmp', 'fixture.mjs'].join('/'));
		assert.equal(oRes.recent[7].path, 'app/sample-mod.mjs');

		// When the symlink alias itself is passed as root, it is canonicalized ONCE up front without per-row fs calls.
		const oViaAlias = mod.readDriftObservationsDetail(common, { root: rootAlias });
		assert.equal(oViaAlias.recent[2].path, 'app/detail-mod.mjs');
		assert.equal(oViaAlias.recent[7].path, 'app/sample-mod.mjs');

		const oNoRoot = mod.readDriftObservationsDetail(common);
		assert.equal(oNoRoot.recent[0].path, '[outside-repo]/outside-secret.txt');

		// Direct normalizeLoggedPath checks
		assert.equal(mod.normalizeLoggedPath(root, root), '.');
		assert.equal(mod.normalizeLoggedPath('../../escape.txt', null), '[outside-repo]/escape.txt');
		assert.equal(mod.normalizeLoggedPath(`../../${secretTok}.txt`, root), '[outside-repo]/[redacted].txt');
		assert.equal(mod.normalizeLoggedPath('', root), '(unknown)');

		// Tail-on-oversize via live-snapshot readSafeJsonl (custom smaller maxBytes and canonical 512 KiB cap).
		const bigLine = JSON.stringify({ at: '2026-12-25T03:00:00Z', hook: 'big', cause: 'x'.repeat(200) }) + '\n';
		const bigTail = JSON.stringify({ at: '2026-12-25T03:00:59Z', hook: 'big-tail', cause: 'latest' }) + '\n';
		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), bigLine.repeat(10) + bigTail, 'utf8');
		const smallCap = mod.readGuardOpenLog(common, { maxBytes: 512 });
		assert.equal(smallCap.truncated, true);
		assert.equal(smallCap.symlinkBlocked, false);
		assert.equal(smallCap.readError, null);
		assert.ok(smallCap.bytes <= 512, 'smallCap bytes bounded by maxBytes');
		assert.equal(smallCap.totalRows, 2);
		assert.equal(smallCap.recent[0].hook, 'big-tail');

		// File exceeding canonical 512 KiB cap reads at most 512 KiB tail even if caller asks for a larger maxBytes.
		const overLine = JSON.stringify({ at: '2026-12-25T03:05:00Z', mode: 'observe', path: 'app/a.mjs', pad: 'z'.repeat(1000) }) + '\n';
		const overTail = JSON.stringify({ at: '2026-12-25T03:05:59Z', mode: 'observe', path: 'app/tail.mjs', staleSha: true }) + '\n';
		const overCount = Math.ceil((CANONICAL_CAP + 4096) / Buffer.byteLength(overLine, 'utf8'));
		fs.writeFileSync(path.join(common, 'kit-drift-observations.jsonl'), overLine.repeat(overCount) + overTail, 'utf8');
		const overRes = mod.readDriftObservationsDetail(common, { root, maxBytes: CANONICAL_CAP * 2 });
		assert.equal(overRes.truncated, true);
		assert.equal(overRes.symlinkBlocked, false);
		assert.equal(overRes.readError, null);
		assert.ok(overRes.bytes <= CANONICAL_CAP, 'overRes bytes bounded by canonical 512 KiB cap');
		assert.ok(overRes.totalRows > 0, 'tail rows preserved on oversize drift observations');
		assert.equal(overRes.recent[0].path, 'app/tail.mjs');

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
		let fileSymSkipCode = null;
		try {
			fs.symlinkSync(fileTarget, path.join(fileSymDir, 'kit-guard-open.log'), 'file');
			madeFileSym = true;
		} catch (e) {
			if (!e || (e.code !== 'EPERM' && e.code !== 'EACCES')) throw e;
			fileSymSkipCode = e.code;
		}
		if (madeFileSym) {
			const fileSymBlocked = mod.readGuardOpenLog(fileSymDir);
			assert.equal(fileSymBlocked.symlinkBlocked, true);
			assert.equal(fileSymBlocked.totalRows, 0);
		} else {
			// Explicitly record privilege-gated Windows file-symlink skip (junction + hardlink above ran unconditionally).
			assert.ok(fileSymSkipCode === 'EPERM' || fileSymSkipCode === 'EACCES');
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
	// Vary distinct build counts (1..5), per-root row counts (with ties exercising groupKey asc), and timestamps totaling 2,000 rows.
	// Sum(r=0..19: 40 + r%10) = 890; Sum(r=20..39: 51 + r%10) = 1110; total = 2000.
	const rootSpecs = Array.from({ length: 40 }, (_, r) => ({
		rootId: `root-${String(r).padStart(2, '0')}`,
		buildCount: (r % 5) + 1,
		rowCount: (r < 20 ? 40 : 51) + (r % 10),
	}));
	const rows = [];
	let seq = 0;
	for (const spec of rootSpecs) {
		for (let j = 0; j < spec.rowCount; j += 1) {
			const bIdx = j % spec.buildCount;
			const day = 10 + (seq % 15);
			const hour = String(seq % 24).padStart(2, '0');
			const min = String((seq * 7) % 60).padStart(2, '0');
			rows.push({
				id: `F-${seq}`,
				build: `v2.6.${bIdx}`,
				ts: `2026-12-${day}T${hour}:${min}:00Z`,
				evRef: 'EVT-9',
				stage: 'sweep',
				severity: 'medium',
				verdict: 'confirmed',
				rootId: spec.rootId,
				count: 1,
			});
			seq += 1;
		}
	}
	assert.equal(rows.length, 2000);
	const expectedOrder = [...rootSpecs]
		.sort((a, b) => (b.buildCount - a.buildCount) || (b.rowCount - a.rowCount) || (`root:${a.rootId}`).localeCompare(`root:${b.rootId}`))
		.map((s) => s.rootId);

	const out = mod.groupFindingsRecurrence(rows);
	assert.equal(out.totalRows, 2000);
	assert.equal(out.totalCount, 2000);
	assert.equal(out.groupCount, 40);
	assert.equal(out.recurringCount, 32);
	assert.deepEqual(out.groups.map((g) => g.rootId), expectedOrder);
	assert.equal(out.groups[0].rootId, 'root-29');
	assert.equal(out.groups[1].rootId, 'root-39');
	assert.equal(out.groups[0].repeatLabel, 'Repeat 5x');
	assert.equal(out.groups[0].totalCount, 60);
});

// why: catches standalone CLI failing to emit valid JSON, following symlinked/hardlinked/oversized ledgers, leaking forbidden telemetry, or creating persistence files
test('U2 standalone CLI emits valid driftDetail JSON, enforces 512 KiB and link fail-closed on ledgers, ignores forbidden telemetry, and writes nothing', { windows: 'also' }, () => {
	const root = fs.realpathSync.native(makeTempDir('drift-cli-'));
	const outside = fs.realpathSync.native(makeTempDir('drift-ledg-out-'));
	const symRepo = fs.realpathSync.native(makeTempDir('drift-ledg-sym-'));
	const hardRepo = fs.realpathSync.native(makeTempDir('drift-ledg-hard-'));
	const overRepo = fs.realpathSync.native(makeTempDir('drift-ledg-over-'));
	const fakeHome = fs.realpathSync.native(makeTempDir('drift-home-'));
	const cliEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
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

		const r = spawnSync(process.execPath, [DRIFT_DETAIL, '--root', root, '--json'], { cwd: root, env: cliEnv, encoding: 'utf8', windowsHide: true, timeout: 30000 });
		assert.equal(r.signal, null);
		assert.equal(r.status, 0, `drift-detail CLI failed: ${r.stderr}`);
		assert.deepEqual(fs.readdirSync(fakeHome), [], 'CLI must write nothing into HOME/USERPROFILE');
		assert.ok(!r.stdout.includes('FORBIDDEN_SHADOW_LEAK'), 'forbidden shadow telemetry leaked into drift-detail output');
		assert.ok(!r.stdout.includes('"exploring"'), 'fake exploring state leaked into drift-detail output');
		const snap = JSON.parse(r.stdout);
		assert.equal(snap.schemaVersion, 1);
		assert.equal(snap.guardOpen.totalRows, 1);
		assert.equal(snap.driftObservations.counts.staleSha, 1);
		assert.equal(snap.findings.recurringCount, 1);
		assert.equal(snap.findings.ledgerErrors, 0);
		assert.equal(snap.findings.truncated, false);
		assert.equal(snap.findings.symlinkBlocked, false);
		assert.equal(snap.findings.readError, null);
		assert.equal(snap.findings.groups[0].repeatLabel, 'Repeat 3x');
		assert.equal(snap.findings.groups[0].seenInLabel, 'Seen in v2.5.4, v2.5.5, v2.6.0');
		assert.equal(snap.asks.recurringCount, 0, 'ask without rootId is not counted as recurring');
		assert.equal(snap.asks.ledgerErrors, 0);
		assert.equal(snap.asks.truncated, false);
		assert.equal(snap.asks.symlinkBlocked, false);
		assert.equal(snap.asks.readError, null);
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
		const rErr = spawnSync(process.execPath, [DRIFT_DETAIL, '--root', root, '--json'], { cwd: root, env: cliEnv, encoding: 'utf8', windowsHide: true, timeout: 30000 });
		assert.equal(rErr.signal, null);
		assert.equal(rErr.status, 0, `drift-detail CLI with refused rows failed: ${rErr.stderr}`);
		const snapErr = JSON.parse(rErr.stdout);
		assert.equal(snapErr.findings.recurringCount, 1, 'clean rows still grouped');
		assert.ok(snapErr.findings.ledgerErrors >= 1, 'findings refused row surfaced');
		assert.equal(snapErr.asks.ledgerErrors, 1, 'asks refused row surfaced with exact error count');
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
		const rSym = spawnSync(process.execPath, [DRIFT_DETAIL, '--root', symRepo, '--json'], { cwd: symRepo, env: cliEnv, encoding: 'utf8', windowsHide: true, timeout: 30000 });
		assert.equal(rSym.signal, null);
		assert.equal(rSym.status, 0, `CLI on symlinked ledger dir failed: ${rSym.stderr}`);
		assert.ok(!rSym.stdout.includes('OUTSIDE_LEDGER_LEAK'));
		assert.ok(!rSym.stdout.includes('OUTSIDE_ASK_LEAK'));
		const snapSym = JSON.parse(rSym.stdout);
		assert.equal(snapSym.findings.groupCount, 0);
		assert.equal(snapSym.asks.groupCount, 0);
		assert.equal(snapSym.findings.ledgerErrors, 1);
		assert.equal(snapSym.asks.ledgerErrors, 1);
		assert.equal(snapSym.findings.symlinkBlocked, true);
		assert.equal(snapSym.asks.symlinkBlocked, true);
		assert.equal(snapSym.findings.truncated, false);
		assert.equal(snapSym.asks.truncated, false);
		assert.equal(snapSym.findings.readError, 'SYMLINK_REJECTED');
		assert.equal(snapSym.asks.readError, 'SYMLINK_REJECTED');

		// Hardlinked ledger files (nlink > 1) for BOTH findings and asks refused fail-closed unconditionally
		git(hardRepo, 'init', '-q', '-b', 'main');
		fs.mkdirSync(path.join(hardRepo, 'docs', 'ledger'), { recursive: true });
		fs.linkSync(path.join(outside, 'findings.jsonl'), path.join(hardRepo, 'docs', 'ledger', 'findings.jsonl'));
		fs.linkSync(path.join(outside, 'asks.jsonl'), path.join(hardRepo, 'docs', 'ledger', 'asks.jsonl'));
		const rHard = spawnSync(process.execPath, [DRIFT_DETAIL, '--root', hardRepo, '--json'], { cwd: hardRepo, env: cliEnv, encoding: 'utf8', windowsHide: true, timeout: 30000 });
		assert.equal(rHard.signal, null);
		assert.equal(rHard.status, 0, `CLI on hardlinked ledger failed: ${rHard.stderr}`);
		assert.ok(!rHard.stdout.includes('OUTSIDE_LEDGER_LEAK'));
		assert.ok(!rHard.stdout.includes('OUTSIDE_ASK_LEAK'));
		const snapHard = JSON.parse(rHard.stdout);
		assert.equal(snapHard.findings.groupCount, 0);
		assert.equal(snapHard.asks.groupCount, 0);
		assert.equal(snapHard.findings.ledgerErrors, 1);
		assert.equal(snapHard.asks.ledgerErrors, 1);
		assert.equal(snapHard.findings.symlinkBlocked, true);
		assert.equal(snapHard.asks.symlinkBlocked, true);
		assert.equal(snapHard.findings.truncated, false);
		assert.equal(snapHard.asks.truncated, false);
		assert.equal(snapHard.findings.readError, 'HARDLINK_REJECTED');
		assert.equal(snapHard.asks.readError, 'HARDLINK_REJECTED');
		assert.deepEqual(fs.readdirSync(fakeHome), [], 'CLI still wrote nothing into HOME/USERPROFILE across all runs');

		// Bounded 512 KiB canonical cap refusal in readLedgerSafe (small custom cap + >512 KiB file)
		const capRes = mod.readLedgerSafe(root, 'findings', 16);
		assert.deepEqual(capRes, { rows: [], ledgerErrors: 1, truncated: true, symlinkBlocked: false, readError: 'FILE_OVERSIZE' }, 'oversized ledger refused with ledgerErrors: 1');

		git(overRepo, 'init', '-q', '-b', 'main');
		const validRow = JSON.stringify({ id: 'F-big', build: 'v2.6.0', ts: '2026-12-25T10:00:00Z', evRef: 'EVT-BIG', stage: 'sweep', severity: 'low', verdict: 'confirmed', rootId: 'big-ledger-root', count: 1 }) + '\n';
		const needRows = Math.ceil((CANONICAL_CAP + 4096) / Buffer.byteLength(validRow, 'utf8'));
		writeParts(overRepo, ['docs', 'ledger', 'findings.jsonl'], validRow.repeat(needRows));
		const overLedgerRes = mod.readLedgerSafe(overRepo, 'findings', CANONICAL_CAP * 2);
		assert.deepEqual(overLedgerRes, { rows: [], ledgerErrors: 1, truncated: true, symlinkBlocked: false, readError: 'FILE_OVERSIZE' }, 'ledger over canonical 512 KiB cap is refused even with larger requested cap');
	} finally {
		rmSafe(root);
		rmSafe(outside);
		rmSafe(symRepo);
		rmSafe(hardRepo);
		rmSafe(overRepo);
		rmSafe(fakeHome);
	}
});

// why: catches UNC SMB network leak via fs.realpathSync/native and missing POSIX or forward-slash UNC host-path scrubbing across logs and findings
test('U2 rejects UNC paths without calling fs.realpathSync and scrubs POSIX and UNC host paths across logs and findings', { windows: 'also' }, () => {
	const root = fs.realpathSync.native(makeTempDir('drift-unc-'));
	const origRealpath = fs.realpathSync;
	const origNative = fs.realpathSync.native;
	const realpathCalls = [];
	try {
		git(root, 'init', '-q', '-b', 'main');
		const common = path.join(root, '.git');
		const uncWin = ['\\\\probe-host.invalid', 'share', 'x.md'].join('\\');
		const uncPosix = '//probe-host2.invalid/s/y.md';
		const uncGuardWin = ['\\\\srv', 'share', 'f.txt'].join('\\');
		const uncGuardPosix = '//srv2/share/g.txt';
		const posixHome = ['', 'home', 'alice', 'secret.txt'].join('/');
		const posixUsers = ['', 'Users', 'bob', 'x'].join('/');
		const posixMacTmp = '/private/var/folders/ab/cd/T/x';

		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), jsonl([
			{ at: '2026-12-25T05:00:00Z', hook: 'path-guard', cause: `blocked at ${posixHome}`, file: posixHome },
			{ at: '2026-12-25T05:01:00Z', hook: 'path-guard', cause: `blocked at ${posixUsers}`, file: posixUsers },
			{ at: '2026-12-25T05:02:00Z', hook: 'path-guard', cause: `blocked at ${posixMacTmp}`, file: posixMacTmp },
			{ at: '2026-12-25T05:03:00Z', hook: 'path-guard', cause: `blocked at ${uncGuardWin}`, file: uncGuardWin },
			{ at: '2026-12-25T05:04:00Z', hook: 'path-guard', cause: `blocked at ${uncGuardPosix}`, file: uncGuardPosix },
			{ at: '2026-12-25T05:05:00Z', hook: 'edit-fence', cause: 'kept repo relative tests/tmp/x', file: 'tests/tmp/x' },
		]), 'utf8');

		fs.writeFileSync(path.join(common, 'kit-drift-observations.jsonl'), jsonl([
			{ at: '2026-12-25T05:10:00Z', mode: 'observe', path: uncWin, staleSha: false, dupRead: true, rotate: false },
			{ at: '2026-12-25T05:11:00Z', mode: 'observe', path: uncPosix, staleSha: false, dupRead: true, rotate: false },
			{ at: '2026-12-25T05:12:00Z', mode: 'observe', path: uncGuardWin, staleSha: false, dupRead: false, rotate: false },
			{ at: '2026-12-25T05:13:00Z', mode: 'observe', path: uncGuardPosix, staleSha: false, dupRead: false, rotate: false },
			{ at: '2026-12-25T05:14:00Z', mode: 'observe', path: posixHome, staleSha: false, dupRead: false, rotate: false },
			{ at: '2026-12-25T05:15:00Z', mode: 'observe', path: posixUsers, staleSha: false, dupRead: false, rotate: false },
			{ at: '2026-12-25T05:16:00Z', mode: 'observe', path: posixMacTmp, staleSha: false, dupRead: false, rotate: false },
			{ at: '2026-12-25T05:17:00Z', mode: 'observe', path: 'tests/tmp/x', staleSha: true, dupRead: false, rotate: false },
		]), 'utf8');

		const spyNative = function spiedRealpathNative(p, ...rest) {
			realpathCalls.push(String(p));
			return origNative.call(this, p, ...rest);
		};
		const spyRealpath = function spiedRealpath(p, ...rest) {
			realpathCalls.push(String(p));
			return origRealpath.call(this, p, ...rest);
		};
		spyRealpath.native = spyNative;
		fs.realpathSync = spyRealpath;

		assert.equal(mod.normalizeLoggedPath(uncWin, root), '[outside-repo]/x.md');
		assert.equal(mod.normalizeLoggedPath(uncPosix, root), '[outside-repo]/y.md');
		assert.equal(mod.normalizeLoggedPath(posixHome, root), '[outside-repo]/secret.txt');
		assert.equal(mod.normalizeLoggedPath(posixUsers, root), '[outside-repo]/x');
		assert.equal(mod.normalizeLoggedPath(posixMacTmp, root), '[outside-repo]/x');
		assert.equal(mod.normalizeLoggedPath('tests/tmp/x', root), 'tests/tmp/x');

		const findings = [
			{ id: 'F-u1', build: 'v2.6.6', ts: '2026-12-25T05:20:00Z', evRef: 'EVT-U1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: `posix-${posixHome}`, fixToPrevent: `guard ${posixUsers}`, count: 1 },
			{ id: 'F-u2', build: 'v2.6.6', ts: '2026-12-25T05:21:00Z', evRef: 'EVT-U2', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: `mac-${posixMacTmp}`, fixToPrevent: `guard ${uncGuardWin}`, count: 1 },
			{ id: 'F-u3', build: 'v2.6.6', ts: '2026-12-25T05:22:00Z', evRef: 'EVT-U3', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: `unc-${uncGuardPosix}`, fixToPrevent: `guard ${uncGuardPosix}`, count: 1 },
		];
		const detail = mod.buildDriftDetail({ root, common, findings, asks: [] });

		const uncProbes = realpathCalls.filter((c) => /probe-host|srv2?\\share|srv2?\/share|^\\\\|^\/\//i.test(c));
		assert.deepEqual(uncProbes, [], 'zero realpathSync/native calls may touch UNC paths');

		const serialized = JSON.stringify(detail);
		assert.ok(!serialized.includes('alice'), 'POSIX /home username must not leak');
		assert.ok(!serialized.includes('bob'), 'POSIX /Users username must not leak');
		assert.ok(!serialized.includes('private/var/folders'), 'macOS temp path must not leak');
		assert.ok(!serialized.includes('probe-host'), 'UNC probe host must not leak');
		assert.ok(!serialized.includes('srv'), 'UNC host must not leak');
		assert.ok(serialized.includes('<path>'), 'scrubbed host paths emit <path> placeholder');
		assert.equal(detail.guardOpen.recent.find((r) => r.hook === 'edit-fence').file, 'tests/tmp/x');
		assert.equal(detail.driftObservations.recent[0].path, 'tests/tmp/x');
		assert.equal(detail.driftObservations.recent[6].path, '[outside-repo]/y.md');
		assert.equal(detail.driftObservations.recent[7].path, '[outside-repo]/x.md');
		for (const row of detail.guardOpen.recent.filter((r) => r.hook === 'path-guard')) {
			assert.equal(row.file, '<path>');
			assert.equal(row.cause, 'blocked at <path>');
		}
		for (const g of detail.findings.groups) {
			assert.ok(g.rootId.includes('<path>'), `finding rootId must contain <path>: ${g.rootId}`);
			assert.equal(g.fixToPrevent, 'guard <path>');
		}
	} finally {
		fs.realpathSync = origRealpath;
		fs.realpathSync.native = origNative;
		rmSafe(root);
	}
});

// why: catches sibling worktree paths being mislabeled [outside-repo]/<basename> or triggering per-row realpathSync calls
test('U2 resolves sibling worktree and main repo logged paths via git common dir without per-row fs calls', { windows: 'also' }, () => {
	const mainRepo = fs.realpathSync.native(makeTempDir('drift-wt-main-'));
	const sibBase = fs.realpathSync.native(makeTempDir('drift-wt-sib-'));
	const sibWt = path.join(sibBase, 'wt-a');
	const outsideDir = fs.realpathSync.native(makeTempDir('drift-wt-out-'));
	const origRealpath = fs.realpathSync;
	const origNative = fs.realpathSync.native;
	const realpathCalls = [];
	try {
		git(mainRepo, 'init', '-q', '-b', 'main');
		writeParts(mainRepo, ['README.md'], 'hello\n');
		git(mainRepo, 'add', 'README.md');
		git(mainRepo, 'commit', '-q', '-m', 'init');
		git(mainRepo, 'worktree', 'add', '-q', '-b', 'wt-a', sibWt);
		const realSibWt = fs.realpathSync.native(sibWt);
		const common = path.join(mainRepo, '.git');

		// Plant a malicious UNC gitdir entry to ensure worktree discovery never calls realpathSync on it.
		writeParts(common, ['worktrees', 'evil-unc', 'gitdir'], '\\\\evil-wt.invalid\\share\\.git\n');

		const sibFile = path.join(realSibWt, 'src', 'a.mjs');
		const mainFile = path.join(mainRepo, 'lib', 'b.mjs');
		const outFile = path.join(outsideDir, 'c.mjs');
		const uncFile = '\\\\probe-wt.invalid\\share\\d.mjs';
		fs.writeFileSync(path.join(common, 'kit-drift-observations.jsonl'), jsonl([
			{ at: '2026-12-25T06:00:00Z', mode: 'observe', path: sibFile, staleSha: true, dupRead: false, rotate: false },
			{ at: '2026-12-25T06:01:00Z', mode: 'observe', path: mainFile, staleSha: false, dupRead: true, rotate: false },
			{ at: '2026-12-25T06:02:00Z', mode: 'observe', path: outFile, staleSha: false, dupRead: false, rotate: false },
			{ at: '2026-12-25T06:03:00Z', mode: 'observe', path: uncFile, staleSha: false, dupRead: false, rotate: false },
		]), 'utf8');

		const spyNative = function spiedNative(p, ...rest) {
			realpathCalls.push(String(p));
			return origNative.call(this, p, ...rest);
		};
		const spyRealpath = function spiedRealpath(p, ...rest) {
			realpathCalls.push(String(p));
			return origRealpath.call(this, p, ...rest);
		};
		spyRealpath.native = spyNative;
		fs.realpathSync = spyRealpath;

		const fromMain = mod.buildDriftDetail({ root: mainRepo, common, findings: [], asks: [] });
		const fromSib = mod.buildDriftDetail({ root: realSibWt, common, findings: [], asks: [] });

		assert.deepEqual(
			fromMain.driftObservations.recent.map((r) => r.path),
			['[outside-repo]/d.mjs', '[outside-repo]/c.mjs', 'lib/b.mjs', 'src/a.mjs'],
		);
		assert.deepEqual(
			fromSib.driftObservations.recent.map((r) => r.path),
			['[outside-repo]/d.mjs', '[outside-repo]/c.mjs', 'lib/b.mjs', 'src/a.mjs'],
		);
		const perRowCalls = realpathCalls.filter((c) => /a\.mjs|b\.mjs|c\.mjs|d\.mjs|evil-wt|probe-wt/i.test(c));
		assert.deepEqual(perRowCalls, [], 'no logged file path or UNC gitdir may be passed to realpathSync');
	} finally {
		fs.realpathSync = origRealpath;
		fs.realpathSync.native = origNative;
		rmSafe(sibBase);
		rmSafe(mainRepo);
		rmSafe(outsideDir);
	}
});

// why: catches 512 KiB boundary off-by-one, oversize tail loss on guard-open/observations, or inability to reuse pre-read guardOpen
test('U2 enforces exact 512 KiB boundary for ledgers and tail-on-oversize for common logs plus shared pre-read guardOpen', { windows: 'also' }, () => {
	const root = fs.realpathSync.native(makeTempDir('drift-cap-'));
	try {
		git(root, 'init', '-q', '-b', 'main');
		const common = path.join(root, '.git');

		// Build a ledger file of exact CANONICAL_CAP bytes.
		const baseFinding = { id: 'F-cap', build: 'v2.6.6', ts: '2026-12-25T07:00:00Z', evRef: 'EVT-CAP', stage: 'sweep', severity: 'low', verdict: 'confirmed', rootId: 'cap-root', count: 1 };
		const unitLine = `${JSON.stringify(baseFinding)}\n`;
		const unitLen = Buffer.byteLength(unitLine, 'utf8');
		const baseCount = Math.floor(CANONICAL_CAP / unitLen) - 1;
		const rem = CANONICAL_CAP - (baseCount * unitLen);
		const padTemplate = { ...baseFinding, id: 'F-pad', rootId: '' };
		const padOverhead = Buffer.byteLength(`${JSON.stringify(padTemplate)}\n`, 'utf8');
		const exactLedger = unitLine.repeat(baseCount) + `${JSON.stringify({ ...padTemplate, rootId: 'r'.repeat(rem - padOverhead) })}\n`;
		assert.equal(Buffer.byteLength(exactLedger, 'utf8'), CANONICAL_CAP);

		const ledgerPath = writeParts(root, ['docs', 'ledger', 'findings.jsonl'], exactLedger);
		const atCapLedger = mod.readLedgerSafe(root, 'findings');
		assert.equal(atCapLedger.rows.length, baseCount + 1);
		assert.equal(atCapLedger.ledgerErrors, 0);
		assert.equal(atCapLedger.truncated, false);
		assert.equal(atCapLedger.symlinkBlocked, false);
		assert.equal(atCapLedger.readError, null);

		fs.writeFileSync(ledgerPath, `${exactLedger}\n`, 'utf8');
		assert.equal(fs.statSync(ledgerPath).size, CANONICAL_CAP + 1);
		const overCapLedger = mod.readLedgerSafe(root, 'findings');
		assert.deepEqual(overCapLedger, {
			rows: [],
			ledgerErrors: 1,
			truncated: true,
			symlinkBlocked: false,
			readError: 'FILE_OVERSIZE',
		});
		const overDetail = mod.buildDriftDetail({ root, common });
		assert.equal(overDetail.findings.ledgerErrors, 1);
		assert.equal(overDetail.findings.truncated, true);
		assert.equal(overDetail.findings.symlinkBlocked, false);
		assert.equal(overDetail.findings.readError, 'FILE_OVERSIZE');

		// Guard-open exact CANONICAL_CAP vs CANONICAL_CAP + 1 (tail-on-oversize).
		const gTailRow = `${JSON.stringify({ at: '2026-12-25T07:59:00Z', hook: 'tail-winner-hook', cause: 'newest' })}\n`;
		const gUnit = `${JSON.stringify({ at: '2026-12-25T07:00:00Z', hook: 'pad-hook', cause: 'a'.repeat(120) })}\n`;
		const gTailLen = Buffer.byteLength(gTailRow, 'utf8');
		const gUnitLen = Buffer.byteLength(gUnit, 'utf8');
		const gCount = Math.floor((CANONICAL_CAP - gTailLen) / gUnitLen) - 1;
		const gRem = CANONICAL_CAP - gTailLen - (gCount * gUnitLen);
		const gPadBase = { at: '2026-12-25T07:00:00Z', hook: 'pad-hook', cause: '' };
		const gPadOver = Buffer.byteLength(`${JSON.stringify(gPadBase)}\n`, 'utf8');
		const exactGuard = gUnit.repeat(gCount) + `${JSON.stringify({ ...gPadBase, cause: 'p'.repeat(gRem - gPadOver) })}\n` + gTailRow;
		assert.equal(Buffer.byteLength(exactGuard, 'utf8'), CANONICAL_CAP);

		const guardPath = path.join(common, 'kit-guard-open.log');
		fs.writeFileSync(guardPath, exactGuard, 'utf8');
		const gAtCap = mod.readGuardOpenLog(common);
		assert.equal(gAtCap.truncated, false);
		assert.equal(gAtCap.readError, null);
		assert.equal(gAtCap.bytes, CANONICAL_CAP);
		assert.equal(gAtCap.totalRows, gCount + 2);

		fs.writeFileSync(guardPath, ` ${exactGuard}`, 'utf8');
		assert.equal(fs.statSync(guardPath).size, CANONICAL_CAP + 1);
		const gOverCap = mod.readGuardOpenLog(common);
		assert.equal(gOverCap.truncated, true);
		assert.equal(gOverCap.readError, null);
		assert.equal(gOverCap.symlinkBlocked, false);
		assert.ok(gOverCap.bytes <= CANONICAL_CAP);
		assert.ok(gOverCap.totalRows > 0);
		assert.equal(gOverCap.recent[0].hook, 'tail-winner-hook');

		// Drift observations CANONICAL_CAP + 1 preserves newest tail row.
		const oTailRow = `${JSON.stringify({ at: '2026-12-25T07:59:00Z', mode: 'observe', path: 'src/tail-winner.mjs', staleSha: true, dupRead: false, rotate: false })}\n`;
		const oUnit = `${JSON.stringify({ at: '2026-12-25T07:00:00Z', mode: 'observe', path: 'src/pad.mjs', pad: 'z'.repeat(900) })}\n`;
		const oCount = Math.ceil((CANONICAL_CAP + 1 - Buffer.byteLength(oTailRow, 'utf8')) / Buffer.byteLength(oUnit, 'utf8'));
		fs.writeFileSync(path.join(common, 'kit-drift-observations.jsonl'), oUnit.repeat(oCount) + oTailRow, 'utf8');
		const oOverCap = mod.readDriftObservationsDetail(common, { root });
		assert.equal(oOverCap.truncated, true);
		assert.equal(oOverCap.readError, null);
		assert.equal(oOverCap.symlinkBlocked, false);
		assert.ok(oOverCap.bytes <= CANONICAL_CAP);
		assert.ok(oOverCap.totalRows > 0);
		assert.equal(oOverCap.recent[0].path, 'src/tail-winner.mjs');

		// Shared pre-read guardOpen passed into buildDriftDetail avoids re-reading disk and scrubs rows.
		fs.rmSync(guardPath, { force: true });
		const sharedDetail = mod.buildDriftDetail({
			root,
			common,
			findings: [],
			asks: [],
			guardOpen: {
				rows: [{ at: '2026-12-25T08:00:00Z', hook: 'shared-hook', cause: `at ${['', 'home', 'alice', 'secret.txt'].join('/')}`, file: '//srv/share/f.txt', wouldDeny: true }],
				skippedLines: 2,
				truncated: true,
				symlinkBlocked: false,
				readError: null,
				bytes: 128,
			},
		});
		assert.equal(sharedDetail.guardOpen.totalRows, 1);
		assert.equal(sharedDetail.guardOpen.skippedLines, 2);
		assert.equal(sharedDetail.guardOpen.truncated, true);
		assert.equal(sharedDetail.guardOpen.bytes, 128);
		assert.equal(sharedDetail.guardOpen.recent[0].hook, 'shared-hook');
		assert.equal(sharedDetail.guardOpen.recent[0].cause, 'at <path>');
		assert.equal(sharedDetail.guardOpen.recent[0].file, '<path>');
	} finally {
		rmSafe(root);
	}
});

// why: catches torn trailing ledger lines causing false ledgerErrors, missing docs/ledger failing, non-ISO timestamp divergence, or ask closure parity drift
test('U2 ignores torn trailing ledger line, returns clean zero errors when docs/ledger is absent, enforces strict ISO timestamps, and matches evaluateDriftClosure on asks', { windows: 'also' }, () => {
	const emptyRepo = fs.realpathSync.native(makeTempDir('drift-noledger-'));
	const tornRepo = fs.realpathSync.native(makeTempDir('drift-tornledger-'));
	try {
		git(emptyRepo, 'init', '-q', '-b', 'main');
		const missingRes = mod.readLedgerSafe(emptyRepo, 'findings');
		assert.deepEqual(missingRes, { rows: [], ledgerErrors: 0, truncated: false, symlinkBlocked: false, readError: null });
		const missingDetail = mod.buildDriftDetail({ root: emptyRepo });
		assert.equal(missingDetail.findings.ledgerErrors, 0);
		assert.equal(missingDetail.findings.readError, null);
		assert.equal(missingDetail.findings.truncated, false);
		assert.equal(missingDetail.findings.symlinkBlocked, false);
		assert.equal(missingDetail.asks.ledgerErrors, 0);
		assert.equal(missingDetail.asks.readError, null);

		git(tornRepo, 'init', '-q', '-b', 'main');
		const validRows = [
			{ id: 'F-t1', build: 'v2.6.5', ts: '2026-12-25T09:00:00Z', evRef: 'EVT-T1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'torn-root', count: 1 },
			{ id: 'F-t2', build: 'v2.6.6', ts: '2026-12-25T09:01:00Z', evRef: 'EVT-T2', stage: 'ci', severity: 'medium', verdict: 'confirmed', rootId: 'torn-root', count: 1 },
		];
		writeParts(tornRepo, ['docs', 'ledger', 'findings.jsonl'], `${jsonl(validRows)}{"id":"F-torn-mid-write","build":"v2.6.6"`);
		const tornRes = mod.readLedgerSafe(tornRepo, 'findings');
		assert.equal(tornRes.rows.length, 2);
		assert.equal(tornRes.ledgerErrors, 0);
		assert.equal(tornRes.truncated, false);
		assert.equal(tornRes.symlinkBlocked, false);
		assert.equal(tornRes.readError, null);

		// Strict ISO timestamp parity with ledger.mjs evaluateDriftClosure (non-ISO strings must yield NaN).
		const nonIsoFindings = [
			{ id: 'F-iso-1', build: 'v2.6.0', ts: 'Dec 26, 2026', evRef: 'EVT-ISO-1', stage: 'sweep', severity: 'high', verdict: 'fixed', rootId: 'R-non-iso', trackedIn: 'pr#1', verifiedInBuild: 'v2.6.0', count: 1 },
			{ id: 'F-iso-2', build: 'non-semver-x', ts: 'Dec 25, 2026', evRef: 'EVT-ISO-2', stage: 'ci', severity: 'high', verdict: 'confirmed', rootId: 'R-non-iso', count: 1 },
		];
		const isoFg = mod.groupFindingsRecurrence(nonIsoFindings);
		const isoEval = mod.evaluateDriftClosure(nonIsoFindings);
		assert.equal(isoFg.groups[0].status, isoEval[0].status);
		assert.equal(isoFg.groups[0].occurrences, isoEval[0].occurrences);
		assert.equal(isoFg.byStage.sweep, 1);
		assert.equal(isoFg.byStage.ci, 1);
		assert.equal(isoFg.byStage.sweep + isoFg.byStage.ci, isoFg.totalCount);

		// Single-pass parity loop between groupAsksRecurrence and evaluateDriftClosure plus verify-then-recur ask.
		const parityAsks = [
			{ id: 'AP-1', build: 'v2.6.0', ts: '2026-12-20T00:00:00Z', evRef: 'EVT-AP1', kind: 'correction', askSha256: sha256('ap1'), rootCause: 'initial failure before verification', guardTarget: 'app/g.mjs', rootId: 'ask-verify-recur' },
			{ id: 'AP-2', build: 'v2.6.1', ts: '2026-12-21T00:00:00Z', evRef: 'EVT-AP2', kind: 'correction', askSha256: sha256('ap2'), rootCause: 'verified fix in build v2.6.1', guardTarget: 'app/g.mjs', rootId: 'ask-verify-recur', verdict: 'fixed', trackedIn: 'pr#301', verifiedInBuild: 'v2.6.1' },
			{ id: 'AP-3', build: 'v2.6.2', ts: '2026-12-22T00:00:00Z', evRef: 'EVT-AP3', kind: 'correction', askSha256: sha256('ap3'), rootCause: 'recurred after verification in v2.6.2', guardTarget: 'app/g.mjs', rootId: 'ask-verify-recur' },
			{ id: 'AP-4', build: 'v2.6.0', ts: '2026-12-20T01:00:00Z', evRef: 'EVT-AP4', kind: 'ruling', askSha256: sha256('ap4'), rootCause: 'tracked ask in single build', guardTarget: 'app/h.mjs', rootId: 'ask-tracked', trackedIn: 'intake#226' },
			{ id: 'AP-5', build: 'v2.6.1', ts: '2026-12-21T01:00:00Z', evRef: 'EVT-AP5', kind: 'ruling', askSha256: sha256('ap5'), rootCause: 'verified ask staying closed', guardTarget: 'app/h.mjs', rootId: 'ask-verified', verdict: 'fixed', trackedIn: 'pr#302', verifiedInBuild: 'v2.6.1' },
			{ id: 'AP-6', build: 'v2.6.2', ts: '2026-12-22T01:00:00Z', evRef: 'EVT-AP6', kind: 'correction', askSha256: sha256('ap6'), rootCause: 'ungrouped ask without rootId', guardTarget: 'app/u.mjs' },
		];
		const ag = mod.groupAsksRecurrence(parityAsks);
		const evalA = new Map(mod.evaluateDriftClosure(parityAsks).map((g) => [g.key, g]));
		const groupedAsks = new Map(ag.groups.filter((g) => g.grouped).map((g) => [g.groupKey, g]));
		assert.deepEqual([...groupedAsks.keys()].sort(), [...evalA.keys()].sort());
		for (const [k, expected] of evalA.entries()) {
			const actual = groupedAsks.get(k);
			assert.equal(actual.status, expected.status, `ask status mismatch on ${k}`);
			assert.equal(actual.occurrences, expected.occurrences, `ask occurrences mismatch on ${k}`);
			assert.equal(actual.totalCount, expected.occurrences, `ask totalCount mismatch on ${k}`);
			assert.deepEqual(actual.builds, expected.seenInBuilds, `ask builds mismatch on ${k}`);
		}
		assert.equal(groupedAsks.get('root:ask-verify-recur').status, 'regressed');
		assert.equal(groupedAsks.get('root:ask-verify-recur').occurrences, 2);
		assert.deepEqual(groupedAsks.get('root:ask-verify-recur').builds, ['v2.6.0', 'v2.6.2']);
	} finally {
		rmSafe(emptyRepo);
		rmSafe(tornRepo);
	}
});
