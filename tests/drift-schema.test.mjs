// Intake #226-C2 (DRIFT-SCHEMA), #229-C1 runs bounds, and Target 2 unified ledger RECORD_PATHS/AFTER_SWEEP parity.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { git as safeGit } from '../user/kit-tools/safe-spawn.cjs';
import * as ledgerMod from '../user/kit-tools/ledger.mjs';
import * as closeoutMod from '../user/kit-tools/closeout.mjs';
import * as gateMod from '../user/kit-tools/merge-gate.mjs';

function getExports() {
	assert.equal(typeof ledgerMod.evaluateDriftClosure, 'function', 'ledger.mjs must export evaluateDriftClosure');
	assert.ok(Array.isArray(gateMod.AFTER_SWEEP), 'merge-gate.mjs must export AFTER_SWEEP');
	assert.equal(typeof closeoutMod.RECORD_PATHS, 'function', 'closeout.mjs must export RECORD_PATHS');
	return {
		DRIFT_CLOSED_LOOP_FIELDS: ledgerMod.DRIFT_CLOSED_LOOP_FIELDS,
		DRIFT_STATUSES: ledgerMod.DRIFT_STATUSES,
		PATH_TRAVERSAL_RE: ledgerMod.PATH_TRAVERSAL_RE,
		PRIVATE_TRACKER_RE: ledgerMod.PRIVATE_TRACKER_RE,
		ROW_MAX_BYTES: ledgerMod.ROW_MAX_BYTES,
		TRACKED_IN_MAX_CHARS: ledgerMod.TRACKED_IN_MAX_CHARS,
		compareBuildRefs: ledgerMod.compareBuildRefs,
		compareSemver: ledgerMod.compareSemver,
		driftGroupKey: ledgerMod.driftGroupKey,
		evaluateDriftClosure: ledgerMod.evaluateDriftClosure,
		isVerifyDriftRow: ledgerMod.isVerifyDriftRow,
		normBuildRef: ledgerMod.normBuildRef,
		parseSemver: ledgerMod.parseSemver,
		validateLedgerRow: ledgerMod.validateLedgerRow,
		CLOSEOUT_RECORD_PATHS: closeoutMod.RECORD_PATHS,
		checkResult: closeoutMod.checkResult,
		AFTER_SWEEP: gateMod.AFTER_SWEEP,
		GATE_RECORD_PATHS: gateMod.RECORD_PATHS,
		bindKey: gateMod.bindKey,
		sweepBindFaults: gateMod.sweepBindFaults,
	};
}

const TS1 = '2026-12-20T00:00:00Z';
const TS2 = '2026-12-22T00:00:00Z';
const TS3 = '2026-12-24T00:00:00Z';

const finding = (extra = {}) => ({
	id: 'F-10', build: 'v2.6.0', ts: TS1, evRef: 'EVT-0700',
	stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'R-plan-reader-gap', count: 1,
	...extra,
});
const ask = (extra = {}) => ({
	id: 'A-10', build: 'v2.6.0', ts: TS1, evRef: 'EVT-0700',
	kind: 'correction', askSha256: 'b'.repeat(64),
	rootCause: 'plan-check reader scan skipped nested markdown headers',
	guardTarget: 'user/kit-tools/plan-check.mjs',
	...extra,
});
const runRow = (extra = {}) => ({
	ver: '2.6.2', build: 'B1', ts: TS1, evRef: 'EVT-0700', cleanRun: true,
	...extra,
});

