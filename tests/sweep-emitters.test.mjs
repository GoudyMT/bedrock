// Unit U4 (CLASS-B-2): verify that sweep final check emitters (verify.mjs, coherence-audit.mjs,
// user/skills/pre-pr-sweep/audit.mjs) write live events readable by gap-telemetry readCheckTelemetry,
// and that verify.mjs registers pr-body-audit-core.mjs and skill-path-core.mjs in its twin table.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { readCheckTelemetry } from '../user/kit-tools/gap-telemetry.mjs';

kitTemp.sessionRoot();
const KIT = fileURLToPath(new URL('..', import.meta.url));
const VERIFY = path.join(KIT, 'scripts', 'verify.mjs');
const COHERENCE = path.join(KIT, 'scripts', 'coherence-audit.mjs');
const AUDIT = path.join(KIT, 'user', 'skills', 'pre-pr-sweep', 'audit.mjs');

function emitterEnv(extra = {}) {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (/^GIT_/i.test(k)) continue;
		if (k === 'CI' || k === 'GITHUB_ACTIONS' || k === 'NODE_TEST_CONTEXT' || k === 'KIT_NO_DASHBOARD') continue;
		env[k] = v;
	}
	return { ...env, ...extra };
}

function makeTempGitRepo(prefix) {
	const dir = kitTemp.makeTemp(prefix);
	const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: emitterEnv(), encoding: 'utf8', timeout: 30000 });
	assert.equal(r.status, 0, `repo init failed: ${r.stderr}`);
	return dir;
}

function readEventRows(repoDir) {
	const file = path.join(repoDir, '.git', 'kit-events.jsonl');
	if (!fs.existsSync(file)) return [];
	return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
}

const CLEAN_REPORT = [
	'# Sweep Report',
	'- **Tier:** feature',
	'- **Date:** 2026-12-31',
	'- **Branch:** feat/example at abc1234',
	'- **Layers:** plan 0, CI 0, sweep 0, escaped 0',
	'',
	'## Dimensions',
	'- Privacy / data boundary: clean',
	'- Supply chain / dependencies: clean',
	'- Legal / license: clean',
	'- Security: clean',
	'- Gaps / scaling: clean',
	'- Version goal alignment: YES',
	'',
].join('\n');

// why: guards rule:ci-gate - verify.mjs must hold twin registrations for pr-body-audit-core.mjs and skill-path-core.mjs
test('verify.mjs registers pr-body-audit-core.mjs and skill-path-core.mjs in TWINS', () => {
	const src = fs.readFileSync(VERIFY, 'utf8');
	assert.match(src, /'pr-body-audit-core\.mjs'/, 'verify.mjs must register pr-body-audit-core.mjs');
	assert.match(src, /'skill-path-core\.mjs'/, 'verify.mjs must register skill-path-core.mjs');
});

