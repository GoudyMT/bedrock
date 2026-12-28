// Speed and Flow U1: the preflight grammar is read by one zero-dependency module with no clock reads.
//
// Contract pinned here (user/kit-tools/plan-preflight-core.mjs), every export a pure function of its arguments:
//   parseContracts(text) -> { microPr, mustCoverIds: [id], checkE: [{ schema, producer, consumer, producer_fields, consumer_reads }] }
//   contractFaults(text) -> [string]   a "## Contracts" section owes "CI 6.1a:", "CI 6.1b:", "Budgets:",
//                                      "Pre-build Micro-PR:" and "mustCoverIds:"; a Check-E line may read no field
//                                      its producer does not write. A plan with no "## Contracts" section has none.
//   rolloverAccounting(text, deferred) -> { total, accounted, faults }   deferred is sweep.deferred[]; row n is "D<n>"
//                                      in "## Prior Rollover Accounting" | Ref | Disposition | Target |.
//   p0Faults({ unitIds, receipt }) -> { faults, overrides }   more than 15 units needs a P0 receipt
//                                      { id, severity: "P0", reason, approvedBy, addedUnitIds }.
//   releaseRow(jsonlText, version) -> row | null   one valid { at, tag, version } line of kit-release-checks.jsonl.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE = path.join(SRC, 'user', 'kit-tools', 'plan-preflight-core.mjs');
const load = async () => {
	assert.ok(fs.existsSync(CORE), 'user/kit-tools/plan-preflight-core.mjs is missing');
	return import(pathToFileURL(CORE).href);
};

const CONTRACTS = [
	'## Contracts', '',
	'- CI 6.1a: node --test tests/a.test.mjs',
	'- CI 6.1b: node scripts/test-run.mjs',
	'- Budgets: skill 14000 B',
	'- Pre-build Micro-PR: none',
	'- mustCoverIds: MC-1, MC-2',
	'- Check-E: schema=lock|producer=plan-check|consumer=guard-read|producer_fields=branch,baseSha|consumer_reads=branch',
	'',
];
const plan = (lines) => ['# Batch plan - x', '', ...lines, '## Units', ''].join('\n');