// why: catches closed-loop drift exports, strict rootId grouping, or valid verification rows failing ledger validation
test('DRIFT-SCHEMA accepts optional closed-loop fields, canonical trackedIn refs, and append-only fixed rows', () => {
	const { DRIFT_CLOSED_LOOP_FIELDS, DRIFT_STATUSES, PATH_TRAVERSAL_RE, PRIVATE_TRACKER_RE, ROW_MAX_BYTES, TRACKED_IN_MAX_CHARS, driftGroupKey, validateLedgerRow } = getExports();
	assert.deepEqual([...DRIFT_CLOSED_LOOP_FIELDS], ['guardTarget', 'category', 'fixToPrevent', 'trackedIn', 'verifiedInBuild']);
	assert.deepEqual([...DRIFT_STATUSES], ['open', 'tracked', 'verified', 'regressed']);
	assert.equal(ROW_MAX_BYTES, 512);
	assert.equal(TRACKED_IN_MAX_CHARS, 80);
	assert.equal(PRIVATE_TRACKER_RE instanceof RegExp, true);
	assert.equal(PATH_TRAVERSAL_RE instanceof RegExp, true);

	// Canonical grouping key: strictly root:<id>, never guardTarget or kind fallback
	assert.equal(driftGroupKey({ rootId: 'R-plan-reader-gap' }), 'root:R-plan-reader-gap');
	assert.equal(driftGroupKey({ guardTarget: 'user/kit-tools/plan-check.mjs', kind: 'correction' }), null);
	assert.equal(driftGroupKey({ rootId: '   ' }), null);
	assert.equal(driftGroupKey(null), null);

	// Canonical trackedIn refs: intake#<n>, pr#<n>, issue#<n>, v<X.Y.Z>, ADR-<n>, repo path
	for (const ref of ['intake#226', 'intake#226-C2', 'pr#101', 'PR#101', 'issue#42', 'v2.6.2', 'ADR-012', 'docs/plans/drift-radar.md']) {
		const res = validateLedgerRow('findings', finding({ trackedIn: ref }));
		assert.deepEqual(res.errors, [], `expected valid trackedIn ${ref}`);
		assert.equal(res.ok, true);
	}

	// Append-only verification row: verdict='fixed' with build === verifiedInBuild is valid
	const verifyRow = finding({
		id: 'F-11',
		build: 'v2.6.2',
		ts: TS2,
		verdict: 'fixed',
		category: 'plan-reader-gap',
		guardTarget: 'user/kit-tools/plan-check.mjs#scanReader',
		fixToPrevent: 'Scan nested headers in plan-check reader before lock',
		trackedIn: 'intake#226-C2',
		verifiedInBuild: 'v2.6.2',
	});
	const r1 = validateLedgerRow('findings', verifyRow);
	assert.deepEqual(r1.errors, []);
	assert.equal(r1.ok, true);

	const fullAsk = ask({
		build: 'v2.6.2',
		verdict: 'fixed',
		category: 'custom.new-drift-class-2026',
		fixToPrevent: 'Enforce header parser in plan-check.mjs',
		trackedIn: 'docs/plans/drift-radar.md',
		verifiedInBuild: 'v2.6.2',
	});
	const r2 = validateLedgerRow('asks', fullAsk);
	assert.deepEqual(r2.errors, []);
	assert.equal(r2.ok, true);

	// Legacy rows without any new fields remain valid
	assert.equal(validateLedgerRow('findings', finding()).ok, true);
	assert.equal(validateLedgerRow('asks', ask()).ok, true);
});

