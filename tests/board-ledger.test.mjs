// Build 6 U4: the one kit.config.json edit, the seeded ledgers, and opt-in hold calibration.
//
// Contract pinned here:
//   kit.config.json  caps adds ledgerRowBytes 512, ledgerMaxBytes 65536, ledgerKeepRecent 10 and keeps skill 14000;
//                    steps recall-gate and behaviour-gate bind const-list:scripts/recall.mjs#GATE_MODELS (floor kept);
//                    steps mine-rules is added; board holds the visual lock and dashboard settings.
//   docs/ledger/{runs,findings,list-moves,asks}.jsonl are seeded ASCII files that ledger.mjs check passes.
//   hold-check.mjs   exports EXEMPT_HOLD_IDS and evaluateCalibration(holds, observations), one row per hold:
//                    { id, tp, fp, tn, fn, exposures, fpRate, exempt, promoteReady, retirementCandidate }.
//                    observations is { <hold id>: { tp, fp, tn, fn, frictionMs, frictionBytes } }; exposures is
//                    tp + fp + tn + fn. CLI: --calibrate <stats.json> [kitDir] [--json] prints those rows.
//                    Importing the module runs nothing. The default CLI is unchanged (G3-4).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = path.join(SRC, 'user', 'kit-tools', 'ledger.mjs');
const HOLD_CHECK = path.join(SRC, 'user', 'kit-tools', 'hold-check.mjs');
const LEDGER_NAMES = ['runs.jsonl', 'findings.jsonl', 'list-moves.jsonl', 'asks.jsonl'];

const node = (cwd, args) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 60000, windowsHide: true });
const git = (dir, ...a) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
};
const write = (root, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
};

// why: guards rule:size-budgets - kit.config.json consolidates enforcers, ledger caps, and caps.skill 14000
// planted: {"file":"kit.config.json","was":"\"skill\": 14000","to":"\"skill\": 14001"}
test('U4 kit.config.json consolidates O4b const-list enforcers ledger caps and mine-rules preserving caps.skill 14000 -> U4-S1', () => {
	const config = JSON.parse(fs.readFileSync(path.join(SRC, 'kit.config.json'), 'utf8'));
	assert.equal(config.caps.ledgerRowBytes, 512, 'caps.ledgerRowBytes');
	assert.equal(config.caps.ledgerMaxBytes, 65536, 'caps.ledgerMaxBytes');
	assert.equal(config.caps.ledgerKeepRecent, 10, 'caps.ledgerKeepRecent');
	assert.equal(config.caps.skill, 14000, 'caps.skill');
	for (const step of ['recall-gate', 'behaviour-gate']) {
		assert.equal(config.steps[step].enforcer, 'const-list:scripts/recall.mjs#GATE_MODELS', `${step} enforcer`);
		assert.equal(config.steps[step].floor, 'claude-haiku-5-5', `${step} floor is claude-haiku-5-5 (v2.5.0 K198)`);
	}
	assert.deepEqual(config.steps['mine-rules'], { model: 'claude-haiku-5-5', effort: 'low', enforcer: 'script:scripts/mine-rules.mjs' });
	assert.deepEqual(config.board, {
		visualLockApproved: true,
		visualSpecRef: 'docs/plans/build-dashboard/LOCK-WRITEUP.md',
		visualSpecSha256: '0a4ae9ecffa25148b8525cc917f6ea4a7f0b860710302bc163d1a4b99e5c250a',
		viewMode: 'auto',
		autoStart: true,
		autoOpenBrowser: true,
		port: 4718,
		lanPort: 4719,
		postCloseoutGraceMs: 1800000,
		lanAllowed: false,
		cleanRunStreakTarget: 10,
		stream: 'on',
		memoryTab: 'on',
	});

	const dir = path.join(SRC, 'docs', 'ledger');
	for (const name of LEDGER_NAMES) {
		const file = path.join(dir, name);
		assert.ok(fs.existsSync(file), `docs/ledger/${name} is missing`);
		for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
			assert.ok(Buffer.byteLength(line) <= 512, `${name} holds a row over 512 bytes`);
			assert.ok([...line].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) <= 126), `${name} holds a non-ASCII row`);
		}
	}
	assert.ok(fs.existsSync(LEDGER), 'user/kit-tools/ledger.mjs is missing');
	const clean = node(SRC, [LEDGER, 'check', '--dir', dir]);
	assert.equal(clean.status, 0, clean.stdout + clean.stderr);
	const bad = kitTemp.makeTemp('ledger-seed-');
	for (const name of LEDGER_NAMES) write(bad, name, name === 'asks.jsonl' ? '{not json\n' : '');
	const refused = node(SRC, [LEDGER, 'check', '--dir', bad]);
	assert.ok(refused.status !== 0 && refused.status !== null, 'a corrupt ledger row passed the check');
	assert.match(refused.stdout + refused.stderr, /asks\.jsonl/);
});

