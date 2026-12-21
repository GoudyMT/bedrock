// M4a-Pyramid tests (C1+C2 lexed slice parse gate, L0 <= 150L, L1 compressed index, L2 CAS).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const MOD = path.resolve('user/kit-tools/m4a-pyramid.mjs');

async function load(names = []) {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/m4a-pyramid.mjs does not exist yet');
	const m = await import(pathToFileURL(MOD).href);
	for (const n of names) assert.notEqual(m[n], undefined, `m4a-pyramid.mjs must export ${n}`);
	return m;
}

const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('m4a-pyramid-'));

function makeSampleModule(fnCount = 40) {
	const lines = [
		'// Sample module with strings, comments, regexes, and nested braces',
		'import fs from "node:fs";',
		'',
		'const BANNER = "not a } function { inside string";',
		'/* block comment with { unmatched brace and function fake() { */',
		'const RE = /\\{[a-z]+\\}/g;',
		'',
		'export class WidgetStore {',
		'\tconstructor(seed = { a: 1, b: 2 }) {',
		'\t\tthis.items = new Map();',
		'\t\tthis.seed = seed;',
		'\t}',
		'\tget(id) {',
		'\t\treturn this.items.get(id) || null;',
		'\t}',
		'}',
		'',
	];
	for (let i = 0; i < fnCount; i += 1) {
		lines.push(`export function computeStep_${i}(input = { k: "${i}" }, extra = 0) {`);
		lines.push(`\tconst tpl = \`step-\${input.k}-{\${extra}}\`;`);
		lines.push(`\tif (extra > 0) {`);
		lines.push(`\t\treturn tpl.length + ${i};`);
		lines.push(`\t}`);
		lines.push(`\treturn ${i};`);
		lines.push(`}`);
		lines.push('');
	}
	lines.push('export const finalHelper = (x, y = { z: 1 }) => {');
	lines.push('\tconst sum = x + y.z;');
	lines.push('\treturn sum * 2;');
	lines.push('};');
	lines.push('');
	return lines.join('\n');
}

function plantLink(dir, at) {
	const target = path.join(dir, 'link-target');
	if (process.platform === 'win32') fs.mkdirSync(target);
	else fs.writeFileSync(target, 'precious');
	try {
		fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'file');
	} catch (e) {
		if (e.code === 'EPERM' || e.code === 'EACCES') return null;
		throw e;
	}
	return target;
}

// why: catches shouldPyramid failing to trigger above 250 lines or 8192 bytes
test('shouldPyramid triggers above 250 lines or 8192 bytes', async () => {
	const m = await load(['shouldPyramid', 'THRESHOLD_LINES', 'THRESHOLD_BYTES', 'L0_MAX_LINES']);
	assert.equal(m.THRESHOLD_LINES, 250);
	assert.equal(m.THRESHOLD_BYTES, 8192);
	assert.equal(m.L0_MAX_LINES, 150);

	assert.equal(m.shouldPyramid('const a = 1;\n'.repeat(50)), false);
	assert.equal(m.shouldPyramid('const a = 1;\n'.repeat(251)), true);
	assert.equal(m.shouldPyramid('a'.repeat(8193)), true);
});

// why: catches lexSymbols mis-parsing strings, comments, or regexes or failing the slice parse gate
test('lexed symbol extractor skips params, strings, comments, regexes with eofDepth 0 and 100% slice parse gate', async () => {
	const m = await load(['lexSymbols', 'verifySliceParse', 'buildPyramid']);
	const src = makeSampleModule(40);
	const res = m.buildPyramid(src, { file: 'sample.mjs', verifySlices: true });

	assert.equal(res.needsPyramid, true);
	assert.equal(res.eofDepth, 0);
	assert.equal(res.missingCol0, 0);
	assert.ok(res.symbols.length >= 42, `expected >= 42 symbols, got ${res.symbols.length}`);
	assert.equal(res.parseGate.ok, true);
	assert.equal(res.parseGate.passed, res.parseGate.total);
	assert.equal(res.parseGate.fnPassed, res.parseGate.fnTotal);
	assert.ok(res.parseGate.fnTotal >= 40, `expected >= 40 functions, got ${res.parseGate.fnTotal}`);
	assert.ok(!res.symbols.some((s) => s.name === 'fake'), 'must not extract symbols from comments');
});