// why: catches private tracker paths, host paths, traversal, static status, verifiedInBuild bypasses, or non-semver verify refs being accepted
test('DRIFT-SCHEMA rejects private paths, host paths, traversal, static status, verifiedInBuild bypasses, and non-semver verify refs', () => {
	const { PATH_TRAVERSAL_RE, PRIVATE_TRACKER_RE, validateLedgerRow } = getExports();
	for (const hit of ['hub-state.json', '.t3/scratch/eval.json', '.claude/kit-guard/state.json', 'Method-Kit/hub-state.json', 'see Method-Kit board']) {
		assert.equal(PRIVATE_TRACKER_RE.test(hit), true, `PRIVATE_TRACKER_RE should match ${hit}`);
	}
	for (const clean of ['user/kit-tools/ledger.mjs', 'docs/plans/drift-radar.md', 'intake#226-C2']) {
		assert.equal(PRIVATE_TRACKER_RE.test(clean), false, `PRIVATE_TRACKER_RE should not match ${clean}`);
	}
	for (const hit of ['../docs/plan.md', '../../etc/passwd', 'edit ../kit/guard.mjs to block']) {
		assert.equal(PATH_TRAVERSAL_RE.test(hit), true, `PATH_TRAVERSAL_RE should match ${hit}`);
	}
	for (const clean of ['user/kit-tools/ledger.mjs', 'v2.6.2']) {
		assert.equal(PATH_TRAVERSAL_RE.test(clean), false, `PATH_TRAVERSAL_RE should not match ${clean}`);
	}

	const winHostPath = ['C:', ['Us', 'ers'].join(''), 'owner', 'hub.json'].join('\\');
	const posixHostPath = ['', ['Us', 'ers'].join(''), 'owner', 'hub.json'].join('/');

	const badCases = [
		['private hub-state in trackedIn', finding({ trackedIn: 'hub-state.json' }), /private hub-state/i],
		['private .t3 in trackedIn', finding({ trackedIn: '.t3/scratch/eval.json' }), /private hub-state/i],
		['private Method-Kit in trackedIn', finding({ trackedIn: 'Method-Kit/hub-state.json' }), /private hub-state/i],
		['host Windows path in trackedIn', finding({ trackedIn: winHostPath }), /host path/i],
		['host POSIX path in guardTarget', finding({ guardTarget: posixHostPath }), /host path/i],
		['traversal in trackedIn', finding({ trackedIn: '../docs/plan.md' }), /traverses parent/i],
		['bad trackedIn format with space', finding({ trackedIn: 'Intake #226' }), /valid repo-local or public tracker ref/i],
		['overlong trackedIn over 80 chars', finding({ trackedIn: 'docs/' + 'a'.repeat(76) }), /1\.\.80 char/i],
		['private hub-state in guardTarget', finding({ guardTarget: 'hub-state.json' }), /private hub-state/i],
		['whole-word Method-Kit in guardTarget', finding({ guardTarget: 'see Method-Kit board' }), /private hub-state/i],
		['traversal in guardTarget', finding({ guardTarget: '../../etc/passwd' }), /traverses parent/i],
		['private hub-state in fixToPrevent', finding({ fixToPrevent: 'update hub-state.json manually' }), /private hub-state/i],
		['whole-word Method-Kit in fixToPrevent', finding({ fixToPrevent: 'see Method-Kit board for status' }), /private hub-state/i],
		['traversal in fixToPrevent', finding({ fixToPrevent: 'edit ../kit/guard.mjs to block drift' }), /traverses parent/i],
		['invalid category uppercase', finding({ category: 'Bad_Cat' }), /lowercase slug/i],
		['static status exploring', finding({ status: 'exploring' }), /status cannot be stored/i],
		['static status verified', finding({ status: 'verified', trackedIn: 'pr#12', verifiedInBuild: 'v2.6.2' }), /status cannot be stored/i],
		['static status open', finding({ status: 'open' }), /status cannot be stored/i],
		['static status tracked', finding({ status: 'tracked', trackedIn: 'pr#12' }), /status cannot be stored/i],
		['static status regressed', finding({ status: 'regressed' }), /status cannot be stored/i],
		['self-verified non-fixed same build', finding({ build: 'v2.6.1', verdict: 'confirmed', trackedIn: 'pr#12', verifiedInBuild: 'v2.6.1' }), /only allowed when verdict is fixed/i],
		['self-verified non-fixed normalized v prefix', finding({ build: '2.6.1', verdict: 'confirmed', trackedIn: 'pr#12', verifiedInBuild: 'v2.6.1' }), /only allowed when verdict is fixed/i],
		// Bypass cases: non-fixed or mismatched build vs verifiedInBuild
		['confirmed row with future verifiedInBuild', finding({ build: 'v2.6.0', verdict: 'confirmed', trackedIn: 'pr#1', verifiedInBuild: 'v2.6.5' }), /only allowed when verdict is fixed/i],
		['fixed row with future verifiedInBuild !== build', finding({ build: 'v2.6.0', verdict: 'fixed', trackedIn: 'pr#1', verifiedInBuild: 'v9.9.9' }), /must equal build/i],
		['recurrence row in v2.6.3 carrying stale verifiedInBuild', finding({ build: 'v2.6.3', verdict: 'confirmed', trackedIn: 'pr#1', verifiedInBuild: 'v2.6.2' }), /only allowed when verdict is fixed/i],
		// Non-semver verifiedInBuild
		['non-semver B7 in verifiedInBuild', finding({ build: 'B7', verdict: 'fixed', trackedIn: 'pr#12', verifiedInBuild: 'B7' }), /valid semver ref/i],
		['verifiedInBuild without trackedIn or fixToPrevent', finding({ build: 'v2.6.2', verdict: 'fixed', verifiedInBuild: 'v2.6.2' }), /requires fixToPrevent or trackedIn/i],
		['invalid verifiedInBuild format', finding({ build: 'v2.6.2', verdict: 'fixed', trackedIn: 'pr#12', verifiedInBuild: 'later' }), /valid semver ref/i],
	];
	for (const [label, row, expectedRe] of badCases) {
		const res = validateLedgerRow('findings', row);
		assert.equal(res.ok, false, `expected refusal for ${label}`);
		assert.ok(res.errors.some((e) => expectedRe.test(e)), `expected error matching ${expectedRe} for ${label}, got: ${JSON.stringify(res.errors)}`);
	}
	// Also refuse private Method-Kit, static status, and non-fixed verifiedInBuild on asks rows
	assert.equal(validateLedgerRow('asks', ask({ guardTarget: 'Method-Kit/hub-state.json' })).ok, false);
	assert.equal(validateLedgerRow('asks', ask({ status: 'open' })).ok, false);
	assert.equal(validateLedgerRow('asks', ask({ build: 'v2.6.0', trackedIn: 'pr#1', verifiedInBuild: 'v2.6.2' })).ok, false);
});