// why: catches calibration that proposes retiring a security or high hold, or promotes a noisy one
// planted: {"file":"user/kit-tools/hold-check.mjs","was":"return mine.every((h) => h.mode === 'log') ? 'log' : 'enforce';","to":"return 'enforce';"}
// planted: {"file":"user/kit-tools/hold-check.mjs","was":"if (typeof hook !== 'string' || path.basename(hook) !== hook) return false;","to":"if (typeof hook !== 'string') return false;"}
test('U4 hold-check.mjs --calibrate evaluates retirementCandidate while exempting security and high-risk holds -> U4-S3', async () => {
	const hold = (id, tier, mode = 'enforce') => ({ id, hook: 'h.cjs', mode, tier });
	const holds = [
		hold('quiet-small', 'small'), hold('quiet-nine', 'small'), hold('quiet-free', 'small'), hold('noisy-small', 'small'),
		hold('useful-small', 'small'), hold('guard-high', 'high'), hold('guard-sec', 'security'), hold('ready-log', 'small', 'log'),
		hold('loud-log', 'small', 'log'), hold('young-log', 'small', 'log'), hold('ready-enforced', 'small'),
	];
	const seen = (tp, fp, tn, frictionMs = 0, frictionBytes = 0) => ({ tp, fp, tn, fn: 0, frictionMs, frictionBytes });
	const stats = {
		'quiet-small': seen(0, 0, 10, 5), 'quiet-nine': seen(0, 0, 9, 5), 'quiet-free': seen(0, 0, 12), 'noisy-small': seen(0, 3, 9),
		'useful-small': seen(1, 0, 20, 5), 'guard-high': seen(0, 2, 30, 5), 'guard-sec': seen(0, 2, 30, 5), 'ready-log': seen(18, 2, 0),
		'loud-log': seen(17, 3, 0), 'young-log': seen(19, 0, 0), 'ready-enforced': seen(18, 2, 0),
	};

	// G3-4: the default check keeps its contract.
	const kit = kitTemp.makeTemp('hold-cal-');
	git(kit, 'init', '-q', '-b', 'main');
	write(kit, 'user/kit-hooks/h.cjs', '// hook\n');
	write(kit, 'user/outside.cjs', '// not a hook folder\n');
	write(kit, 'user/kit-hooks/holds.json', JSON.stringify({ holds }));
	git(kit, 'add', '.');
	git(kit, 'commit', '-qm', 'holds');
	git(kit, 'tag', 'v1.0.0');
	assert.equal(node(kit, [HOLD_CHECK, kit]).status, 0, 'the unchanged holds pass');
	write(kit, 'user/kit-hooks/holds.json', JSON.stringify({ holds: holds.map((h) => (h.id === 'guard-high' ? { ...h, mode: 'log' } : h)) }));
	const softened = node(kit, [HOLD_CHECK, kit]);
	assert.equal(softened.status, 1, 'an enforced hold turned to log must fail');
	assert.match(softened.stderr, /guard-high/);
	write(kit, 'user/kit-hooks/holds.json', JSON.stringify({ holds: [...holds, { id: 'climb', hook: '../outside.cjs', mode: 'log', tier: 'small' }] }));
	const climbing = node(kit, [HOLD_CHECK, kit]);
	assert.equal(climbing.status, 1, 'a hook path that climbs out must fail');
	assert.match(climbing.stderr, /climb/);

	write(kit, 'user/kit-hooks/holds.json', JSON.stringify({ holds }));
	write(kit, 'stats.json', JSON.stringify(stats));
	const cli = node(kit, [HOLD_CHECK, '--calibrate', path.join(kit, 'stats.json'), kit, '--json']);
	assert.equal(cli.status, 0, cli.stdout + cli.stderr);
	const rowsOf = (out) => (Array.isArray(out) ? out : Array.isArray(out.rows) ? out.rows : Object.entries(out).map(([id, v]) => ({ id, ...v })));
	const byId = (rows) => new Map(rows.map((r) => [r.id, r]));

	// Importing runs no check: from a folder that is no repository, the import is silent and exits 0.
	const quiet = node(kitTemp.makeTemp('hold-import-'), ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(HOLD_CHECK).href)}); process.stdout.write('ok');`]);
	assert.equal(quiet.status, 0, quiet.stderr);
	assert.equal(quiet.stdout, 'ok');
	const mod = await import(pathToFileURL(HOLD_CHECK).href);
	assert.equal(typeof mod.evaluateCalibration, 'function', 'hold-check.mjs exports evaluateCalibration');
	assert.ok(mod.EXEMPT_HOLD_IDS, 'hold-check.mjs exports EXEMPT_HOLD_IDS');
	const [named] = [...mod.EXEMPT_HOLD_IDS];
	assert.equal(typeof named, 'string', 'EXEMPT_HOLD_IDS names at least one hold');

	for (const rows of [byId(rowsOf(JSON.parse(cli.stdout))), byId(rowsOf(mod.evaluateCalibration(holds, stats)))]) {
		const candidates = holds.map((h) => h.id).filter((id) => rows.get(id)?.retirementCandidate === true);
		assert.deepEqual(candidates, ['quiet-small', 'noisy-small']);
		assert.deepEqual(holds.map((h) => h.id).filter((id) => rows.get(id)?.promoteReady === true), ['ready-log']);
		assert.equal(rows.get('guard-high').exempt, true);
		assert.equal(rows.get('guard-sec').exempt, true);
		assert.equal(rows.get('quiet-small').exempt, false);
		const noisy = rows.get('noisy-small');
		assert.deepEqual([noisy.tp, noisy.fp, noisy.tn, noisy.fn, noisy.exposures], [0, 3, 9, 0, 12]);
		assert.equal(rows.get('ready-log').fpRate, 0.1);
	}
	const exempt = byId(rowsOf(mod.evaluateCalibration([hold(named, 'small')], { [named]: seen(0, 4, 40, 9) }))).get(named);
	assert.equal(exempt.exempt, true, `${named} is exempt by its id`);
	assert.equal(exempt.retirementCandidate, false);
});

// why: catches a shadow row carrying an evidence ref, running long or holding non-ASCII being read as valid telemetry
test('readShadowRows takes ASCII rows of at most 400 bytes with no evRef from triage-spans and b5b-shadow only', async () => {
	const board = await import(pathToFileURL(path.join(SRC, 'user', 'kit-tools', 'board.mjs')).href);
	assert.equal(typeof board.readShadowRows, 'function', 'board.mjs exports readShadowRows(file) -> { rows, faults }');
	const dir = kitTemp.makeTemp('ledger-shadow-');
	const at = '2026-12-01T00:00:00.000Z';
	const good = {
		'b5b-shadow.jsonl': { at, sess: 's1', model: 'claude-haiku-5-5', role: 'builder', tokens: 10, usd: 0.01, ok: true, canary: false },
		'triage-spans.jsonl': { at, spanId: 'sp1', status: 'open', ageMs: 5, stage: 'S1', canary: false },
	};
	for (const [name, row] of Object.entries(good)) {
		const read = (text) => { write(dir, name, text); return board.readShadowRows(path.join(dir, name)); };
		assert.deepEqual(read(`${JSON.stringify(row)}\n`), { rows: [row], faults: [] }, name);
		for (const [label, line] of [
			['an evRef key', JSON.stringify({ ...row, evRef: 'EVT-0001' })],
			['over 400 bytes', JSON.stringify({ ...row, at: 'x'.repeat(400) })],
			['non-ASCII', JSON.stringify({ ...row, at: String.fromCharCode(233) })],
			['not JSON', '{nope'],
		]) {
			const got = read(`${line}\n`);
			assert.deepEqual(got.rows, [], `${name}: ${label} was read`);
			assert.equal(got.faults.length, 1, `${name}: ${label} named no fault`);
		}
	}
	const outside = kitTemp.makeTemp('ledger-shadow-outside-');
	const linked = path.join(kitTemp.makeTemp('ledger-shadow-link-'), 'b5b-shadow.jsonl');
	fs.symlinkSync(outside, linked, 'junction');
	const got = board.readShadowRows(linked);
	assert.deepEqual(got.rows, []);
	assert.equal(got.faults.length, 1, 'a linked shadow file named no fault');
	assert.throws(() => board.readShadowRows(path.join(dir, 'runs.jsonl')), /runs\.jsonl/, 'a ledger is no shadow file');
});

// why: guards rule:visual-design-collaboration - dashboard lock uses committed writeup sha, ledger cap stays untouched, and kit-start.sh is retired
test('the dashboard lock is approved on the committed writeup sha, the ledger cap is untouched, and the shell start script is retired', async () => {
	const { createHash } = await import('node:crypto');
	const cfg = JSON.parse(fs.readFileSync(path.join(SRC, 'kit.config.json'), 'utf8'));
	const specPath = path.join(SRC, 'docs', 'plans', 'build-dashboard', 'LOCK-WRITEUP.md');
	assert.ok(fs.existsSync(specPath), 'LOCK-WRITEUP.md is committed');
	const bytes = fs.readFileSync(specPath);
	assert.ok(bytes.every((b) => b < 128), 'the writeup is pure ASCII');
	assert.doesNotMatch(bytes.toString('utf8'), /[A-Za-z]:[\\/]+(?:Users|home)|\/home\/|\bMax\b/, 'no host path or personal name');
	assert.equal(cfg.board.visualLockApproved, true);
	assert.equal(cfg.board.visualSpecRef, 'docs/plans/build-dashboard/LOCK-WRITEUP.md');
	assert.equal(cfg.board.visualSpecSha256, createHash('sha256').update(bytes).digest('hex'));
	assert.equal(cfg.board.autoOpenBrowser, true);
	assert.equal(cfg.caps.ledgerMaxBytes, 65536, 'the ledger cap stays as locked');
	assert.ok(Object.keys(cfg.retired.user).includes('kit-tools/kit-start.sh'), 'the shell start script leaves on upgrade');
});
