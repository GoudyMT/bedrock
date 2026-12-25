// U5 (#221-P5): the fleet failure harvester scripts/harvest-fleet-evals.mjs and its public corpus docs/evals/fleet-incidents.jsonl.
// The module does not exist when these tests are written, so each one proves the file is there before it imports it, and checks
// each export with typeof before calling it: a missing module or export fails on an assertion, never on a load error.
// No test here calls a model, reads the clock or reads a live ledger: every source is a fixture written to a temp folder.
//
// Shapes pinned here that the plan leaves open:
//   classifyRow(row)                  the fleet class ids a ledger, bus or event row falls in, sorted; [] for a clean row
//   loadJsonl(file)                   { rows, quarantined }; a symlink, a folder or a missing file throws
//   loadRejected(file)                { ids }, uppercase ids; a bad row throws
//   isRejected(row, rejected)         true on the row's id or ref, or the id as a whole word in its summary, any case
//   harvest({ sources, rejectedFile }) { counts, controls, scanned, quarantined, rejectedSkipped }
//   buildCorpus(result)               rows { id, stage, occurrences } then { id, control: true }
//   privacyFaults(text)               the labels of the privacy patterns the text trips; [] when clean
//   assertPublicRows(rows), serializeCorpus(rows)   throw on any row outside the public allowlist or any privacy fault
//   CLI                               --source <jsonl> (repeatable) --rejected <jsonl> --out <jsonl>; exit 0, 1 a fault, 2 bad arguments
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const KIT = fileURLToPath(new URL('..', import.meta.url));
const MOD = path.join(KIT, 'scripts', 'harvest-fleet-evals.mjs');
const INCIDENTS = path.join(KIT, 'scripts', 'eval-incidents.mjs');
const CORPUS = path.join(KIT, 'docs', 'evals', 'fleet-incidents.jsonl');

const CLASSES = ['FC-SHADOW', 'FC-CI-SKEW', 'FC-GUARD-PARITY', 'FC-TTY-HANG', 'FC-PR-BODY', 'FC-SHA-DRIFT'];
const STAGE_OF = { 'FC-SHADOW': 'diagnosis', 'FC-CI-SKEW': 'detection', 'FC-GUARD-PARITY': 'prevention', 'FC-TTY-HANG': 'prevention', 'FC-PR-BODY': 'detection', 'FC-SHA-DRIFT': 'diagnosis' };

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
const node = (args) => spawnSync(process.execPath, args, { cwd: KIT, env: cleanEnv(), encoding: 'utf8', timeout: 60000 });