// why: catches plain fixed recurrence masking, second verify row drop, mixed build prefix double-count, or timezone tie-break errors
test('evaluateDriftClosure orders by semver, catches plain fixed regressions, counts verify recurrences, normalizes build prefixes, and handles mixed timezones', () => {
	const { compareBuildRefs, compareSemver, evaluateDriftClosure, isVerifyDriftRow, normBuildRef, parseSemver } = getExports();
	assert.deepEqual(parseSemver('v2.6.2'), { major: 2, minor: 6, patch: 2, pre: null });
	assert.equal(parseSemver('not-semver'), null);
	assert.equal(normBuildRef('v2.6.0'), '2.6.0');
	assert.equal(normBuildRef('2.6.0'), '2.6.0');
	assert.equal(compareSemver(parseSemver('2.6.3'), parseSemver('v2.6.2')), 1);
	assert.equal(compareBuildRefs('2.6.2', 'v2.6.2'), 0);
	assert.equal(isVerifyDriftRow(finding({ build: 'v2.6.2', verdict: 'fixed', trackedIn: 'pr#1', verifiedInBuild: 'v2.6.2' })), true);
	assert.equal(isVerifyDriftRow(finding({ build: 'v2.6.3', verdict: 'fixed' })), false);

	const rows = [
		// R-intermediate: discovered in v2.6.0, verified in v2.6.2, then intermediate v2.6.1 recurs later in ts -> stays verified
		finding({ id: 'F-1', build: 'v2.6.0', ts: TS1, rootId: 'R-intermediate', category: 'ci-skew', count: 1 }),
		finding({ id: 'F-2', build: 'v2.6.2', ts: TS2, rootId: 'R-intermediate', verdict: 'fixed', trackedIn: 'pr#101', verifiedInBuild: 'v2.6.2', count: 1 }),
		finding({ id: 'F-3', build: 'v2.6.1', ts: TS3, rootId: 'R-intermediate', verdict: 'confirmed', count: 1 }),

		// R-regressed: discovered in v2.6.0, verified in v2.6.2, then strictly newer v2.6.3 recurs -> regressed
		finding({ id: 'F-4', build: 'v2.6.0', ts: TS1, rootId: 'R-regressed', category: 'hook-leak', count: 1 }),
		finding({ id: 'F-5', build: 'v2.6.2', ts: TS2, rootId: 'R-regressed', verdict: 'fixed', trackedIn: 'pr#102', verifiedInBuild: 'v2.6.2', count: 1 }),
		finding({ id: 'F-6', build: 'v2.6.3', ts: TS3, rootId: 'R-regressed', verdict: 'confirmed', count: 2 }),

		// Plain verdict='fixed' (no verifiedInBuild) in v2.6.3 -> MUST be regressed
		finding({ id: 'F-p1-1', build: 'v2.6.0', ts: TS1, rootId: 'R-plain-fixed-regress', verdict: 'confirmed', count: 1 }),
		finding({ id: 'F-p1-2', build: 'v2.6.2', ts: TS2, rootId: 'R-plain-fixed-regress', verdict: 'fixed', trackedIn: 'pr#226', verifiedInBuild: 'v2.6.2', count: 1 }),
		finding({ id: 'F-p1-3', build: 'v2.6.3', ts: TS3, rootId: 'R-plain-fixed-regress', verdict: 'fixed', count: 1 }),

		// Second verify row in strictly newer build v2.6.4 (found-and-fixed recurrence) -> counted as occurrence + build
		finding({ id: 'F-v2-1', build: 'v2.6.0', ts: TS1, rootId: 'R-second-verify', verdict: 'confirmed', count: 1 }),
		finding({ id: 'F-v2-2', build: 'v2.6.2', ts: TS2, rootId: 'R-second-verify', verdict: 'fixed', trackedIn: 'pr#227', verifiedInBuild: 'v2.6.2', count: 1 }),
		finding({ id: 'F-v2-3', build: 'v2.6.4', ts: TS3, rootId: 'R-second-verify', verdict: 'fixed', trackedIn: 'pr#228', verifiedInBuild: 'v2.6.4', count: 1 }),

		// Mixed build prefixes 2.6.0 + v2.6.0 -> deduplicated to 1 build, not 2
		finding({ id: 'F-mp-1', build: '2.6.0', ts: TS1, rootId: 'R-mixed-prefix', verdict: 'confirmed', count: 1 }),
		finding({ id: 'F-mp-2', build: 'v2.6.0', ts: TS2, rootId: 'R-mixed-prefix', verdict: 'confirmed', count: 1 }),

		// Non-semver timestamp tie-breaker with mixed timezone offsets (+02:00 vs Z)
		finding({ id: 'F-tz-1', build: 'v2.6.0', ts: '2026-12-25T10:00:00+02:00', rootId: 'R-tz-regress', verdict: 'fixed', trackedIn: 'pr#229', verifiedInBuild: 'v2.6.0', count: 1 }),
		finding({ id: 'F-tz-2', build: 'non-semver-later', ts: '2026-12-25T09:00:00Z', rootId: 'R-tz-regress', verdict: 'confirmed', count: 1 }),

		// R-open: seen twice across builds + 1 refuted row (refuted must not inflate occurrences)
		finding({ id: 'F-7', build: 'v2.6.0', ts: TS1, rootId: 'R-open', count: 1 }),
		finding({ id: 'F-8', build: 'v2.6.1', ts: TS2, rootId: 'R-open', count: 2 }),
		finding({ id: 'F-8b', build: 'v2.6.2', ts: TS3, rootId: 'R-open', verdict: 'refuted', count: 3 }),

		// R-tracked: tracked in pr#105, not yet verified
		finding({ id: 'F-9', build: 'v2.6.1', ts: TS2, rootId: 'R-tracked', trackedIn: 'pr#105', count: 1 }),

		// R-single-fixed: found and fixed in one row -> 1 occurrence, seenInBuilds=['v2.6.2'], status='verified'
		finding({ id: 'F-10', build: 'v2.6.2', ts: TS2, rootId: 'R-single-fixed', verdict: 'fixed', trackedIn: 'pr#109', verifiedInBuild: 'v2.6.2', count: 1 }),

		// R-refuted-only: only refuted & duplicate rows -> omitted (not left open)
		finding({ id: 'F-11', build: 'v2.6.0', ts: TS1, rootId: 'R-refuted-only', verdict: 'refuted', count: 1 }),
		finding({ id: 'F-12', build: 'v2.6.1', ts: TS2, rootId: 'R-refuted-only', verdict: 'duplicate', count: 1 }),

		// Defense-in-depth on unvalidated bypass rows:
		// (a) confirmed row carrying verifiedInBuild -> never verified
		finding({ id: 'F-13', build: 'v2.6.0', ts: TS1, rootId: 'R-bypass-a', verdict: 'confirmed', trackedIn: 'pr#1', verifiedInBuild: 'v2.6.5', count: 1 }),
		// (b) future-dated fixed row (verifiedInBuild !== build) -> never hides v2.6.3 recurrence
		finding({ id: 'F-14', build: 'v2.6.0', ts: TS1, rootId: 'R-bypass-b', verdict: 'fixed', trackedIn: 'pr#1', verifiedInBuild: 'v9.9.9', count: 1 }),
		finding({ id: 'F-15', build: 'v2.6.3', ts: TS2, rootId: 'R-bypass-b', verdict: 'confirmed', count: 1 }),
		// (c) recurrence in v2.6.3 carrying stale verifiedInBuild='v2.6.2' -> still marked regressed
		finding({ id: 'F-16', build: 'v2.6.0', ts: TS1, rootId: 'R-bypass-c', verdict: 'confirmed', count: 1 }),
		finding({ id: 'F-17', build: 'v2.6.2', ts: TS2, rootId: 'R-bypass-c', verdict: 'fixed', trackedIn: 'pr#1', verifiedInBuild: 'v2.6.2', count: 1 }),
		finding({ id: 'F-18', build: 'v2.6.3', ts: TS3, rootId: 'R-bypass-c', verdict: 'confirmed', trackedIn: 'pr#1', verifiedInBuild: 'v2.6.2', count: 1 }),

		// Ask without rootId: must NOT fall back to guardTarget or kind
		ask({ id: 'A-99', build: 'v2.6.1', ts: TS2, guardTarget: 'user/kit-tools/plan-check.mjs' }),
	];

	const byKey = new Map(evaluateDriftClosure(rows).map((g) => [g.key, g]));
	assert.equal(byKey.size, 12);
	assert.equal(byKey.has('guard:user/kit-tools/plan-check.mjs'), false);
	assert.equal(byKey.has('root:R-refuted-only'), false);

	// Intermediate v2.6.1 recurrence after v2.6.2 fix stays verified, and fixed row does not inflate occurrences
	assert.equal(byKey.get('root:R-intermediate').status, 'verified');
	assert.equal(byKey.get('root:R-intermediate').occurrences, 2);
	assert.deepEqual(byKey.get('root:R-intermediate').seenInBuilds, ['v2.6.0', 'v2.6.1']);

	// Strictly newer v2.6.3 recurrence after v2.6.2 fix marks regressed, fixed row excluded from occurrences
	assert.equal(byKey.get('root:R-regressed').status, 'regressed');
	assert.equal(byKey.get('root:R-regressed').occurrences, 3);
	assert.deepEqual(byKey.get('root:R-regressed').seenInBuilds, ['v2.6.0', 'v2.6.3']);

	// Plain fixed row without verifiedInBuild in v2.6.3 marks regressed
	assert.equal(byKey.get('root:R-plain-fixed-regress').status, 'regressed');
	assert.equal(byKey.get('root:R-plain-fixed-regress').occurrences, 2);
	assert.deepEqual(byKey.get('root:R-plain-fixed-regress').seenInBuilds, ['v2.6.0', 'v2.6.3']);

	// Second verify row in strictly newer v2.6.4 counts as occurrence and build
	assert.equal(byKey.get('root:R-second-verify').status, 'verified');
	assert.equal(byKey.get('root:R-second-verify').verifiedInBuild, 'v2.6.4');
	assert.equal(byKey.get('root:R-second-verify').occurrences, 2);
	assert.deepEqual(byKey.get('root:R-second-verify').seenInBuilds, ['v2.6.0', 'v2.6.4']);

	// Mixed build prefixes 2.6.0 + v2.6.0 count as 1 unique build
	assert.equal(byKey.get('root:R-mixed-prefix').occurrences, 2);
	assert.equal(byKey.get('root:R-mixed-prefix').seenInBuilds.length, 1);

	// Mixed timezone offset non-semver recurrence marks regressed
	assert.equal(byKey.get('root:R-tz-regress').status, 'regressed');
	assert.equal(byKey.get('root:R-tz-regress').occurrences, 2);

	// Refuted row did not inflate R-open
	assert.equal(byKey.get('root:R-open').status, 'open');
	assert.equal(byKey.get('root:R-open').occurrences, 3);
	assert.deepEqual(byKey.get('root:R-open').seenInBuilds, ['v2.6.0', 'v2.6.1']);
	assert.equal(byKey.get('root:R-tracked').status, 'tracked');

	// Single-row fixed finding counts 1 occurrence and records its build
	assert.equal(byKey.get('root:R-single-fixed').status, 'verified');
	assert.equal(byKey.get('root:R-single-fixed').occurrences, 1);
	assert.deepEqual(byKey.get('root:R-single-fixed').seenInBuilds, ['v2.6.2']);

	// Bypass cases cannot claim verified or hide regressions
	assert.equal(byKey.get('root:R-bypass-a').status, 'tracked');
	assert.equal(byKey.get('root:R-bypass-a').verifiedInBuild, null);
	assert.equal(byKey.get('root:R-bypass-b').status, 'tracked');
	assert.equal(byKey.get('root:R-bypass-b').verifiedInBuild, null);
	assert.equal(byKey.get('root:R-bypass-c').status, 'regressed');

	// Exploring is out of scope until a live tracker keyed by rootId exists
	for (const g of byKey.values()) {
		assert.equal(g.liveExploring, false);
		assert.equal(g.liveOwner, null);
	}
});

