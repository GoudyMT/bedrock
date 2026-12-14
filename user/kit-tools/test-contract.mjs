// The shared test contract for the kit's tools. The rules live in one place, user/kit-hooks/why-rule.cjs, which the
// write guard and the Antigravity adapter load as CommonJS; this module hands the same objects to the ES-module tools,
// so a tool and a hook never judge a test or a gate lock two ways.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wr = require('../kit-hooks/why-rule.cjs');

/** A contract hold as one springboard line (springboard-core.mjs): { lane?, holdKind?, surface?, what, where, fix, next }. */
export function formatContractHold(hold) {
	// Loaded only when asked, so a copy of this file alone still loads.
	return require('./springboard-core.mjs').formatSpringboard(hold);
}

// The four kinds a test can be: a flip it catches, a pinned text, a doc's wiring claim, a guard proof.
export const KINDS = ['behavioral', 'pin', 'wiring', 'guard'];

export const {
	TWINS, GRADED_FILES, GATE_LOCK_RE, isTestFile, whyFault, tests, testStarts, codeLines, kindFor, hasWeakBody, assertHelpers,
	lint, movedSame, normImports, worktreeTop, activeGateLock, lockHolds, shellWriteTargets, relTo, gateHold, heldKind,
	pathHold, contractCheck, couldBeNonJsTest, nonJsTestKind, lintNonJs, jsSkipFaults, unrecordedRun,
} = wr;