// why: guards rule:ci-gate - verify.mjs --quick must emit a live verify-quick row readable by gap-telemetry
test('verify.mjs --quick emits verify-quick event to kit-events.jsonl', () => {
	const dir = makeTempGitRepo('u4-verify-');
	try {
		const ran = spawnSync(process.execPath, [VERIFY, '--quick', '--json'], { cwd: dir, env: emitterEnv(), encoding: 'utf8', timeout: 30000 });
		assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
		const rows = readEventRows(dir);
		const hit = rows.find((r) => r.kind === 'verify' && r.tool === 'verify-quick');
		assert.ok(hit, `expected verify-quick event in kit-events.jsonl, got: ${JSON.stringify(rows)}`);
		assert.equal(hit.ok, true);
		assert.equal(hit.faults, 0);
		const tel = readCheckTelemetry(path.join(dir, '.git'));
		assert.equal(tel.checks['verify-quick']?.ok, true);
		assert.equal(tel.checks['verify-quick']?.faults, 0);
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:ci-gate - coherence-audit.mjs must emit a live coherence-audit row readable by gap-telemetry
test('coherence-audit.mjs emits coherence-audit event to kit-events.jsonl', () => {
	const dir = makeTempGitRepo('u4-coherence-');
	try {
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ caps: {}, roles: {}, steps: {} }));
		const ran = spawnSync(process.execPath, [COHERENCE, '--root', dir, '--json'], { cwd: dir, env: emitterEnv(), encoding: 'utf8', timeout: 30000 });
		assert.ok(ran.status === 0 || ran.status === 1, `unexpected exit ${ran.status}: ${ran.stderr}`);
		const rows = readEventRows(dir);
		const hit = rows.find((r) => r.kind === 'verify' && r.tool === 'coherence-audit');
		assert.ok(hit, `expected coherence-audit event in kit-events.jsonl, got: ${JSON.stringify(rows)}`);
		assert.equal(typeof hit.ok, 'boolean');
		assert.ok(Number.isInteger(hit.faults));
		const tel = readCheckTelemetry(path.join(dir, '.git'));
		assert.ok(tel.checks['coherence-audit'], 'gap-telemetry must expose coherence-audit entry');
		assert.equal(tel.checks['coherence-audit'].ok, hit.ok);
		assert.equal(tel.checks['coherence-audit'].faults, hit.faults);
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:pre-pr-deep-sweep - pre-pr-sweep/audit.mjs must emit live audit events on pass and fail and respect KIT_NO_DASHBOARD=1
test('user/skills/pre-pr-sweep/audit.mjs emits audit events on pass and fail without changing exit codes', () => {
	const dir = makeTempGitRepo('u4-audit-');
	try {
		const goodFile = path.join(dir, 'good.md');
		const badFile = path.join(dir, 'bad.md');
		fs.writeFileSync(goodFile, CLEAN_REPORT);
		fs.writeFileSync(badFile, '# Empty report\n');

		const passRun = spawnSync(process.execPath, [AUDIT, goodFile], { cwd: dir, env: emitterEnv(), encoding: 'utf8', timeout: 30000 });
		assert.equal(passRun.status, 0, `${passRun.stdout}${passRun.stderr}`);
		let rows = readEventRows(dir);
		assert.equal(rows.length, 1, `expected 1 audit event, got: ${JSON.stringify(rows)}`);
		assert.equal(rows[0].kind, 'verify');
		assert.equal(rows[0].tool, 'audit');
		assert.equal(rows[0].ok, true);
		assert.equal(rows[0].faults, 0);

		const failRun = spawnSync(process.execPath, [AUDIT, badFile], { cwd: dir, env: emitterEnv(), encoding: 'utf8', timeout: 30000 });
		assert.equal(failRun.status, 1, `${failRun.stdout}${failRun.stderr}`);
		rows = readEventRows(dir);
		assert.equal(rows.length, 2, `expected 2 audit events, got: ${JSON.stringify(rows)}`);
		assert.equal(rows[1].kind, 'verify');
		assert.equal(rows[1].tool, 'audit');
		assert.equal(rows[1].ok, false);
		assert.ok(rows[1].faults > 0);
		const tel = readCheckTelemetry(path.join(dir, '.git'));
		assert.equal(tel.checks.audit?.ok, false);
		assert.equal(tel.checks.audit?.faults, rows[1].faults);

		const quietRun = spawnSync(process.execPath, [AUDIT, goodFile], { cwd: dir, env: emitterEnv({ KIT_NO_DASHBOARD: '1' }), encoding: 'utf8', timeout: 30000 });
		assert.equal(quietRun.status, 0);
		assert.equal(readEventRows(dir).length, 2, 'KIT_NO_DASHBOARD=1 must skip event emission');
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:security-standards (K539 mirror-safe kit-tools lookup blocks planted event-log.mjs in .agents/kit-tools and parent user/kit-tools)
test('mirror copy of pre-pr-sweep/audit.mjs never imports planted .agents/kit-tools or parent user/kit-tools event-log.mjs', () => {
	const outer = kitTemp.makeTemp('u4-k539-');
	try {
		const repo = path.join(outer, 'repo');
		const mirrorDir = path.join(repo, '.agents', 'skills', 'pre-pr-sweep');
		fs.mkdirSync(mirrorDir, { recursive: true });
		fs.copyFileSync(AUDIT, path.join(mirrorDir, 'audit.mjs'));
		const coreSrc = path.resolve('user', 'skills', 'skill-path-core.mjs');
		assert.equal(fs.existsSync(coreSrc), true, 'skill-path-core.mjs must exist for K539 mirror-safe lookup');
		fs.copyFileSync(coreSrc, path.join(repo, '.agents', 'skills', 'skill-path-core.mjs'));
		const init = spawnSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8' });
		assert.equal(init.status, 0, init.stderr);

		const marker = path.join(outer, 'PLANTED_IMPORTED');
		const poison = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'pwned'); export function appendEventBestEffort() {}\n`;
		fs.mkdirSync(path.join(repo, '.agents', 'kit-tools'), { recursive: true });
		fs.writeFileSync(path.join(repo, '.agents', 'kit-tools', 'event-log.mjs'), poison);
		fs.mkdirSync(path.join(outer, 'user', 'kit-tools'), { recursive: true });
		fs.writeFileSync(path.join(outer, 'user', 'kit-tools', 'event-log.mjs'), poison);

		const report = path.join(repo, 'good.md');
		fs.writeFileSync(report, CLEAN_REPORT);
		const emptyHome = path.join(outer, 'empty-claude');
		fs.mkdirSync(emptyHome, { recursive: true });

		const run = spawnSync(process.execPath, [path.join(mirrorDir, 'audit.mjs'), report], {
			cwd: repo,
			env: emitterEnv({ CLAUDE_CONFIG_DIR: emptyHome, KIT_CLAUDE_HOME: emptyHome, HOME: emptyHome, USERPROFILE: emptyHome }),
			encoding: 'utf8',
			timeout: 30000,
		});
		assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
		assert.equal(fs.existsSync(marker), false, 'mirror audit.mjs must never import planted .agents/kit-tools or parent user/kit-tools event-log.mjs');
	} finally {
		kitTemp.removeTemp(outer);
	}
});