// why: catches ledger.mjs accepting negative elapsedMs, apiUsd, subEqUsd, or out-of-range firstPassPct on runs rows
test('runs ledger bounds accept valid elapsedMs/firstPassPct/cost fields and reject negative or >100 values', () => {
	const { validateLedgerRow } = getExports();
	assert.equal(validateLedgerRow('runs', runRow()).ok, true);
	assert.equal(validateLedgerRow('runs', runRow({ elapsedMs: 0, firstPassPct: 0, apiUsd: 0, subEqUsd: 0 })).ok, true);
	assert.equal(validateLedgerRow('runs', runRow({ elapsedMs: 750500, firstPassPct: 100, apiUsd: 4.5, subEqUsd: 10.5 })).ok, true);
	assert.equal(validateLedgerRow('runs', runRow({ elapsedMs: null, firstPassPct: null, apiUsd: null, subEqUsd: null })).ok, true);

	const badRuns = [
		['negative elapsedMs', runRow({ elapsedMs: -1 })],
		['string elapsedMs', runRow({ elapsedMs: '100' })],
		['negative firstPassPct', runRow({ firstPassPct: -0.1 })],
		['firstPassPct above 100', runRow({ firstPassPct: 100.1 })],
		['string firstPassPct', runRow({ firstPassPct: '95' })],
		['negative apiUsd', runRow({ apiUsd: -0.01 })],
		['negative subEqUsd', runRow({ subEqUsd: -1 })],
	];
	for (const [label, row] of badRuns) {
		const res = validateLedgerRow('runs', row);
		assert.equal(res.ok, false, `expected refusal for ${label}`);
		assert.ok(res.errors.length > 0, `expected error text for ${label}`);
	}
});