// why: catches the core module gaining a dependency or a clock read, so two runs on one plan disagree
// why: guards rule:kit-standards (zero-dep pure ASCII)
test('plan-preflight-core imports node built-ins only and reads no clock', async () => {
	await load();
	const src = fs.readFileSync(CORE, 'utf8');
	const specs = [...src.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
	assert.deepEqual(specs.filter((s) => !s.startsWith('node:') && s !== './safe-read.mjs'), [], 'a non built-in import');
	assert.doesNotMatch(src, /Date\.now|new Date\b|performance\.now|process\.hrtime|process\.uptime/, 'a clock read'); // pin: 1
	assert.ok([...src].every((c) => c.charCodeAt(0) < 128), 'the module is pure ASCII');
});

// why: catches a plan locking with a missing contract line, so its CI command or budget is never written
test('contractFaults names each missing Contracts key and passes a full section', async () => {
	const mod = await load();
	assert.deepEqual(mod.contractFaults(plan(CONTRACTS)), []);
	assert.deepEqual(mod.contractFaults(plan([])), [], 'a plan with no Contracts section has no contract fault');
	for (const key of ['CI 6.1a:', 'CI 6.1b:', 'Budgets:', 'Pre-build Micro-PR:', 'mustCoverIds:']) {
		const faults = mod.contractFaults(plan(CONTRACTS.filter((l) => !l.includes(key))));
		assert.ok(faults.some((f) => f.includes(key.replace(/:$/, ''))), `${key} missing was not named: ${JSON.stringify(faults)}`);
	}
	const parsed = mod.parseContracts(plan(CONTRACTS));
	assert.equal(parsed.microPr, 'none');
	assert.deepEqual(parsed.mustCoverIds, ['MC-1', 'MC-2']);
	assert.equal(parsed.checkE.length, 1);
	assert.equal(parsed.checkE[0].consumer, 'guard-read');
});

// why: catches a consumer reading a field its producer never writes, which only shows at run time
test('Check-E faults a consumer read that the producer fields do not hold', async () => {
	const mod = await load();
	const bad = CONTRACTS.map((l) => l.replace('consumer_reads=branch', 'consumer_reads=branch,planSha256'));
	const faults = mod.contractFaults(plan(bad));
	assert.equal(faults.length, 1, JSON.stringify(faults));
	assert.match(faults[0], /Check-E/);
	assert.match(faults[0], /planSha256/);
});

// why: catches deferred sweep rows from the last release being dropped without anyone deciding
test('rolloverAccounting denies an unaccounted deferred row and an unknown disposition', async () => {
	const mod = await load();
	const deferred = ['first deferred note', 'second deferred note', 'third deferred note'];
	const table = (rows) => plan(['## Prior Rollover Accounting', '', '| Ref | Disposition | Target |', '|---|---|---|', ...rows, '']);
	const full = mod.rolloverAccounting(table(['| D1 | carried | U1 |', '| D2 | deferred-horizon | later |', '| D3 | closed-invalid | - |']), deferred);
	assert.deepEqual(full, { total: 3, accounted: 3, faults: [] });
	const short = mod.rolloverAccounting(table(['| D1 | carried | U1 |', '| D3 | closed-invalid | - |']), deferred);
	assert.equal(short.accounted, 2);
	assert.ok(short.faults.some((f) => /\bD2\b/.test(f)), JSON.stringify(short.faults));
	const wrong = mod.rolloverAccounting(table(['| D1 | done | U1 |', '| D2 | carried | U1 |', '| D3 | carried | U1 |']), deferred);
	assert.equal(wrong.accounted, 2);
	assert.ok(wrong.faults.some((f) => /\bD1\b/.test(f)), JSON.stringify(wrong.faults));
	assert.equal(mod.rolloverAccounting(plan([]), deferred).faults.length >= 1, true, 'no section at all accounts nothing');
	assert.deepEqual(mod.rolloverAccounting(plan([]), []), { total: 0, accounted: 0, faults: [] });
});

// why: catches scope growing past fifteen units with no written P0 reason and no approver
test('p0Faults denies more than 15 units without a whole P0 receipt', async () => {
	const mod = await load();
	const ids = (n) => Array.from({ length: n }, (_, i) => `U${i + 1}`);
	const receipt = { id: 'P0-1', severity: 'P0', reason: 'a live hole', approvedBy: 'owner', addedUnitIds: ['U16'] };
	assert.deepEqual(mod.p0Faults({ unitIds: ids(15) }).faults, []);
	assert.match(mod.p0Faults({ unitIds: ids(16) }).faults.join(' '), /P0/);
	const ok = mod.p0Faults({ unitIds: ids(16), receipt });
	assert.deepEqual(ok.faults, []);
	assert.equal(ok.overrides.length, 1);
	assert.equal(ok.overrides[0].id, 'P0-1');
	const bad = [
		{ ...receipt, severity: 'P1' }, { ...receipt, reason: '' }, { ...receipt, approvedBy: '' }, { ...receipt, id: '' },
		{ ...receipt, addedUnitIds: [] }, { ...receipt, addedUnitIds: ['U99'] },
	];
	for (const r of bad) assert.ok(mod.p0Faults({ unitIds: ids(16), receipt: r }).faults.length, `accepted ${JSON.stringify(r)}`);
	assert.ok(mod.p0Faults({ unitIds: ids(17), receipt }).faults.length, 'the receipt covers one unit of the two past the cap');
});

// why: catches an oversized, non-ASCII or mismatched release line counting as a finished release
test('releaseRow takes a valid ASCII line of at most 512 bytes and no other', async () => {
	const mod = await load();
	const row = { at: '2026-01-01T00:00:00.000Z', tag: 'v1.2.3', version: '1.2.3' };
	const line = (o) => `${JSON.stringify(o)}\n`;
	assert.deepEqual(mod.releaseRow(`not json\n${line(row)}`, '1.2.3'), row);
	assert.equal(mod.releaseRow(line(row), '1.2.4'), null);
	assert.equal(mod.releaseRow(line({ ...row, tag: 'v9.9.9' }), '1.2.3'), null, 'tag and version disagree');
	assert.equal(mod.releaseRow(line({ ...row, version: '1.2', tag: 'v1.2' }), '1.2'), null, 'no semver');
	assert.equal(mod.releaseRow(line({ ...row, note: 'x'.repeat(512) }), '1.2.3'), null, 'over 512 bytes');
	assert.equal(mod.releaseRow(line({ ...row, note: String.fromCharCode(233) }), '1.2.3'), null, 'non-ASCII');
});

// why: catches #231-D PLAN_GATE_FILE_RE drifting from ci-digest GATE_FILE or missing evasive path spellings and fenced Gate approvals spoofs
test('#231-D: gateApprovalPlanFaults matches ci-digest GATE_FILE exactly, catches path evasions and fenced spoofs, and passes explicit gate-yes declarations', async () => {
	const mod = await load();
	const digestMod = await import(pathToFileURL(path.join(SRC, 'user', 'kit-tools', 'ci-digest.mjs')).href);
	assert.ok(mod.PLAN_GATE_FILE_RE instanceof RegExp, 'PLAN_GATE_FILE_RE must be exported');
	assert.equal(mod.PLAN_GATE_FILE_RE.source, digestMod.GATE_FILE.source, 'PLAN_GATE_FILE_RE must match ci-digest GATE_FILE source');
	assert.equal(mod.PLAN_GATE_FILE_RE.flags, digestMod.GATE_FILE.flags, 'PLAN_GATE_FILE_RE must match ci-digest GATE_FILE flags');
	assert.equal(mod.isPlannedGateFile('./scripts\\test-check.mjs'), true);
	assert.equal(mod.isPlannedGateFile('scripts/sub/../test-check.mjs'), true);
	assert.equal(mod.isPlannedGateFile('Scripts/Test-Check.mjs'), true);
	assert.equal(mod.canonicalPlannedGatePath('Scripts/Test-Check.mjs'), 'scripts/test-check.mjs');
	assert.equal(mod.isPlannedGateFile('.GitHub/Workflows/ci.yml'), true);
	assert.equal(mod.canonicalPlannedGatePath('.GitHub/Workflows/ci.yml'), '.github/workflows/ci.yml');
	assert.equal(mod.isPlannedGateFile('.github/workflows/ci.yml'), true);
	assert.equal(mod.isPlannedGateFile('nested/model-floors.json'), true);
	assert.equal(mod.isPlannedGateFile('src/keep.mjs'), false);

	const cleanNone = mod.gateApprovalPlanFaults('# Plan\n', [{ id: 'U1', files: ['src/keep.mjs'] }]);
	assert.deepEqual(cleanNone, { hits: [], faults: [], notes: [] });

	const rows = [{ id: 'U1', files: ['./scripts\\test-check.mjs'] }];
	const undeclared = mod.gateApprovalPlanFaults('# Plan\n', rows);
	assert.equal(undeclared.faults.length, 1);
	assert.match(undeclared.faults[0], /U1 \(scripts\/test-check\.mjs\).*Gate approvals:/);

	const fencedSpoof = mod.gateApprovalPlanFaults('# Plan\n```\nGate approvals: required for U1 (scripts/test-check.mjs) via ci-fix gate-yes\n```\n', rows);
	assert.equal(fencedSpoof.faults.length, 1);

	const commentSpoof = mod.gateApprovalPlanFaults('# Plan\n<!-- Gate approvals: required for U1 (scripts/test-check.mjs) via ci-fix gate-yes -->\n', rows);
	assert.equal(commentSpoof.faults.length, 1);

	const falseNone = mod.gateApprovalPlanFaults('# Plan\n- **Gate approvals:** none\n', rows);
	assert.equal(falseNone.faults.length, 1);
	assert.match(falseNone.faults[0], /disagrees with the units/);

	const partial = mod.gateApprovalPlanFaults(
		'# Plan\n- **Gate approvals:** required for U1 (`scripts/test-check.mjs`) via `ci-fix gate-yes`\n',
		[...rows, { id: 'U2', files: ['.github/workflows/ci.yml'] }],
	);
	assert.ok(partial.faults.some((f) => f.includes('omits unit U2')));
	assert.ok(partial.faults.some((f) => f.includes('omits GATE_FILE .github/workflows/ci.yml')));

	const valid = mod.gateApprovalPlanFaults('# Plan\n- **Gate approvals:** required for U1 (`scripts/test-check.mjs`) via `ci-fix gate-yes`\n', rows);
	assert.deepEqual(valid.faults, []);
	assert.equal(valid.notes.length, 1);
	assert.match(valid.notes[0], /gate-yes preflight: unit U1 touches GATE_FILE scripts\/test-check\.mjs/);
});