// why: catches L0 extraction exceeding the 150-line cap in head or mid mode
test('L0 extraction caps output to at most 150 lines in head and mid modes', async () => {
	const m = await load(['extractL0']);
	const src = makeSampleModule(50);
	const head = m.extractL0(src, { maxLines: 150, mode: 'head' });
	assert.ok(head.lineCount <= 150);
	assert.equal(head.startLine, 1);
	assert.equal(head.truncated, true);

	const mid = m.extractL0(src, { maxLines: 100, mode: 'mid' });
	assert.ok(mid.lineCount <= 100);
	assert.ok(mid.startLine > 1);
	assert.equal(mid.truncated, true);

	const clamped = m.extractL0(src, { maxLines: 999, mode: 'head' });
	assert.ok(clamped.lineCount <= 150, 'L0 must never exceed 150 lines even when caller asks for more');
});

// why: catches L1 index bloating past target compression or emitting non-ASCII bytes
test('L1 compressed index achieves high compression ratio and pure ASCII output', async () => {
	const m = await load(['buildPyramid']);
	const src = makeSampleModule(80);
	const res = m.buildPyramid(src, { file: 'big.mjs' });

	assert.ok(res.l1.bytes > 0);
	assert.ok(res.l1.bytes < res.bytes / 4, `expected strong L1 compression, got ${res.l1.bytes} vs ${res.bytes}`);
	assert.ok(res.l1.compressionRatio > 4);
	assert.ok(res.l1.reductionPct > 75);
	assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(res.l1.text), 'L1 index must be pure ASCII');
	assert.match(res.l1.text, /computeStep_0/);
	assert.match(res.l1.text, /WidgetStore/);
});

// why: catches L2 CAS serving corrupted blobs, wrong slices, or following symlinked blob files
test('L2 CAS stores, verifies exact sha256, serves exact slices, and rejects corrupted blobs or symlinks', async () => {
	const m = await load(['createCas', 'buildPyramid']);
	const dir = makeDir();
	const cas = m.createCas({ dir });
	const src = makeSampleModule(35);
	const res = m.buildPyramid(src, { file: 'cas-test.mjs', cas });

	const expectedHash = crypto.createHash('sha256').update(src, 'utf8').digest('hex');
	assert.equal(res.sha256, expectedHash);
	assert.equal(res.casHash, expectedHash);
	assert.equal(cas.has(expectedHash), true);
	assert.equal(cas.get(expectedHash), src);

	const firstFn = res.symbols.find((s) => s.name === 'computeStep_0');
	assert.ok(firstFn);
	const sliced = cas.slice(expectedHash, firstFn.startLine, firstFn.endLine);
	assert.match(sliced, /export function computeStep_0/);
	assert.equal(sliced.split('\n').length, firstFn.endLine - firstFn.startLine + 1);

	// Corrupt disk blob -> get must fail closed (null or throw)
	const blobPath = path.join(dir, `${expectedHash}.blob`);
	assert.ok(fs.existsSync(blobPath));
	fs.writeFileSync(blobPath, 'corrupted payload');
	assert.throws(() => cas.get(expectedHash), /CAS_HASH_MISMATCH|corrupt|mismatch/i);

	// Symlink in CAS dir -> must throw hookFault with exitCode 2
	const linkHash = 'a'.repeat(64);
	const linkPath = path.join(dir, `${linkHash}.blob`);
	const target = plantLink(dir, linkPath);
	if (target) {
		let err = null;
		try { cas.get(linkHash); } catch (e) { err = e; }
		assert.ok(err, 'symlink CAS blob must be refused');
		assert.equal(err.exitCode, 2);
		assert.equal(err.hookFault, true);
	}
});

// why: catches unbalanced braces slipping past buildPyramid with eofDepth 0
test('slice parse gate detects unbalanced braces or syntax errors', async () => {
	const m = await load(['buildPyramid']);
	const broken = 'export function bad(x) {\n\treturn x + ;\n';
	const res = m.buildPyramid(broken, { file: 'broken.mjs', verifySlices: true });
	assert.notEqual(res.eofDepth, 0);
});


