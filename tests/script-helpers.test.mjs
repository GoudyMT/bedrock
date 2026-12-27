// Tests for scripts/script-helpers.mjs (#221-P6-CLEANUP-A Part 2: shared computeRowSha256).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { computeRowSha256 } from '../scripts/script-helpers.mjs';

function expectedHash(obj) {
	return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

// why: catches key-order drift in computeRowSha256 so top-level key insertion order never changes the 64-char hex digest
test('computeRowSha256 is deterministic and canonicalizes top-level key order', () => {
	const a = { z: 1, a: 'ok', m: true };
	const b = { m: true, z: 1, a: 'ok' };
	const c = { a: 'ok', m: true, z: 1 };

	const hA = computeRowSha256(a);
	const hB = computeRowSha256(b);
	const hC = computeRowSha256(c);

	assert.match(hA, /^[0-9a-f]{64}$/);
	assert.equal(hA, hB);
	assert.equal(hB, hC);
	assert.equal(hA, expectedHash({ a: 'ok', m: true, z: 1 }));
});

// why: guards rule:security-standards re-hashing a signed shadow row ignores the existing rowSha256 field without mutating the row
test('computeRowSha256 excludes rowSha256 field from digest', () => {
	const base = { at: '2026-12-26T00:00:00.000Z', lint: 'pass', recallRuns: 1 };
	const baseHash = computeRowSha256(base);
	const withSame = { ...base, rowSha256: baseHash };
	const withTampered = { ...base, rowSha256: '0'.repeat(64) };
	const withOther = { rowSha256: 'not-even-hex', recallRuns: 1, lint: 'pass', at: '2026-12-26T00:00:00.000Z' };

	assert.equal(computeRowSha256(withSame), baseHash);
	assert.equal(withSame.rowSha256, baseHash, 'input row must not be mutated in place');
	assert.equal(computeRowSha256(withTampered), baseHash);
	assert.equal(computeRowSha256(withOther), baseHash);
});

// why: catches regressions on null, undefined, empty object, and value-level edge cases matching forward-walk and order-lint
test('computeRowSha256 handles null, undefined, empty object, and edge values', () => {
	const emptyHash = expectedHash({});
	assert.equal(computeRowSha256(null), emptyHash);
	assert.equal(computeRowSha256(undefined), emptyHash);
	assert.equal(computeRowSha256({}), emptyHash);
	assert.equal(computeRowSha256({ rowSha256: 'a'.repeat(64) }), emptyHash);

	const row = {
		b: null,
		a: [1, 'two', false],
		d: { y: 2, x: 1 },
		c: undefined,
	};
	assert.equal(
		computeRowSha256(row),
		expectedHash({ a: [1, 'two', false], b: null, c: undefined, d: { y: 2, x: 1 } }),
	);
	// Different values must produce different digests.
	assert.notEqual(
		computeRowSha256({ a: 1 }),
		computeRowSha256({ a: '1' }),
	);
});
