// C2b: scripts/claim-anchor-lint.mjs holds a score claim to anchors[] of gate-anchors.json, and never reads seatLicences.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { lint, parseClaims } from '../scripts/claim-anchor-lint.mjs';

kitTemp.sessionRoot();
const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINT = path.join(KIT, 'scripts', 'claim-anchor-lint.mjs');
const DOC = {
	minK: 3,
	anchors: [{ provider: 'anthropic', model: 'claude-opus-5-5', k: 3, releaseMedian: 29, behaviourReleaseMedian: 17 }],
	seatLicences: [{ provider: 'xai', model: 'grok-4.7' }],
};

// why: guards rule:instruments-and-evals - catches the claim reader missing a claim, or reading one a line does not make
test('parseClaims reads each "<model> scored W/B at k=K" claim with its line number', () => {
	const claims = parseClaims('intro\nclaude-opus-5-5 scored 29/17 at k=3 and gemini-4-neon scored 28/16 at k=4\nno claim here\n');
	assert.deepEqual(claims, [
		{ line: 2, model: 'claude-opus-5-5', wording: 29, behaviour: 17, k: 3 },
		{ line: 2, model: 'gemini-4-neon', wording: 28, behaviour: 16, k: 4 },
	]);
	assert.deepEqual(parseClaims('scored 29/17 at k=3 with no model'), []);
});

// why: guards rule:instruments-and-evals - catches a claim passing with no anchor, a claim above its anchor, or a seat licence counting as an anchor
test('lint holds a claim to anchors[]: anchored passes, above the anchor or without one fails, a licence is no anchor', () => {
	assert.deepEqual(lint('claude-opus-5-5 scored 29/17 at k=3', DOC), []);
	assert.deepEqual(lint('claude-opus-5-5 scored 20/10 at k=3', DOC), [], 'below the anchor is fine');
	const high = lint('claude-opus-5-5 scored 30/17 at k=3', DOC, 'f.md');
	assert.equal(high.length, 1);
	assert.match(high[0], /^f\.md:1: .*claims 30\/17 at k=3.*anchor holds 29\/17 at k=3/);
	const lowK = lint('claude-opus-5-5 scored 29/17 at k=1', DOC);
	assert.equal(lowK.length, 1, 'k under minK fails');
	const highK = lint('claude-opus-5-5 scored 29/17 at k=5', DOC);
	assert.equal(highK.length, 1, 'k above the anchor fails');
	const licence = lint('grok-4.7 scored 29/17 at k=3', DOC);
	assert.equal(licence.length, 1);
	assert.match(licence[0], /no anchor in anchors\[\].*seat licence is not an anchor/);
	assert.match(lint('x', { seatLicences: DOC.seatLicences })[0], /no anchors list/);
});

// why: guards rule:instruments-and-evals - catches the CLI exiting 0 on a bad claim, or reading the real anchors file when told another
test('the CLI exits 1 on an unanchored claim, 0 on a clean file, 2 on bad usage, and takes --anchors', () => {
	const dir = kitTemp.makeTemp('claim-lint-');
	const anchors = path.join(dir, 'anchors.json');
	fs.writeFileSync(anchors, JSON.stringify(DOC));
	const good = path.join(dir, 'good.md');
	const bad = path.join(dir, 'bad.md');
	fs.writeFileSync(good, 'claude-opus-5-5 scored 29/17 at k=3\n');
	fs.writeFileSync(bad, 'grok-4.7 scored 29/17 at k=3\n');
	const run = (...args) => spawnSync(process.execPath, [LINT, ...args], { cwd: dir, encoding: 'utf8' });
	assert.equal(run(good, '--anchors', anchors).status, 0);
	const r = run(bad, '--anchors', anchors);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /no anchor in anchors\[\]/);
	assert.equal(run().status, 2);
	assert.equal(run(good, '--anchors', path.join(dir, 'missing.json')).status, 2);
});

// why: guards rule:instruments-and-evals - catches the script growing a non-ASCII character or an outside import (pure Node ESM, 0 dependencies)
test('the lint script is pure ASCII and imports only node: modules', () => {
	const text = fs.readFileSync(LINT, 'utf8');
	assert.ok(!/[^\x00-\x7f]/.test(text), 'no non-ASCII character');
	for (const m of text.matchAll(/^import .* from '([^']+)'/gm)) assert.match(m[1], /^node:/, `${m[1]} is a node: import`);
});