// why: catches closeout.mjs failing to reject invalid closed-loop drift rows in docs/ledger/asks.jsonl
test('closeout.mjs askProblems enforces DRIFT-SCHEMA on docs/ledger/asks.jsonl', () => {
	const { checkResult } = getExports();
	kitTemp.sessionRoot();
	const repo = kitTemp.makeTemp('drift-closeout-');
	const git = (...a) => safeGit(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	git('init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(repo, 'VERSION'), '2.6.0\n');
	fs.mkdirSync(path.join(repo, 'docs', 'ledger'), { recursive: true });
	const badAsk = ask({ trackedIn: 'hub-state.json' });
	fs.writeFileSync(path.join(repo, 'docs', 'ledger', 'asks.jsonl'), JSON.stringify(badAsk) + '\n');
	git('add', '.');
	git('commit', '-qm', 'init');
	const gotBad = checkResult(repo);
	assert.ok(gotBad.problems.some((p) => /asks\.jsonl/i.test(p) && /hub-state\.json/i.test(p)), JSON.stringify(gotBad.problems));
	const goodAsk = ask({ build: 'v2.6.2', verdict: 'fixed', category: 'plan-reader-gap', fixToPrevent: 'Scan nested headers', trackedIn: 'pr#226', verifiedInBuild: 'v2.6.2' });
	fs.writeFileSync(path.join(repo, 'docs', 'ledger', 'asks.jsonl'), JSON.stringify(goodAsk) + '\n');
	const gotGood = checkResult(repo);
	assert.equal(gotGood.problems.some((p) => /asks\.jsonl/i.test(p)), false, JSON.stringify(gotGood.problems));
});

// why: guards rule:standing-grants - catches Target 2 RECORD_PATHS/AFTER_SWEEP drift between merge-gate and closeout or post-sweep code edits bypassing codeTreeSha
test('Target 2 unified RECORD_PATHS and AFTER_SWEEP keep merge-gate and closeout in lockstep while faulting code edits', () => {
	const { AFTER_SWEEP, CLOSEOUT_RECORD_PATHS, GATE_RECORD_PATHS, bindKey, sweepBindFaults } = getExports();
	const expectedLedgerPaths = [
		'docs/ledger/runs.jsonl',
		'docs/ledger/findings.jsonl',
		'docs/ledger/asks.jsonl',
		'docs/ledger/findings.jsonl.archive.json',
		'docs/ledger/asks.jsonl.archive.json',
		'docs/ledger/archive/findings.jsonl.gz',
		'docs/ledger/archive/asks.jsonl.gz',
	];
	const gatePaths = GATE_RECORD_PATHS('2.6.2');
	const closeoutPaths = CLOSEOUT_RECORD_PATHS('2.6.2');
	assert.deepEqual(gatePaths, closeoutPaths, 'merge-gate and closeout RECORD_PATHS must be identical');
	assert.equal(new Set(gatePaths).size, gatePaths.length, 'RECORD_PATHS has no duplicates');
	assert.equal(new Set(AFTER_SWEEP).size, AFTER_SWEEP.length, 'AFTER_SWEEP has no duplicates');
	for (const p of expectedLedgerPaths) {
		assert.ok(gatePaths.includes(p), `RECORD_PATHS must include ${p}`);
		assert.ok(AFTER_SWEEP.includes(p), `AFTER_SWEEP must include ${p}`);
	}

	kitTemp.sessionRoot();
	const repo = kitTemp.makeTemp('drift-record-paths-');
	const gitRun = (...a) => safeGit(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	const git = (...a) => {
		const r = gitRun(...a);
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const write = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
		fs.writeFileSync(path.join(repo, rel), text, 'utf8');
	};
	git('init', '-q', '-b', 'main');
	write('VERSION', '2.6.1\n');
	write('src.mjs', 'export const v = 1;\n');
	git('add', '-A');
	git('commit', '-qm', 'base');
	const base = git('rev-parse', 'HEAD');

	write('VERSION', '2.6.2\n');
	write('src.mjs', 'export const v = 2;\n');
	git('add', '-A');
	git('commit', '-qm', 'swept');
	const sweepSha = git('rev-parse', 'HEAD');
	const beforeBind = bindKey(gitRun, sweepSha, base);

	// Post-sweep ledger & archive updates keep codeTreeSha identical and sweepBindFaults clean
	for (const p of expectedLedgerPaths) write(p, '{}\n');
	git('add', '-A');
	git('commit', '-qm', 'post-sweep ledger updates');
	const ledgerHead = git('rev-parse', 'HEAD');
	assert.equal(bindKey(gitRun, ledgerHead, base).codeTreeSha, beforeBind.codeTreeSha);
	assert.deepEqual(sweepBindFaults({ git: gitRun, head: ledgerHead, sweepSha, baseRef: base }).faults, []);

	// R16 F2: near-miss ledger paths, mixed ledger+code commits, and code renamed into ledger paths MUST fault sweepBindFaults.
	for (const nearMiss of ['docs/ledger/runs.jsonl.bak', 'docs/ledger/other.jsonl', 'docs/ledger/archive/x.gz']) {
		write(nearMiss, 'sneaky\n');
		git('add', '-A');
		git('commit', '-qm', `near miss ${nearMiss}`);
		const nmHead = git('rev-parse', 'HEAD');
		assert.notEqual(bindKey(gitRun, nmHead, base).codeTreeSha, beforeBind.codeTreeSha, `${nearMiss} must move codeTreeSha`);
		const nmFaults = sweepBindFaults({ git: gitRun, head: nmHead, sweepSha, baseRef: base }).faults.join('\n');
		assert.ok(nmFaults.includes(nearMiss), `near-miss path ${nearMiss} must fault sweepBindFaults`);
		git('reset', '--hard', ledgerHead);
	}

	// Post-sweep mixed ledger + code edit still moves codeTreeSha and faults sweepBindFaults
	write('docs/ledger/runs.jsonl', '{}\n{}\n');
	write('src.mjs', 'export const v = 3;\n');
	git('add', '-A');
	git('commit', '-qm', 'post-sweep mixed ledger and code edit');
	const codeHead = git('rev-parse', 'HEAD');
	assert.notEqual(bindKey(gitRun, codeHead, base).codeTreeSha, beforeBind.codeTreeSha);
	const faults = sweepBindFaults({ git: gitRun, head: codeHead, sweepSha, baseRef: base }).faults.join('\n');
	assert.match(faults, /src\.mjs/);
	assert.match(faults, /code tree/);
});