function put(dir, name, text) {
	const file = path.join(dir, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	return file;
}

async function load() {
	assert.ok(fs.existsSync(MOD), 'scripts/harvest-fleet-evals.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
}
function need(mod, names) {
	for (const n of names) assert.equal(typeof mod[n], 'function', `harvest-fleet-evals.mjs must export the function ${n}`);
}

// One failing row per class, written the way the ledger, the hub bus and the event log word them.
const FAILING = {
	'FC-SHADOW': { id: 'f-shadow', kind: 'ruling', at: '2026-12-01T00:00:00Z', summary: 'pre-b6 shadow guard failed to fire: the shadow never enforced the rule' },
	'FC-CI-SKEW': { id: 'f-ci', kind: 'milestone', at: '2026-12-01T00:00:00Z', summary: 'CI flake on guard-prompts: local pass but CI red, a CI and local skew' },
	'FC-GUARD-PARITY': { id: 'f-parity', kind: 'verify', at: '2026-12-01T00:00:00Z', summary: 'guard parity gap: the installed hook diverged from the kit hook' },
	'FC-TTY-HANG': { kind: 'build-stage', stage: 'S3', detail: 'the pop-up prompt hung on a TTY and the build stalled' },
	'FC-PR-BODY': { id: 'f-body', kind: 'hotfix', at: '2026-12-01T00:00:00Z', summary: 'pr-body audit failed: stale PR body metrics sent to hotfix' },
	'FC-SHA-DRIFT': { id: 'f-sha', kind: 'verify', at: '2026-12-01T00:00:00Z', summary: 'base sha drift: a stale head SHA after the rebase' },
};
// Rows the harvester must never count: the clean kinds, a preflight, a passing build stage and a "0 drift" line.
const BENIGN = [
	{ id: 'b-relock', kind: 'relock', summary: 'Wave 3 relock: the shadow guard failed once and parity gap closed' },
	{ id: 'b-ack', kind: 'cmw_ack', summary: 'acked: CI flake, sha drift, pr-body failed' },
	{ id: 'b-ack2', kind: 'cmw-ack', summary: 'acked: CI flake, sha drift, pr-body failed' },
	{ id: 'b-pass', kind: 'CMW_PASS', summary: 'CMW PASS: the shadow never enforced the rule, a TTY hung' },
	{ id: 'b-pre', kind: 'preflight', summary: 'preflight: base sha drift and a parity gap' },
	{ id: 'b-stage', kind: 'build-stage', stage: 'pass', detail: 'a stale head SHA and a hung TTY prompt' },
	{ id: 'b-zero', kind: 'verify', summary: 'Verified: 0 SHA drift, 0 B3..B6 drift, 0 parity gap, 3/3 gates PASS' },
];

// why: catches the six fleet failure classes, a clean row or a benign kind being scored as a failure, and a bus row skipped
test('classifyRow puts each failing row in its one fleet class and leaves every benign or clean row out', async () => {
	const mod = await load();
	need(mod, ['classifyRow']);
	assert.deepEqual([...mod.FAILURE_CLASSES.map((c) => c.id)].sort(), [...CLASSES].sort(), 'exactly the six fleet failure classes');
	for (const c of mod.FAILURE_CLASSES) assert.equal(c.stage, STAGE_OF[c.id], `${c.id} is a ${STAGE_OF[c.id]} class`);
	for (const [cls, row] of Object.entries(FAILING)) assert.deepEqual(mod.classifyRow(row), [cls], `${cls} fixture`);
	for (const row of BENIGN) assert.deepEqual(mod.classifyRow(row), [], `benign fixture ${row.id}`);
	assert.deepEqual(mod.classifyRow({ id: 'x', kind: 'verify', summary: 'Verified 3/3 gates PASS, mirror parity ok' }), [], 'a passing parity line');
	// A hub bus row carries key and msg where a ledger row carries kind and summary.
	const bus = { id: 'e1', cls: 'C2', at: '2026-12-01T00:00:00Z', from: 'a', to: 'b', key: 'shadow-fail', msg: 'shadow guard never enforced the rule' };
	assert.deepEqual(mod.classifyRow(bus), ['FC-SHADOW'], 'a bus row is read by key and msg');
	for (const bad of [null, 7, 'text', [], {}]) assert.deepEqual(mod.classifyRow(bad), [], `a non-row ${JSON.stringify(bad)}`);
	// Only the structured fields count: a field outside kind, stage, detail, summary, key and msg is never read.
	assert.deepEqual(mod.classifyRow({ id: 'x', kind: 'verify', title: 'shadow guard failed, sha drift', summary: 'ok' }), []);
});

// why: catches a rejected idea leaking into the corpus: it must drop on id, ref or a whole-word summary mention, and fail closed
test('isRejected drops a row by id, ref or whole-word summary and loadRejected throws on a bad rejected file', async () => {
	const mod = await load();
	need(mod, ['loadRejected', 'isRejected']);
	const dir = kitTemp.makeTemp('u5-rejected-');
	const good = put(dir, 'rejected.jsonl', jsonl([{ id: 'M9', title: 't', reason: 'r', source: 's' }, { id: 'K35', title: 't', reason: 'r', source: 's' }]));
	const rejected = mod.loadRejected(good);
	const hit = (row) => mod.isRejected({ kind: 'verify', summary: 'sha drift', ...row }, rejected);
	assert.equal(hit({ id: 'M9' }), true, 'by id');
	assert.equal(hit({ id: 'x', ref: 'K35' }), true, 'by ref');
	assert.equal(hit({ id: 'x', summary: 'tracked as M9, the shadow guard failed' }), true, 'whole word in the summary');
	assert.equal(hit({ id: 'x', summary: 'k35 shadow guard failed' }), true, 'any case: the filter fails closed');
	assert.equal(hit({ id: 'M99', summary: 'M99 and M9x shadow guard failed' }), false, 'a longer id is not the rejected one');
	assert.equal(hit({ id: 'x', summary: 'a shadow guard failed' }), false, 'an unrelated row stays');
	for (const [name, text] of [['notjson', '{not json\n'], ['noid', jsonl([{ title: 'x' }])], ['emptyid', jsonl([{ id: '' }])], ['array', '[1]\n']]) {
		assert.throws(() => mod.loadRejected(put(dir, `${name}.jsonl`, text)), name);
	}
	assert.throws(() => mod.loadRejected(path.join(dir, 'missing.jsonl')), 'a missing rejected file');
});

// why: catches the harvester following a symlink, reading a folder, or crashing on a corrupt line instead of quarantining it
test('loadJsonl reads plain files only and quarantines corrupt lines instead of crashing', async () => {
	const mod = await load();
	need(mod, ['loadJsonl']);
	const dir = kitTemp.makeTemp('u5-load-');
	const file = put(dir, 'ledger.jsonl', `${JSON.stringify(FAILING['FC-SHADOW'])}\n{not json\n[1]\nnull\n"str"\n\n${JSON.stringify(FAILING['FC-SHA-DRIFT'])}\n`);
	const got = mod.loadJsonl(file);
	assert.equal(got.rows.length, 2, 'the two object rows');
	assert.equal(got.quarantined, 4, 'a corrupt line, an array, null and a string are quarantined; a blank line is not');
	assert.throws(() => mod.loadJsonl(dir), 'a folder');
	assert.throws(() => mod.loadJsonl(path.join(dir, 'missing.jsonl')), 'a missing file');
	let linked = null;
	try {
		linked = path.join(dir, 'link.jsonl');
		fs.symlinkSync(file, linked);
	} catch {
		linked = null;
	}
	if (linked) assert.throws(() => mod.loadJsonl(linked), 'a symlink');
});

// why: catches a corpus row that carries free text, a source reference or a stage outside the three, or occurrences miscounted
test('harvest counts each class once per row, drops rejected rows and builds only allowlisted corpus rows', async () => {
	const mod = await load();
	need(mod, ['harvest', 'buildCorpus', 'assertPublicRows']);
	const dir = kitTemp.makeTemp('u5-harvest-');
	const ledger = put(dir, 'ledger.jsonl', jsonl([
		FAILING['FC-SHADOW'], { ...FAILING['FC-SHADOW'], id: 'f-shadow-2' }, FAILING['FC-CI-SKEW'], FAILING['FC-GUARD-PARITY'],
		FAILING['FC-PR-BODY'], FAILING['FC-SHA-DRIFT'], ...BENIGN,
		{ id: 'M9', kind: 'ruling', summary: 'shadow guard failed, rejected idea M9' },
		{ id: 'r2', kind: 'ruling', ref: 'K35', summary: 'sha drift' },
	]));
	const events = put(dir, 'kit-events.jsonl', `${jsonl([FAILING['FC-TTY-HANG']])}{broken\n`);
	const rejectedFile = put(dir, 'rejected.jsonl', jsonl([{ id: 'M9' }, { id: 'K35' }]));
	const result = mod.harvest({ sources: [ledger, events], rejectedFile });
	assert.deepEqual(result.counts, { 'FC-SHADOW': 2, 'FC-CI-SKEW': 1, 'FC-GUARD-PARITY': 1, 'FC-TTY-HANG': 1, 'FC-PR-BODY': 1, 'FC-SHA-DRIFT': 1 });
	assert.equal(result.rejectedSkipped, 2, 'the two rejected-idea rows');
	assert.equal(result.quarantined, 1, 'the broken event line');
	assert.equal(result.controls, BENIGN.length, 'each clean row is one control candidate');
	const rows = mod.buildCorpus(result);
	const incidents = rows.filter((r) => !r.control);
	const controls = rows.filter((r) => r.control);
	assert.deepEqual(incidents.map((r) => r.id).sort(), [...CLASSES].sort());
	for (const r of incidents) {
		assert.deepEqual(Object.keys(r).sort(), ['id', 'occurrences', 'stage'], `${r.id} holds only id, stage and occurrences`);
		assert.equal(r.stage, STAGE_OF[r.id]);
		assert.equal(r.occurrences, result.counts[r.id]);
	}
	assert.ok(controls.length >= 1 && controls.length <= 12, 'one to twelve controls');
	for (const r of controls) assert.deepEqual(Object.keys(r).sort(), ['control', 'id'], 'a control holds only id and control');
	assert.ok(controls.every((r) => r.control === true));
	assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, 'every id is unique');
	mod.assertPublicRows(rows);
	assert.throws(() => mod.harvest({ sources: [path.join(dir, 'missing.jsonl')], rejectedFile }), 'a missing source');
	assert.throws(() => mod.harvest({ sources: [ledger], rejectedFile: path.join(dir, 'missing.jsonl') }), 'a missing rejected file');
	assert.throws(() => mod.harvest({ sources: [], rejectedFile }), 'no source');
	const junk = put(dir, 'junk.jsonl', '{not json\nnull\n');
	assert.throws(() => mod.harvest({ sources: [junk], rejectedFile }), 'a source with no readable row proves nothing');
});

// why: catches assertPublicRows letting free text, sourceRefs, a private id or a bad stage into the public corpus
test('assertPublicRows and serializeCorpus refuse any row outside the public allowlist', async () => {
	const mod = await load();
	need(mod, ['assertPublicRows', 'serializeCorpus']);
	const inc = { id: 'FC-SHADOW', stage: 'diagnosis', occurrences: 3 };
	const ctl = { id: 'CTL-01', control: true };
	mod.assertPublicRows([inc, ctl]);
	const bad = [
		[{ ...inc, sourceRefs: ['ledger:L1'] }, 'sourceRefs'],
		[{ ...inc, summary: 'free text' }, 'free text'],
		[{ id: 'FC-SHADOW', stage: 'diagnosis' }, 'no occurrences'],
		[{ ...inc, occurrences: 0 }, 'zero occurrences'],
		[{ ...inc, occurrences: 1.5 }, 'fractional occurrences'],
		[{ ...inc, stage: 'guesswork' }, 'a stage outside the three'],
		[{ id: 'FC-UNKNOWN', stage: 'detection', occurrences: 1 }, 'an id outside the six classes'],
		[{ id: 'CTL-01', control: false }, 'control must be true'],
		[{ ...ctl, flagged: false }, 'an extra key on a control'],
		[{ id: 'M9', control: true }, 'a control id outside CTL-nn'],
		['text', 'a string row'],
	];
	for (const [row, why] of bad) assert.throws(() => mod.assertPublicRows([row]), why);
	assert.throws(() => mod.assertPublicRows([inc, { ...ctl }, { ...ctl }]), 'a repeated id');
	const text = mod.serializeCorpus([inc, ctl]);
	assert.equal(text, `${JSON.stringify(inc)}\n${JSON.stringify(ctl)}\n`, 'one compact JSON row per line, a final newline');
	assert.throws(() => mod.serializeCorpus([inc, { id: 'K35', control: true }]), 'a private id never serializes');
});

// why: catches the Tier-0 privacy scan missing a secret, path, email or private id shape in the bytes the harvester emits
test('privacyFaults trips on every secret, path, email and private-id shape and passes the clean corpus', async () => {
	const mod = await load();
	need(mod, ['privacyFaults']);
	const filler = 'a'.repeat(24);
	// Built from parts so this file holds no secret-shaped literal of its own.
	const leaks = {
		'sk-': ['sk', filler].join('-'),
		'ghp_': ['ghp', filler].join('_'),
		'gho_': ['gho', filler].join('_'),
		'ghu_': ['ghu', filler].join('_'),
		'ghs_': ['ghs', filler].join('_'),
		'ghr_': ['ghr', filler].join('_'),
		'github_pat_': ['github', 'pat', filler].join('_'),
		'AKIA': `AKIA${'A'.repeat(16)}`,
		'AIza': `AIza${filler}`,
		'xoxb': ['xoxb', '1234', filler].join('-'),
		'xoxp': ['xoxp', '1234', filler].join('-'),
		'jwt': ['eyJhbGciOiJI', 'eyJzdWIiOiIx', 'abcdefghij'].join('.'),
		'pem': ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
		'windows path': ['C:', 'Users', 'someone', 'work'].join('\\'),
		'posix home': ['', 'home', 'someone', 'work'].join('/'),
		'tmp path': '/tmp/scratch',
		'email': 'someone@example.com',
		'intake': 'Intake #221',
		'cmw': 'CMW_PASS',
		'k id': 'K198',
		'mcp': 'mcp:91d79f5f',
		'evt': 'EVT-0017',
	};
	for (const [label, text] of Object.entries(leaks)) {
		const faults = mod.privacyFaults(`{"id":"${text}"}\n`);
		assert.ok(Array.isArray(faults) && faults.length > 0, `${label} must trip the scan`);
	}
	assert.deepEqual(mod.privacyFaults(jsonl([{ id: 'FC-CI-SKEW', stage: 'detection', occurrences: 374 }, { id: 'CTL-12', control: true }])), []);
	assert.deepEqual(mod.privacyFaults(''), []);
});

// why: catches the CLI writing a corpus the eval scorer cannot read, writing before the scan, or touching its inputs
test('the CLI writes a public corpus that eval-incidents scores, and never touches its inputs', async () => {
	await load();
	const dir = kitTemp.makeTemp('u5-cli-');
	const rows = [FAILING['FC-SHADOW'], FAILING['FC-CI-SKEW'], FAILING['FC-GUARD-PARITY'], FAILING['FC-PR-BODY'], FAILING['FC-SHA-DRIFT'], ...BENIGN];
	const ledger = put(dir, 'in/ledger.jsonl', `${jsonl(rows)}{corrupt\n`);
	const events = put(dir, 'in/kit-events.jsonl', jsonl([FAILING['FC-TTY-HANG']]));
	const rejected = put(dir, 'in/rejected.jsonl', jsonl([{ id: 'M9' }]));
	const before = [ledger, events, rejected].map(sha);
	const out = path.join(dir, 'out', 'fleet-incidents.jsonl');
	fs.mkdirSync(path.dirname(out));
	const run = node([MOD, '--source', ledger, '--source', events, '--rejected', rejected, '--out', out]);
	assert.equal(run.status, 0, run.stderr);
	assert.deepEqual([ledger, events, rejected].map(sha), before, 'the inputs are read-only');
	assert.deepEqual(fs.readdirSync(path.dirname(out)), ['fleet-incidents.jsonl'], 'only the out file is written: no tmp file is left');
	const text = fs.readFileSync(out, 'utf8');
	const all = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
	const incidents = all.filter((r) => !r.control);
	assert.equal(incidents.length, 6, 'all six classes');
	assert.equal(/[^\x00-\x7f]/.test(text), false, 'pure ASCII');
	// The scorer takes incidents in one file and verdicts in another: the corpus splits into the two.
	const incidentsFile = put(dir, 'score/incidents.jsonl', jsonl(incidents));
	const resultsFile = put(dir, 'score/results.jsonl', jsonl(all.map((r) => (r.control ? { id: r.id, control: true, flagged: false } : { id: r.id, flagged: true }))));
	const score = node([INCIDENTS, '--check', '--incidents', incidentsFile, '--results', resultsFile, '--provider', 'p', '--model', 'claude-haiku-5-5', '--effort', 'low']);
	assert.equal(score.status, 0, score.stdout + score.stderr);
	// A rerun on the same inputs writes the same bytes: the corpus is reproducible.
	const again = path.join(dir, 'out', 'again.jsonl');
	assert.equal(node([MOD, '--source', ledger, '--source', events, '--rejected', rejected, '--out', again]).status, 0);
	assert.equal(fs.readFileSync(again, 'utf8'), text, 'same inputs, same bytes');
});

// why: catches a bad argument, an unreadable source or an empty harvest still writing an out file instead of failing closed
test('the CLI exits 2 on bad arguments and 1 with no out file on an unreadable or empty harvest', async () => {
	await load();
	const dir = kitTemp.makeTemp('u5-cli-bad-');
	const good = put(dir, 'ledger.jsonl', jsonl([FAILING['FC-SHADOW'], BENIGN[0]]));
	const rejected = put(dir, 'rejected.jsonl', jsonl([{ id: 'M9' }]));
	const out = path.join(dir, 'out.jsonl');
	assert.equal(node([MOD]).status, 2, 'no arguments');
	assert.equal(node([MOD, '--source', good, '--out', out]).status, 2, 'no rejected file: the filter is never optional');
	assert.equal(node([MOD, '--source', good, '--rejected', rejected]).status, 2, 'no out file');
	assert.equal(node([MOD, '--rejected', rejected, '--out', out]).status, 2, 'no source');
	assert.equal(node([MOD, '--nope']).status, 2, 'an unknown flag');
	assert.equal(node([MOD, '--source', path.join(dir, 'missing.jsonl'), '--rejected', rejected, '--out', out]).status, 1, 'a missing source');
	const noControl = put(dir, 'no-control.jsonl', jsonl([FAILING['FC-SHADOW']]));
	assert.equal(node([MOD, '--source', noControl, '--rejected', rejected, '--out', out]).status, 1, 'no clean control row: the scorer would refuse it');
	const noIncident = put(dir, 'no-incident.jsonl', jsonl([BENIGN[0]]));
	assert.equal(node([MOD, '--source', noIncident, '--rejected', rejected, '--out', out]).status, 1, 'no failure row');
	assert.equal(fs.existsSync(out), false, 'a failed run writes no out file');
});

// why: catches the committed fleet corpus carrying free text, a private id or a secret shape into a public repo
test('the committed corpus docs/evals/fleet-incidents.jsonl holds only the public allowlist and passes the privacy scan', async () => {
	const mod = await load();
	need(mod, ['assertPublicRows', 'privacyFaults']);
	assert.ok(fs.existsSync(CORPUS), 'docs/evals/fleet-incidents.jsonl does not exist yet');
	const text = fs.readFileSync(CORPUS, 'utf8');
	assert.equal(/[^\x00-\x7f]/.test(text), false, 'pure ASCII');
	assert.ok(text.endsWith('\n') && !text.includes('\r'), 'LF lines with a final newline');
	assert.deepEqual(mod.privacyFaults(text), [], 'no privacy fault');
	const rows = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
	mod.assertPublicRows(rows);
	const incidents = rows.filter((r) => !r.control);
	assert.ok(incidents.length >= 1 && rows.some((r) => r.control), 'at least one incident and one control');
	for (const r of incidents) {
		assert.ok(CLASSES.includes(r.id), `${r.id} is a fleet class`);
		assert.equal(r.stage, STAGE_OF[r.id]);
	}
	const inc = await import(pathToFileURL(INCIDENTS).href);
	assert.equal(inc.parseIncidents(jsonl(incidents)).length, incidents.length, 'eval-incidents reads the incident rows');
});

// why: guards rule:security-standards (catches the harvester gaining a dependency, a non-ASCII byte, a symlink-following read or an edit of the scorers)
test('the harvester source is zero-dependency, pure ASCII, lstat-guarded and leaves the two scorers alone', async () => {
	await load();
	const src = fs.readFileSync(MOD, 'utf8');
	assert.equal(/[^\x00-\x7f]/.test(src), false, 'pure ASCII');
	const specs = [...src.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
	for (const spec of specs) assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `import ${spec} is a node builtin or a kit file`);
	assert.ok(/\blstatSync\b/.test(src), 'inputs are checked with lstatSync');
	assert.equal(/\bfs\.(?:readFile|createReadStream)\b(?!Sync)/.test(src), false, 'no async or stream read that skips the lstat guard');
	const sibling = fs.readFileSync(INCIDENTS, 'utf8');
	assert.ok(sibling.includes('export function evaluateIncidents') && sibling.includes('export const STAGES'), 'eval-incidents.mjs keeps the exports the harvester consumes');
});