// why: catches balanced-brace syntax errors passing the slice gate or valid ESM kit-tools failing it
test('slice parse gate rejects balanced-brace syntax errors and accepts ESM import.meta, top-level await, and real kit-tools', async () => {
	const m = await load(['buildPyramid', 'lexSymbols']);
	const broken = 'export function bad(x) {\n\treturn x + ;\n';
	const resBroken = m.buildPyramid(broken, { file: 'broken.mjs', verifySlices: true });
	assert.equal(resBroken.parseGate.ok, false);

	const balancedBroken = 'export function badSyntax(x) {\n\treturn x + ;\n}\n';
	const resBal = m.buildPyramid(balancedBroken, { file: 'balanced-broken.mjs', verifySlices: true });
	assert.equal(resBal.eofDepth, 0);
	assert.equal(resBal.parseGate.ok, false);
	assert.ok(resBal.parseGate.failures.length > 0, 'balanced-brace syntax error must produce parseGate failures');

	const esmSrc = [
		'export const here = import.meta.url;',
		'export const loaded = await Promise.resolve(42);',
		'export const tpl = `semi; inside; template\nsecond line`;',
		'export function okFn() { return here + loaded + tpl; }',
	].join('\n');
	const resEsm = m.buildPyramid(esmSrc, { file: 'esm-sample.mjs', verifySlices: true });
	assert.equal(resEsm.eofDepth, 0);
	assert.equal(resEsm.missingCol0, 0);
	assert.equal(resEsm.parseGate.ok, true, JSON.stringify(resEsm.parseGate.failures));
	assert.equal(resEsm.parseGate.passed, resEsm.parseGate.total);

	const missed = m.lexSymbols('export default { a: 1 };\nexport { a };\n');
	assert.equal(missed.missingCol0, 2);

	for (const rel of ['user/kit-tools/builder-model.mjs', 'user/kit-tools/gate-plan.mjs', 'user/kit-tools/cache-keeper.mjs']) {
		const fp = path.resolve(rel);
		if (!fs.existsSync(fp)) continue;
		const src = fs.readFileSync(fp, 'utf8');
		const p = m.buildPyramid(src, { file: rel, verifySlices: true });
		assert.equal(p.eofDepth, 0, `${rel} eofDepth must be 0`);
		assert.equal(p.parseGate.ok, true, `${rel} parseGate failed: ${JSON.stringify(p.parseGate.failures)}`);
	}
});

// why: catches CRLF vs LF symbol SHA drift or unrelated churn mutating a symbol's 64-hex SHA in lexSymbols
test('U1 lexSymbols normalizes CRLF to LF pre-lex and emits stable 64-hex sha256 per symbol', async () => {
	const m = await load(['lexSymbols']);
	const lfSrc = [
		'export function alpha(x) {',
		'\treturn x + 1;',
		'}',
		'',
		'export function beta(y) {',
		'\treturn y * 2;',
		'}',
		'',
	].join('\n');
	const crlfSrc = lfSrc.replace(/\n/g, '\r\n');
	const churnSrc = '// unrelated header comment\nconst UNRELATED = 99;\n\n' + lfSrc;

	const lf = m.lexSymbols(lfSrc);
	const crlf = m.lexSymbols(crlfSrc);
	const churn = m.lexSymbols(churnSrc);

	const sym = (res, name) => res.symbols.find((s) => s.name === name);
	const aLf = sym(lf, 'alpha');
	const aCrlf = sym(crlf, 'alpha');
	const aChurn = sym(churn, 'alpha');

	assert.ok(aLf && /^[0-9a-f]{64}$/.test(aLf.sha256), 'lexSymbols must emit 64-hex sha256 on each symbol');
	assert.equal(aCrlf.sha256, aLf.sha256, 'CRLF and LF must produce identical symbol sha256');
	assert.equal(aChurn.sha256, aLf.sha256, 'unrelated churn outside alpha must not change alpha sha256');
});
