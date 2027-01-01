// Intake #232-D -- Trust Rails (R10, Option C): Unit & adversarial tests for 4-Tier Trust Rails,
// Upstream-Only & Exec-Root Critical Seal, Subject-Test Inheritance, HIGH_BUCKETS / PROMOTED_HIGH_BUCKETS, and R4..R7 guarantees.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve('.');
const SG_PATH = path.join(REPO_ROOT, 'user', 'kit-tools', 'state-gate.mjs');
const TEST_CLAUDE_HOME = kitTemp.makeTemp('sg-claude-home-');
process.env.KIT_CLAUDE_HOME = TEST_CLAUDE_HOME;

let sg;
async function loadSg() {
  if (!sg) {
    assert.ok(fs.existsSync(SG_PATH), 'user/kit-tools/state-gate.mjs must exist');
    const mod = await import(pathToFileURL(SG_PATH).href);
    assert.equal(typeof mod.s6HmacKeyPath, 'function', 's6HmacKeyPath must be exported');
    sg = mod;
  }
  return sg;
}

const VALID_LEAN_PR_BODY = [
  '## Guide: update guide heading',
  '',
  'Clarify the guide heading text, no user-facing change.',
  '',
  '**Changes**',
  '- Update \x60docs/guide.md\x60 heading text.',
  '',
  '**Gates**',
  '- [x] Tests pass locally.',
  '- [x] Triage tier: privacy, supply chain, legal, code security, secrets or account information clean.',
  '',
  '**Notes** - No version bump due (no user-facing change).',
  '',
].join('\n');

function copyRegularDir(srcDir, dstDir, { exclude = new Set() } = {}) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || exclude.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyRegularDir(srcPath, dstPath, { exclude });
    else if (entry.isFile()) fs.copyFileSync(srcPath, dstPath);
  }
}

function mkRepo({ withHooks = false, projectHook = false, extraSetup = null } = {}) {
  const root = kitTemp.makeTemp('sg232d-r6-');
  const bare = path.join(root, 'origin.git');
  const dir = path.join(root, 'work');
  const claudeHomeRaw = path.join(root, 'claude-home');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(claudeHomeRaw, { recursive: true });
  const claudeHome = fs.realpathSync.native(claudeHomeRaw);
  assert.equal(cp.spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { encoding: 'utf8' }).status, 0);
  const g = (...a) => cp.spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-C', dir, ...a], { encoding: 'utf8' });
  assert.equal(g('init', '-q', '-b', 'main').status, 0);
  fs.mkdirSync(path.join(dir, 'docs', 'plans'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'results', 'k180'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests', 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests', 'ui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'user', 'kit-tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Kit\n');
  fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Guide\n');
  fs.writeFileSync(path.join(dir, 'docs', 'plans', 'locked-plan.md'), '# Owner-Locked Plan\n');
  fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.6.2-lock.md'), '# Owner-Locked Build\n');
  fs.writeFileSync(path.join(dir, 'docs', 'pr-body.md'), VALID_LEAN_PR_BODY);
  fs.writeFileSync(path.join(dir, 'reports', 'summary.md'), '# Summary\n');
  fs.writeFileSync(path.join(dir, 'results', 'k180', 'RESULT.md'), '# Result\n');
  fs.writeFileSync(path.join(dir, 'memory', 'MEMORY.md'), '# Memory Index\n');
  fs.writeFileSync(path.join(dir, 'rules', 'core.md'), '# Core\n');
  fs.copyFileSync(path.join(REPO_ROOT, 'tests', 'harness.mjs'), path.join(dir, 'tests', 'harness.mjs'));
  // Exclude build-totals.mjs so the unsealed sandbox keeps plan-drift.mjs HIGH while live REPO_ROOT stays CRITICAL.
  const CORE_KIT_TOOLS = [
    'gear-dispatch.mjs',
    'kit-tools-util-core.mjs',
    'agent-telemetry-discover.mjs',
    'trajectory-eval-core.mjs',
    'shift-left-check.mjs',
    'worktree-pool.mjs',
    'board.mjs',
    'stream-registry.mjs',
    'memory-core.mjs',
    'memory-kill.mjs',
    'plan-drift.mjs',
    'ledger.mjs',
    'event-log.mjs',
    'build-key.mjs',
    'closeout.mjs',
    'merge-gate.mjs',
    'contracts.mjs',
    'safe-read.mjs',
    'safe-spawn.cjs',
    'secret-patterns.mjs',
    'model-table.mjs',
    'tool-helpers.cjs',
    'kit-temp.cjs',
    'ci-fix-gates.mjs',
  ];
  const HOOK_KIT_TOOLS = [
    'state-gate.mjs',
    'spof20-core.cjs',
    'lock-core.cjs',
    'agent-markers.json',
    'safe-spawn.cjs',
    'tool-helpers.cjs',
    'safe-read.mjs',
  ];
  copyRegularDir(path.join(REPO_ROOT, 'user', 'kit-tools'), path.join(dir, 'user', 'kit-tools'), {
    exclude: new Set(['build-totals.mjs']),
  });
  // Stub build-totals.mjs so stage-scorecard.mjs resolves without importing plan-drift.mjs into the CRITICAL seal.
  fs.writeFileSync(path.join(dir, 'user', 'kit-tools', 'build-totals.mjs'), 'export function recordBuildRun() {}\n', 'utf8');
  for (const kt of CORE_KIT_TOOLS) {
    if (fs.existsSync(path.join(REPO_ROOT, 'user', 'kit-tools', kt))) {
      assert.ok(fs.existsSync(path.join(dir, 'user', 'kit-tools', kt)), `copyRegularDir copied ${kt}`);
    }
  }
  for (const f of HOOK_KIT_TOOLS) {
    assert.ok(fs.existsSync(path.join(dir, 'user', 'kit-tools', f)), `copyRegularDir copied hook tool ${f}`);
  }
  for (const tf of ['gear-dispatch.test.mjs', 'worktree-pool.test.mjs', 'merge-gate.test.mjs', 'closeout.test.mjs']) {
    fs.copyFileSync(path.join(REPO_ROOT, 'tests', tf), path.join(dir, 'tests', tf));
  }
  fs.writeFileSync(
    path.join(dir, 'tests', 'trajectory-eval-core.test.mjs'),
    [
      "import { test } from './harness.mjs';",
      "import assert from 'node:assert/strict';",
      "import { evaluateTrajectory } from '../user/kit-tools/trajectory-eval-core.mjs';",
      '// why: verifies downstream MEDIUM trajectory-eval-core importing contracts.mjs',
      "test('evaluateTrajectory scores clean pass row', () => {",
      "  const res = evaluateTrajectory([{ outcome: 'pass' }]);",
      '  assert.equal(res.ok, true);',
      '  assert.equal(res.passCount, 1);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.cpSync(path.join(REPO_ROOT, 'project', '.claude'), path.join(dir, 'project', '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'docs', 'sample.test.mjs'), "import { test } from '../harness.mjs';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n// why: base docs test\ntest('base docs check', () => { assert.match(fs.readFileSync('docs/guide.md', 'utf8'), /Guide/); });\n");
  fs.writeFileSync(path.join(dir, 'tests', 'ui', 'board.test.mjs'), "import { test } from '../harness.mjs';\nimport assert from 'node:assert/strict';\n// why: base ui test\ntest('base ui check', () => { assert.equal(1 + 1, 2); });\n");
  if (typeof extraSetup === 'function') extraSetup(dir);
  if (withHooks) {
    fs.cpSync(path.join(REPO_ROOT, 'project', '.claude'), path.join(dir, '.claude'), { recursive: true });
    for (const rel of [path.join('.claude', 'owner-yes.cjs'), path.join('project', '.claude', 'owner-yes.cjs')]) {
      const oyPath = path.join(dir, rel);
      const oySrc = fs.readFileSync(oyPath, 'utf8');
      assert.ok(oySrc.includes('"{{CLAUDE_HOME}}"'), 'owner-yes.cjs template placeholder present');
      fs.writeFileSync(oyPath, oySrc.replace('"{{CLAUDE_HOME}}"', JSON.stringify(claudeHome)), 'utf8');
    }
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'test-integrity.mjs'), 'process.exit(0);\n');
    fs.mkdirSync(path.join(dir, '.githooks'), { recursive: true });
    fs.copyFileSync(
      projectHook
        ? path.join(REPO_ROOT, 'project', '.githooks', 'pre-push')
        : path.join(REPO_ROOT, '.githooks', 'pre-push'),
      path.join(dir, '.githooks', 'pre-push'),
    );
  }
  assert.equal(g('add', '-A').status, 0);
  assert.equal(g('commit', '-q', '-m', 'chore: base').status, 0);
  const baseSha = g('rev-parse', 'HEAD').stdout.trim();
  assert.equal(g('remote', 'add', 'origin', bare).status, 0);
  assert.equal(g('push', '-q', '-u', 'origin', 'main').status, 0);
  assert.equal(g('checkout', '-q', '-b', 'feat/allowlisted-test').status, 0);
  if (withHooks) {
    assert.equal(g('config', 'core.hooksPath', '.githooks').status, 0);
  }
  return { root, bare, dir, claudeHome, baseSha, g };
}

function seedOwnerPopUpYes(claudeHome, workDir, sessionId, actCmd) {
  const realWork = fs.realpathSync.native(workDir);
  const repoKey = path.resolve(realWork).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
  const projDir = path.join(claudeHome, 'projects', repoKey);
  fs.mkdirSync(projDir, { recursive: true });
  const q = 'Approve \x60' + actCmd + '\x60 in Bash?';
  const l1 = JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'toolu_p1', name: 'AskUserQuestion', input: { questions: [{ question: q, options: [{ label: 'Yes' }, { label: 'No' }] }] } }] },
  });
  const l2 = JSON.stringify({
    type: 'user',
    timestamp: new Date().toISOString(),
    permissionDecision: { decision: 'accept', source: 'user' },
    toolUseResult: { answers: { [q]: 'Yes' } },
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_p1' }] },
  });
  fs.writeFileSync(path.join(projDir, sessionId + '.jsonl'), l1 + '\n' + l2 + '\n', 'utf8');
}

function seedStandingPushGrant(claudeHome, sessionId, actCmd) {
  const grantId = crypto.randomBytes(16).toString('hex');
  const at = new Date().toISOString();
  const grantObj = {
    id: grantId,
    session: sessionId,
    provider: 'claude',
    conversationId: '',
    tool: 'Bash',
    act: actCmd,
    card: 'card-232d',
    at,
  };
  grantObj.hash = crypto.createHash('sha256')
    .update(JSON.stringify(['kit-grant/2', grantObj.id, grantObj.session, grantObj.provider, grantObj.conversationId, grantObj.tool, grantObj.act, grantObj.card, grantObj.at]))
    .digest('hex');
  const grantsDir = path.join(claudeHome, 'kit-grants');
  fs.mkdirSync(grantsDir, { recursive: true });
  fs.writeFileSync(path.join(grantsDir, grantId + '.json'), JSON.stringify(grantObj), 'utf8');
  return grantId;
}

function seedGate(dir, builderFamily = 'gemini', claudeHome = TEST_CLAUDE_HOME) {
  const gateDir = path.join(dir, '.git', 'kit-state-gate');
  fs.mkdirSync(gateDir, { recursive: true });
  const keyHex = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(gateDir, 'config.json'), JSON.stringify({ builderFamily }), 'utf8');
  const keyFile = sg.s6HmacKeyPath(dir, { claudeHome });
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, keyHex + '\n', 'utf8');
  return { gateDir, keyHex, keyFile };
}

function writeValidLedger(gateDir, { baseSha, keyHex, preFp, finalFp, files, s1Cmd = 'node --test tests/docs/sample.test.mjs', s4Cmd = 'node --test tests/docs/sample.test.mjs', anchor = 'docs/guide.md:1', s1Exit = 1 }) {
  const s6 = sg.signStage6Receipt({
    stage: 'S6:BLIND_XFAM_AUDIT',
    zeroContext: true,
    auditorFamily: 'claude',
    verdict: 'PASS',
    baseSha,
    treeFingerprint: finalFp,
  }, keyHex);
  const rows = [
    { stage: 'S1:ISSUE', command: s1Cmd, exitCode: s1Exit, treeFingerprint: preFp, classifiedTier: 'MEDIUM' },
    { stage: 'S2:ROOT_CAUSE', liveStateDump: 'verified live state mismatch', rootCauseAnchor: anchor, guesses: 0 },
    { stage: 'S3:SCOPED_FIX', files },
    { stage: 'S4:TESTS_CI_PARITY', command: s4Cmd, exitCode: 0, treeFingerprint: finalFp },
    { stage: 'S5:REAL_BASE_SIM', isolatedCopyPath: kitTemp.makeTemp('sim-s5-iso-'), baseSha, mockOnly: false, exitCode: 0, cleanedUp: true, treeFingerprint: finalFp },
    s6,
    { stage: 'S7:ZERO_CONFLICT', exitCode: 0, conflicts: 0, treeFingerprint: finalFp },
  ];
  fs.writeFileSync(path.join(gateDir, 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function baseAiGitEnv(extra = {}) {
  const env = { ...process.env, AI_AGENT: '1', KIT_LOAD_GUARD_OFF: '1', KIT_CLAUDE_HOME: TEST_CLAUDE_HOME };
  for (const k of ['KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'KIT_AUTONOMOUS_FIX', 'KIT_STATE_GATE_ARMED', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID']) {
    delete env[k];
  }
  const gitBinDir = path.dirname(cp.spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim());
  const bashDir = process.platform === 'win32' ? path.join(path.dirname(gitBinDir), 'bin') : '';
  if (bashDir && fs.existsSync(bashDir)) env.PATH = bashDir + path.delimiter + (env.PATH || '');
  return { ...env, ...extra };
}

// why: catches R6 4-Tier Trust Rails classifier regressions across LOW, MEDIUM, HIGH, CRITICAL, locked plans, upstream seal, and dynamic evasion
test('classifyTier and isTier0Protected enforce 4-tier Trust Rails, Locked Plans CRITICAL, Upstream-Only Critical Seal, Subject-Test Inheritance, and dynamic evasion fail-closed', async () => {
  const { OFFICIAL_NAME, TRUST_TIERS, AUTONOMOUS_DAY1_TIERS, HIGH_BUCKETS, PROMOTED_HIGH_BUCKETS, isCriticalManifestPath, isTier0ManifestPath, classifyTier, classifyPath, isTier0Protected } = await loadSg();
  assert.equal(OFFICIAL_NAME, 'Intake #232-D -- Trust Rails');
  assert.deepEqual(TRUST_TIERS, ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
  assert.deepEqual([...AUTONOMOUS_DAY1_TIERS], ['LOW', 'MEDIUM']);
  assert.deepEqual(Object.keys(HIGH_BUCKETS).sort(), ['factory-runners', 'memory']);
  assert.equal(PROMOTED_HIGH_BUCKETS.size, 0);

  const { dir, baseSha } = mkRepo();

  // 1. LOW (Autonomous Day 1)
  for (const low of [
    'README.md',
    'CHANGELOG.md',
    'NEW-PROJECT.md',
    'EXISTING-PROJECT.md',
    'LICENSE',
    'NOTICE',
    'docs/evals/lookup-questions.md',
    'results/k180/RESULT.md',
  ]) {
    assert.equal(classifyTier(low, REPO_ROOT), 'LOW', 'expected LOW: ' + low);
    assert.equal(isTier0Protected(low, REPO_ROOT), false, 'LOW must be autonomous Day 1: ' + low);
  }
  for (const lowSb of ['docs/guide.md', 'reports/summary.md', 'tests/docs/sample.test.mjs', 'tests/ui/board.test.mjs']) {
    assert.equal(classifyTier(lowSb, dir, { baseSha }), 'LOW', 'expected LOW in sandbox: ' + lowSb);
    assert.equal(isTier0Protected(lowSb, dir, { baseSha }), false);
  }

  // 2. MEDIUM (Autonomous Day 1) -- including downstream callers of contracts.mjs and safe-read.mjs!
  for (const med of [
    'user/kit-tools/trajectory-eval-core.mjs',
    'user/kit-tools/kit-generalize.mjs',
    'user/kit-tools/shift-left-check.mjs',
    'user/kit-tools/pr-size.mjs',
    'user/kit-tools/gear-dispatch.mjs',
    'user/kit-tools/spend-rollup.mjs',
    'scripts/claim-anchor-lint.mjs',
    'user/skills/tdd/SKILL.md',
    'project/.agents/skills/tdd/SKILL.md',
    'user/agents/builder.md',
    'project/_Templates/_PR Body Template.md',
    'tests/gear-dispatch.test.mjs',
    'tests/design-audit.test.mjs',
    'tests/claim-anchor-lint.test.mjs',
  ]) {
    assert.equal(classifyTier(med, REPO_ROOT), 'MEDIUM', 'expected MEDIUM: ' + med);
    assert.equal(isTier0Protected(med, REPO_ROOT), false, 'MEDIUM must be autonomous Day 1: ' + med);
  }
  assert.equal(classifyTier('tests/trajectory-eval-core.test.mjs', dir, { baseSha }), 'MEDIUM');

  // 3. HIGH (Owner-gated Day 1 -> Promotable Bucket Slot)
  for (const [hp, expectedBucket] of [
    ['memory/MEMORY.md', 'memory'],
    ['user/kit-tools/memory-dream.mjs', 'memory'],
    ['user/kit-tools/memory-eval.mjs', 'memory'],
    ['user/kit-tools/memory-adapters/generic.mjs', 'memory'],
    ['user/kit-tools/board.mjs', 'factory-runners'],
    ['user/kit-tools/worktree-pool.mjs', 'factory-runners'],
    ['user/kit-tools/pre-b6-engine.mjs', 'factory-runners'],
    ['user/kit-tools/lanes.mjs', 'factory-runners'],
    ['user/kit-tools/provider-socket.mjs', 'factory-runners'],
    ['scripts/ci-audit.mjs', 'factory-runners'],
    ['scripts/cutover-verify.mjs', 'factory-runners'],
    ['tests/worktree-pool.test.mjs', 'factory-runners'],
    ['tests/pre-b6-engine.test.mjs', 'factory-runners'],
  ]) {
    const info = classifyPath(hp, REPO_ROOT);
    assert.equal(info.tier, 'HIGH', 'expected HIGH: ' + hp);
    assert.equal(info.bucket, expectedBucket, 'expected bucket ' + expectedBucket + ' for ' + hp);
    assert.equal(info.autonomous, false, 'HIGH must be Owner-gated Day 1: ' + hp);
    assert.equal(isTier0Protected(hp, REPO_ROOT), true);
  }

  // 4. CRITICAL (Owner-only FOREVER -- including Locked Plans, Upstream-of-Critical, Workflow/Githook Exec-Roots, & approve.mjs!)
  assert.equal(isCriticalManifestPath('user/kit-tools/merge-gate.mjs'), true);
  assert.equal(isTier0ManifestPath('.githooks/pre-push'), true);
  assert.equal(isCriticalManifestPath('docs/plans/kit-autopilot.md'), true);
  assert.equal(isCriticalManifestPath('docs/builds/2.6.2-lock.md'), true);
  assert.equal(isCriticalManifestPath('user/skills/pre-pr-sweep/approve.mjs'), true);
  assert.equal(isCriticalManifestPath('user/skills/nested/sub/approve.mjs'), true);
  for (const crit of [
    'docs/plans/kit-autopilot.md',
    'docs/plans/next.md',
    'docs/builds/2.6.1.json',
    'docs/builds/2.6.2.md',
    'docs/ledger/runs.jsonl',
    'docs/migrations/1.0.0-coverage.md',
    'project/_Start Here.md',
    'project/_Active Plan.md',
    'project/_Working Memory.md',
    'project/_Loop Learnings.md',
    'project/_Master Roadmap.md',
    'project/_Session Log.md',
    'project/_State.json',
    'project/_List.jsonl',
    'project/_Decisions.jsonl',
    'user/kit-tools/merge-gate.mjs',
    'user/kit-tools/state-gate.mjs',
    'user/kit-tools/guard-rows.mjs',
    'user/kit-tools/contracts.mjs',
    'user/kit-tools/safe-read.mjs',
    'user/kit-tools/build-key.mjs',
    'user/kit-tools/build-totals.mjs',
    'user/kit-tools/plan-drift.mjs',
    'user/kit-tools/model-table.mjs',
    'user/kit-tools/unit-check.mjs',
    'user/kit-tools/recovery-rail.mjs',
    'user/kit-tools/code-map.mjs',
    'user/kit-tools/task-eta.mjs',
    'user/skills/pre-pr-sweep/approve.mjs',
    'project/.agents/skills/pre-pr-sweep/approve.mjs',
    'user/skills/pre-pr-sweep/slots.mjs',
    'user/kit-tools/audits/pr-body-audit.mjs',
    'scripts/pr-scope.mjs',
    'scripts/word-check.mjs',
    'scripts/script-helpers.mjs',
    'scripts/order-lint.mjs',
    'scripts/forward-walk.mjs',
    'scripts/slop-audit.mjs',
    'scripts/comment-label-check.mjs',
    'scripts/round-zero.mjs',
    'tests/merge-gate.test.mjs',
    'tests/closeout.test.mjs',
    'tests/edit-fence.test.mjs',
    'tests/kit-approve.test.mjs',
    'tests/ci-push-guard.test.mjs',
    'tests/kit-push-secrets.test.mjs',
    'tests/release-check.test.mjs',
    'tests/ci-test-integrity.test.mjs',
    'tests/settings-hardening.test.mjs',
    'tests/hook-tiers.test.mjs',
    'tests/state-gate.test.mjs',
    'tests/task-eta.test.mjs',
    'tests/nonexistent-phantom.test.mjs',
    'tests/harness.mjs',
    'tests/Docs/sample.test.mjs',
    'Tests/docs/sample.test.mjs',
    'Docs/guide.md',
    'docs/rule-enforcers.json',
    'docs/untagged-allowlist.json',
    'docs/AGENTS.md',
    'docs/sub/CLAUDE.local.md',
    'reports/model-floors.json',
    'rules/core.md',
    'standards/INDEX.md',
    'project/standards/security.md',
    'scripts/kit.mjs',
    'scripts/verify.mjs',
    'scripts/checks-manifest.mjs',
    'scripts/checks-manifest.json',
    'scripts/agy-ro-settings.json',
    'VERSION',
    '.kit/project-map.json',
    'project/.kit/size-baseline.json',
    '.gitignore',
    '.gitattributes',
    '.githooks/pre-push',
    '.claude/settings.json',
    'kit.config.json',
    'package.json',
    'unknown/file.txt',
    'docs/../rules/core.md',
    'docs\\guide.md',
    '/etc/passwd',
    'docs/bad\x00name.md',
  ]) {
    assert.equal(classifyTier(crit, REPO_ROOT), 'CRITICAL', 'must be CRITICAL: ' + crit);
    assert.equal(isTier0Protected(crit, REPO_ROOT), true);
  }
  assert.equal(classifyTier('docs/plans/locked-plan.md', dir, { baseSha }), 'CRITICAL');
  assert.equal(classifyTier('docs/builds/2.6.2-lock.md', dir, { baseSha }), 'CRITICAL');

  // 5. Proof (b): Upstream-Only Critical Seal (CRITICAL merge-gate.mjs -> upstream-mid.mjs -> upstream-leaf.mjs)
  fs.writeFileSync(path.join(dir, 'user', 'kit-tools', 'upstream-leaf.mjs'), 'export const leafVal = 42;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'user', 'kit-tools', 'upstream-mid.mjs'), "import { leafVal } from './upstream-leaf.mjs';\nexport const midVal = leafVal;\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'tests', 'upstream-leaf.test.mjs'), "import { test } from './harness.mjs';\nimport { leafVal } from '../user/kit-tools/upstream-leaf.mjs';\n// why: upstream leaf test\ntest('leaf', () => {});\n", 'utf8');
  // Before any CRITICAL file imports them, all three are MEDIUM!
  assert.equal(classifyTier('user/kit-tools/upstream-leaf.mjs', dir, { baseSha }), 'MEDIUM');
  assert.equal(classifyTier('user/kit-tools/upstream-mid.mjs', dir, { baseSha }), 'MEDIUM');
  assert.equal(classifyTier('tests/upstream-leaf.test.mjs', dir, { baseSha }), 'MEDIUM');

  // Once CRITICAL merge-gate.mjs imports upstream-mid.mjs, BOTH upstream-mid.mjs AND transitive upstream-leaf.mjs (and its test!) seal as CRITICAL!
  const origMergeGate = fs.readFileSync(path.join(dir, 'user', 'kit-tools', 'merge-gate.mjs'), 'utf8');
  fs.writeFileSync(path.join(dir, 'user', 'kit-tools', 'merge-gate.mjs'), "import './upstream-mid.mjs';\n" + origMergeGate, 'utf8');
  assert.equal(classifyTier('user/kit-tools/upstream-mid.mjs', dir, { baseSha }), 'CRITICAL');
  assert.equal(classifyTier('user/kit-tools/upstream-leaf.mjs', dir, { baseSha }), 'CRITICAL');
  assert.equal(classifyTier('tests/upstream-leaf.test.mjs', dir, { baseSha }), 'CRITICAL');
  fs.writeFileSync(path.join(dir, 'user', 'kit-tools', 'merge-gate.mjs'), origMergeGate, 'utf8');
  fs.rmSync(path.join(dir, 'user', 'kit-tools', 'upstream-leaf.mjs'));
  fs.rmSync(path.join(dir, 'user', 'kit-tools', 'upstream-mid.mjs'));
  fs.rmSync(path.join(dir, 'tests', 'upstream-leaf.test.mjs'));

  // 6. Proof (e): Adversarial Dynamic Evasions (import(expr), require(expr), eval, Function, vm.runInNewContext, unresolvable) -> CRITICAL!
  const origTraj = fs.readFileSync(path.join(dir, 'user', 'kit-tools', 'trajectory-eval-core.mjs'), 'utf8');
  for (const snippet of [
    '\nexport async function ev(p) { return await import(p); }\n',
    '\nexport function ev(x) { return require(x); }\n',
    "\nexport function ev() { return eval('1+1'); }\n",
    "\nexport function ev() { return new Function('return 1')(); }\n",
    "\nimport vm from 'node:vm';\nexport function ev() { return vm.runInNewContext('1'); }\n",
    "\nimport './does-not-exist-anywhere.mjs';\n",
  ]) {
    fs.writeFileSync(path.join(dir, 'user', 'kit-tools', 'trajectory-eval-core.mjs'), origTraj + snippet, 'utf8');
    assert.equal(classifyTier('user/kit-tools/trajectory-eval-core.mjs', dir, { baseSha }), 'CRITICAL', 'dynamic evasion must fail closed to CRITICAL: ' + snippet.trim());
    assert.equal(classifyTier('tests/trajectory-eval-core.test.mjs', dir, { baseSha }), 'CRITICAL', 'test importing tainted module must inherit CRITICAL');
  }
  fs.writeFileSync(path.join(dir, 'user', 'kit-tools', 'trajectory-eval-core.mjs'), origTraj, 'utf8');
  assert.equal(classifyTier('user/kit-tools/trajectory-eval-core.mjs', dir, { baseSha }), 'MEDIUM');

  // Adversarial Base+Head Stripped-Import Evasion: stripping CRITICAL imports from tests/merge-gate.test.mjs in PR diff stays CRITICAL!
  fs.writeFileSync(path.join(dir, 'tests', 'merge-gate.test.mjs'), "import { test } from './harness.mjs';\nimport '../user/kit-tools/gear-dispatch.mjs';\n// stripped merge-gate import\n", 'utf8');
  assert.equal(classifyTier('tests/merge-gate.test.mjs', dir, { baseSha }), 'CRITICAL');

  const linkPath = path.join(dir, 'docs', 'link-rules');
  fs.symlinkSync(path.join(dir, 'rules'), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(classifyTier('docs/link-rules/core.md', dir), 'CRITICAL');
});

// why: catches R6 (a) downstream MEDIUM tool importing contracts.mjs or safe-read.mjs being misclassified instead of passing S1..S7 Day-1
test('downstream MEDIUM tool importing contracts.mjs (trajectory-eval-core.mjs) stays MEDIUM and auto-passes S1..S7, pre-push, and --ci-classify Day-1', async () => {
  const { classifyTier, liveTreeFingerprint, verifySevenStageGate } = await loadSg();
  const { dir, bare, baseSha, g } = mkRepo({ withHooks: true, projectHook: false });
  const armedEnv = baseAiGitEnv({ KIT_AUTONOMOUS_FIX: '1' });
  const medFiles = ['tests/trajectory-eval-core.test.mjs', 'user/kit-tools/trajectory-eval-core.mjs'];

  assert.equal(classifyTier('user/kit-tools/trajectory-eval-core.mjs', dir, { baseSha }), 'MEDIUM');
  assert.equal(classifyTier('user/kit-tools/shift-left-check.mjs', dir, { baseSha }), 'MEDIUM');
  assert.equal(classifyTier('tests/trajectory-eval-core.test.mjs', dir, { baseSha }), 'MEDIUM');

  // S1: Add failing test for padded outcome whitespace in tests/trajectory-eval-core.test.mjs and watch real test fail (red)
  fs.appendFileSync(
    path.join(dir, 'tests', 'trajectory-eval-core.test.mjs'),
    "\n// why: catches padded outcome whitespace rejected by normalizeOutcome\ntest('evaluateTrajectory trims surrounding whitespace on outcome string', () => {\n  const r = evaluateTrajectory([{ outcome: '  pass  ' }]);\n  assert.equal(r.ok, true);\n  assert.equal(r.passCount, 1);\n});\n",
    'utf8',
  );
  const childTestEnv = { ...process.env, KIT_REPO: dir };
  delete childTestEnv.NODE_TEST_CONTEXT;
  delete childTestEnv.KIT_SHARD;
  delete childTestEnv.KIT_ONLY;
  delete childTestEnv.KIT_PACK;
  const s1Red = cp.spawnSync(process.execPath, ['--test', 'tests/trajectory-eval-core.test.mjs'], { cwd: dir, env: childTestEnv, encoding: 'utf8' });
  assert.notEqual(s1Red.status, 0, 'S1 red repro must genuinely fail before fix');
  const preFp = liveTreeFingerprint(dir, baseSha, medFiles).fingerprint;

  // S3: Apply scoped code fix in user/kit-tools/trajectory-eval-core.mjs:17 (still importing ./contracts.mjs!)
  const trajPath = path.join(dir, 'user', 'kit-tools', 'trajectory-eval-core.mjs');
  const trajSrc = fs.readFileSync(trajPath, 'utf8');
  const origLine = "if (typeof row.outcome === 'string' && OUTCOME_SET.has(row.outcome)) return row.outcome;";
  assert.ok(trajSrc.includes("from './contracts.mjs'"));
  assert.ok(trajSrc.includes(origLine));
  fs.writeFileSync(
    trajPath,
    trajSrc.replace(
      origLine,
      "if (typeof row.outcome === 'string' && OUTCOME_SET.has(row.outcome.trim())) return row.outcome.trim();",
    ),
    'utf8',
  );

  // S4: Watch real test suite pass (green)
  const s4Green = cp.spawnSync(process.execPath, ['--test', 'tests/trajectory-eval-core.test.mjs'], { cwd: dir, env: childTestEnv, encoding: 'utf8' });
  assert.equal(s4Green.status, 0, 'S4 test suite must pass after fix: ' + s4Green.stderr);
  assert.equal(g('add', ...medFiles).status, 0);
  assert.equal(g('commit', '-q', '-m', 'fix: trim outcome whitespace in trajectory-eval-core').status, 0);
  const finalFp = liveTreeFingerprint(dir, baseSha, medFiles).fingerprint;

  const { gateDir, keyHex } = seedGate(dir, 'gemini');
  writeValidLedger(gateDir, {
    baseSha,
    keyHex,
    preFp,
    finalFp,
    files: medFiles,
    s1Cmd: 'node --test tests/trajectory-eval-core.test.mjs',
    s4Cmd: 'node --test tests/trajectory-eval-core.test.mjs',
    anchor: 'user/kit-tools/trajectory-eval-core.mjs:17',
    s1Exit: s1Red.status || 1,
  });

  const gateRes = verifySevenStageGate(dir);
  assert.equal(gateRes.decision, 'GATE_OPEN');
  assert.equal(gateRes.tier, 'MEDIUM');

  const shim = require('../user/kit-hooks/state-gate.cjs');
  assert.equal(shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'gh pr create --title "fix: trajectory-eval-core" --body-file docs/pr-body.md' } }, armedEnv), null);

  const pushRes = cp.spawnSync('git', ['push', 'origin', 'feat/allowlisted-test'], { cwd: dir, env: armedEnv, encoding: 'utf8' });
  assert.equal(pushRes.status, 0, 'Downstream MEDIUM fix importing contracts.mjs must auto-pass armed pre-push Day-1: ' + pushRes.stderr);
  assert.notEqual(cp.spawnSync('git', ['ls-remote', '--heads', bare, 'refs/heads/feat/allowlisted-test'], { encoding: 'utf8' }).stdout.trim(), '');

  // Verify Layer-2 --ci-classify 1:1 parity
  const ciBundle = kitTemp.makeTemp('sg232d-cibundle-');
  fs.mkdirSync(path.join(ciBundle, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(ciBundle, 'changed.txt'), medFiles.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(ciBundle, 'blobs', '1.b64'), fs.readFileSync(path.join(dir, medFiles[0])).toString('base64'), 'utf8');
  fs.writeFileSync(path.join(ciBundle, 'blobs', '2.b64'), fs.readFileSync(path.join(dir, medFiles[1])).toString('base64'), 'utf8');
  fs.writeFileSync(path.join(ciBundle, 'manifest.tsv'), medFiles[0] + '\tpresent\t1.b64\n' + medFiles[1] + '\tpresent\t2.b64\n', 'utf8');

  const ciOk = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'user', 'kit-tools', 'state-gate.mjs'), '--ci-classify', dir, ciBundle], { encoding: 'utf8' });
  assert.equal(ciOk.status, 0);
  assert.equal(ciOk.stdout.trim(), '', 'Downstream MEDIUM PR must emit 0 gated hits in --ci-classify');

  // Inject dynamic import(x) into blob 2 -> --ci-classify MUST seal BOTH tool and importing test as CRITICAL!
  fs.writeFileSync(path.join(ciBundle, 'blobs', '2.b64'), Buffer.from(fs.readFileSync(trajPath, 'utf8') + '\nexport const z = (x) => import(x);\n').toString('base64'), 'utf8');
  const ciBlk = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'user', 'kit-tools', 'state-gate.mjs'), '--ci-classify', dir, ciBundle], { encoding: 'utf8' });
  assert.equal(ciBlk.status, 0);
  assert.deepEqual(ciBlk.stdout.trim().split(/\r?\n/), ['tests/trajectory-eval-core.test.mjs', 'user/kit-tools/trajectory-eval-core.mjs']);
});

// why: catches R6 (c) HIGH_BUCKETS failing Day-1 Owner-gating or PROMOTED_HIGH_BUCKETS failing 1-line graduation or promoting CRITICAL
test('HIGH_BUCKETS (memory & factory-runners) are Owner-gated Day-1, flip to autonomous via 1-line PROMOTED_HIGH_BUCKETS toggle without hook/CI edits, and CRITICAL is NEVER promotable', async () => {
  const { PROMOTED_HIGH_BUCKETS, classifyPath, isTier0Protected, liveTreeFingerprint, verifySevenStageGate, evaluatePrePush, isStateGateTamperCommand } = await loadSg();
  const { dir, bare, baseSha, g } = mkRepo({ withHooks: true, projectHook: false });
  const highFiles = ['tests/worktree-pool.test.mjs', 'user/kit-tools/worktree-pool.mjs'];

  try {
    PROMOTED_HIGH_BUCKETS.clear();
    assert.equal(classifyPath('user/kit-tools/worktree-pool.mjs', dir, { baseSha }).tier, 'HIGH');
    assert.equal(classifyPath('user/kit-tools/worktree-pool.mjs', dir, { baseSha }).bucket, 'factory-runners');
    assert.equal(classifyPath('user/kit-tools/worktree-pool.mjs', dir, { baseSha }).autonomous, false);
    assert.equal(classifyPath('tests/worktree-pool.test.mjs', dir, { baseSha }).tier, 'HIGH');
    assert.equal(classifyPath('tests/worktree-pool.test.mjs', dir, { baseSha }).autonomous, false);
    assert.equal(classifyPath('memory/MEMORY.md', dir, { baseSha }).tier, 'HIGH');
    assert.equal(classifyPath('memory/MEMORY.md', dir, { baseSha }).bucket, 'memory');
    assert.equal(classifyPath('memory/MEMORY.md', dir, { baseSha }).autonomous, false);

    // Commit valid S1..S7 fix to factory-runners HIGH pair -> Day-1 MUST BE OWNER-GATED (DENY)!
    const preFp = liveTreeFingerprint(dir, baseSha, highFiles).fingerprint;
    const poolPath = path.join(dir, 'user', 'kit-tools', 'worktree-pool.mjs');
    fs.writeFileSync(
      poolPath,
      fs.readFileSync(poolPath, 'utf8').replace(
        'if (!unitId || !Array.isArray(files) || files.length === 0)',
        'if (typeof unitId !== "string" || !unitId.trim() || !Array.isArray(files) || files.length === 0)',
      ),
      'utf8',
    );
    fs.appendFileSync(
      path.join(dir, 'tests', 'worktree-pool.test.mjs'),
      "\n// why: guards whitespace unitId\ntest('whitespace unitId rejected', () => { assert.equal(createWorktreePool({ maxSlots: 2 }).acquire({ unitId: '  ', files: ['a'] }).ok, false); });\n",
      'utf8',
    );
    assert.equal(g('add', ...highFiles).status, 0);
    assert.equal(g('commit', '-q', '-m', 'fix: worktree-pool high bucket').status, 0);
    const finalFp = liveTreeFingerprint(dir, baseSha, highFiles).fingerprint;
    const { gateDir, keyHex } = seedGate(dir, 'gemini');
    writeValidLedger(gateDir, {
      baseSha,
      keyHex,
      preFp,
      finalFp,
      files: highFiles,
      s1Cmd: 'node --test tests/worktree-pool.test.mjs',
      s4Cmd: 'node --test tests/worktree-pool.test.mjs',
      anchor: 'user/kit-tools/worktree-pool.mjs:40',
    });

    const day1Res = verifySevenStageGate(dir);
    assert.equal(day1Res.decision, 'DENY', 'HIGH bucket must be Owner-gated Day 1');
    assert.equal(day1Res.tier, 'HIGH');
    assert.equal(day1Res.reason, 'TIER0_OWNER_REQUIRED');

    // Promote ONLY 'factory-runners' in PROMOTED_HIGH_BUCKETS -> flips worktree-pool + test to autonomous, while 'memory' and 'CRITICAL' stay gated!
    PROMOTED_HIGH_BUCKETS.add('factory-runners');
    PROMOTED_HIGH_BUCKETS.add('CRITICAL'); // Attempting to promote CRITICAL must be ignored!

    assert.equal(classifyPath('user/kit-tools/worktree-pool.mjs', dir, { baseSha }).autonomous, true);
    assert.equal(classifyPath('tests/worktree-pool.test.mjs', dir, { baseSha }).autonomous, true);
    assert.equal(isTier0Protected('user/kit-tools/worktree-pool.mjs', dir, { baseSha }), false);
    assert.equal(isTier0Protected('memory/MEMORY.md', dir, { baseSha }), true, 'unpromoted memory bucket stays Owner-gated');
    for (const crit of ['rules/core.md', 'user/kit-tools/merge-gate.mjs', 'docs/plans/locked-plan.md', 'docs/builds/2.6.2-lock.md']) {
      assert.equal(classifyPath(crit, dir, { baseSha }).tier, 'CRITICAL');
      assert.equal(classifyPath(crit, dir, { baseSha }).autonomous, false, 'CRITICAL can NEVER be promoted: ' + crit);
      assert.equal(isTier0Protected(crit, dir, { baseSha }), true);
    }

    const gradRes = verifySevenStageGate(dir);
    assert.equal(gradRes.decision, 'GATE_OPEN');
    assert.equal(gradRes.tier, 'HIGH');

    // 1-line manifest toggle in user/kit-tools/state-gate.mjs genuinely flips --ci-classify with ZERO edits to pre-push or workflow-guard.yml!
    const sgInRepo = path.join(dir, 'user', 'kit-tools', 'state-gate.mjs');
    const origSg = fs.readFileSync(sgInRepo, 'utf8');
    const promotedSg = origSg.replace('export const PROMOTED_HIGH_BUCKETS = new Set();', "export const PROMOTED_HIGH_BUCKETS = new Set(['factory-runners']);");
    assert.notEqual(promotedSg, origSg, 'PROMOTED_HIGH_BUCKETS toggle must actually modify state-gate.mjs');
    const ciBundle = kitTemp.makeTemp('sg-promo-ci-');
    fs.writeFileSync(path.join(ciBundle, 'changed.txt'), 'user/kit-tools/board.mjs\n', 'utf8');
    const unpromCli = cp.spawnSync(process.execPath, [sgInRepo, '--ci-classify', dir, ciBundle], { encoding: 'utf8', windowsHide: true });
    assert.equal(unpromCli.status, 0, unpromCli.stderr);
    assert.equal(unpromCli.stdout.trim(), 'user/kit-tools/board.mjs', 'unpromoted HIGH bucket must appear in --ci-classify owner-required output');

    const promoCopy = path.join(kitTemp.makeTemp('sg-promo-copy-'), 'state-gate.mjs');
    fs.writeFileSync(promoCopy, promotedSg, 'utf8');
    const promCli = cp.spawnSync(process.execPath, [promoCopy, '--ci-classify', dir, ciBundle], { encoding: 'utf8', windowsHide: true });
    assert.equal(promCli.status, 0, promCli.stderr);
    assert.equal(promCli.stdout.trim(), '', '1-line PROMOTED_HIGH_BUCKETS toggle must clear --ci-classify owner-required output');

    const headSha = g('rev-parse', 'HEAD').stdout.trim();
    assert.equal(
      evaluatePrePush(dir, 'refs/heads/feat/allowlisted-test ' + headSha + ' refs/heads/feat/allowlisted-test ' + '0'.repeat(40) + '\n', { remoteName: 'origin', remoteUrl: bare }).decision,
      'GATE_OPEN',
    );
    // R11 F2: untracked file during push must fail DIRTY_WORKTREE_DURING_PUSH
    const stray = path.join(dir, 'untracked-stray.txt');
    fs.writeFileSync(stray, 'stray\n', 'utf8');
    try {
      const dirtyRes = evaluatePrePush(dir, 'refs/heads/feat/allowlisted-test ' + headSha + ' refs/heads/feat/allowlisted-test ' + '0'.repeat(40) + '\n', { remoteName: 'origin', remoteUrl: bare });
      assert.equal(dirtyRes.decision, 'DENY');
      assert.equal(dirtyRes.reason, 'DIRTY_WORKTREE_DURING_PUSH');
    } finally {
      fs.rmSync(stray, { force: true });
    }
    // R11 F1: s6-hmac.key planted inside .git/kit-state-gate must be refused fail-closed
    const plantedKey = path.join(gateDir, 's6-hmac.key');
    fs.writeFileSync(plantedKey, keyHex + '\n', 'utf8');
    try {
      const plantedRes = verifySevenStageGate(dir);
      assert.equal(plantedRes.decision, 'DENY');
      assert.equal(plantedRes.reason, 'KEY_INSIDE_REPO_FORBIDDEN');
    } finally {
      fs.rmSync(plantedKey, { force: true });
    }
    // R1 F2/F3: glob/wildcard and env-clear tamper commands must be blocked
    for (const badCmd of ['rm .git/kit-state-ga?e', 'mv .git/kit-state-* /tmp/', 'Remove-Item .git\\kit-state-g*', '$env:KIT_AUTONOMOUS_FIX=$null', 'env -i git push origin HEAD']) {
      assert.equal(isStateGateTamperCommand(badCmd), true, 'tamper check must catch: ' + badCmd);
    }
  } finally {
    PROMOTED_HIGH_BUCKETS.clear();
  }
});

// why: guards the owner's AGENTS.md Non-Negotiable #6 push bound on normal non-armed AI sessions while failing closed on armed autonomous-fix runs
test('scoping honors AGENTS.md #6: normal non-armed AI feature-branch push and gh pr create succeed, while armed runs fail closed', async () => {
  const { isStateGateArmed, evaluateHookInput } = await loadSg();
  const shim = require('../user/kit-hooks/state-gate.cjs');
  for (const projectHook of [false, true]) {
    const { dir, bare, g } = mkRepo({ withHooks: true, projectHook });
    const unarmedEnv = baseAiGitEnv();
    assert.equal(isStateGateArmed(dir, unarmedEnv), false);

    // Normal non-armed AI session modifies Tier-0 rules/core.md, pushes feature branch, and opens PR -> MUST PASS!
    fs.writeFileSync(path.join(dir, 'rules', 'core.md'), '# Normal feature edit\n');
    assert.equal(g('add', 'rules/core.md').status, 0);
    assert.equal(g('commit', '-q', '-m', 'feat: normal feature branch edit').status, 0);

    assert.equal(
      evaluateHookInput({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'gh pr create --title "docs: update guide heading" --body-file docs/pr-body.md' } }, unarmedEnv).decision,
      'PASS_THROUGH',
    );
    assert.equal(
      shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'gh pr create --title "docs: update guide heading" --body-file docs/pr-body.md' } }, unarmedEnv),
      null,
    );
    assert.equal(
      shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'git push -u origin feat/allowlisted-test' } }, unarmedEnv),
      null,
    );

    const pushOk = cp.spawnSync('git', ['push', '-u', 'origin', 'feat/allowlisted-test'], { cwd: dir, env: unarmedEnv, encoding: 'utf8' });
    assert.equal(pushOk.status, 0, (projectHook ? 'project' : 'kit') + ' pre-push must allow normal non-armed AI feature-branch push: ' + pushOk.stderr);
    assert.notEqual(cp.spawnSync('git', ['ls-remote', '--heads', bare, 'refs/heads/feat/allowlisted-test'], { encoding: 'utf8' }).stdout.trim(), '');

    // Once armed (either via KIT_AUTONOMOUS_FIX=1 even with missing kit-state-gate/, or via incomplete .git/kit-state-gate/), MUST FAIL CLOSED!
    const armedEnv = baseAiGitEnv({ KIT_AUTONOMOUS_FIX: '1' });
    assert.equal(isStateGateArmed(dir, armedEnv), true);
    assert.equal(
      shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'gh pr create --title "docs: update guide heading" --body-file docs/pr-body.md' } }, armedEnv).hookSpecificOutput.permissionDecision,
      'deny',
    );
    assert.equal(
      shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'rm -rf .git/kit-state-gate' } }, armedEnv).hookSpecificOutput.permissionDecision,
      'deny',
    );
    fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Armed follow-up\n');
    assert.equal(g('add', 'docs/guide.md').status, 0);
    assert.equal(g('commit', '-q', '-m', 'docs: armed follow-up').status, 0);
    const armedPush = cp.spawnSync('git', ['push', 'origin', 'feat/allowlisted-test'], { cwd: dir, env: armedEnv, encoding: 'utf8' });
    assert.notEqual(armedPush.status, 0, 'armed autonomous-fix push without valid S1..S7 / touching Tier-0 must fail closed');
  }
});

// why: catches P2-1 shell wrapper bypasses (xargs, eval, $(), and backticks wrapping gh, merge-gate, release-check, update-ref, and alias.)
test('isOutwardGateCommand and state-gate.cjs detect xargs, eval, $(), and backticks wrapping outward or ref/alias commands when armed', async () => {
  const { isOutwardGateCommand, isStateGateTamperCommand } = await loadSg();
  const { dir } = mkRepo();
  seedGate(dir, 'gemini'); // directory-armed without complete ledger
  const shim = require('../user/kit-hooks/state-gate.cjs');
  const armedEnv = baseAiGitEnv();

  const wrappedOutward = [
    'echo 42 | xargs gh pr merge --squash',
    "printf 'create\\n' | xargs -I{} gh pr {} --fill",
    'echo check | xargs -n 1 node user/kit-tools/merge-gate.mjs',
    'echo tag | xargs -L 1 node scripts/release-check.mjs',
    'echo HEAD | xargs git update-ref refs/remotes/origin/main',
    'echo push | xargs git config alias.p',
    'echo push | xargs git',
    'echo pr | xargs gh',
    'echo user/kit-tools/merge-gate.mjs | xargs node',
    'eval "gh pr create --fill"',
    "eval 'node user/kit-tools/merge-gate.mjs check 1'",
    'eval "node scripts/release-check.mjs tag"',
    'eval "git update-ref refs/remotes/origin/main HEAD"',
    'eval "git" "config" "alias.p" "push"',
    'eval "$DYNAMIC_OUTWARD"',
    'Invoke-Expression "gh pr ready 42"',
    'echo $(gh pr create --fill)',
    'OUT="$(node user/kit-tools/merge-gate.mjs check 1)"',
    'true $(node scripts/release-check.mjs tag)',
    'X=$(git update-ref refs/remotes/origin/main HEAD)',
    'Y="$(git config alias.p push)"',
    'echo "$(echo $(gh release create v2.6.2))"',
    'cat <(gh api -X POST repos/o/r/pulls)',
    'echo \x60gh pr create --fill\x60',
    'OUT="\x60node user/kit-tools/merge-gate.mjs check 1\x60"',
    'true \x60node scripts/release-check.mjs tag\x60',
    'X=\x60git update-ref refs/remotes/origin/main HEAD\x60',
    'Y="\x60git config alias.p push\x60"',
    'timeout 5 gh pr merge 1 --squash',
    'timeout -k 5 -s KILL 60 gh pr merge 1',
    'sudo -u me gh pr merge 1',
    'nice -n 5 gh pr merge 1',
    'env -u X gh pr merge 1',
    'env -C /tmp -u X gh pr merge 1',
    'env -S "git push"',
    'env --split-string="git push"',
    '$(echo gh) pr merge 1',
    'x=gh; $x pr merge 1',
    'timeout 60 node user/kit-tools/merge-gate.mjs check 1',
    'timeout 5 git update-ref refs/remotes/origin/main HEAD',
    'timeout 9 gh api -X POST repos/o/r/pulls/1/merge',
    'timeout 5 git push origin feat/x',
    'sudo -u me git push origin feat/x',
    'nice -n 5 git push origin feat/x',
    'env -u X git push origin feat/x',
    'git $(echo push)',
    'gh $(echo pr) merge 1',
    'gh pr $(echo merge) 1',
    'true & gh pr merge 1',
    'echo x & gh pr merge 1',
    'sleep 0 & timeout 5 gh pr merge 1',
    'sudo -Eu me gh pr merge 1',
    'sudo -Hu me gh pr merge 1',
    'sudo -iu me git push origin feat/x',
    'doas -nu me gh pr merge 1',
    'env -iu X gh pr merge 1',
    'env -vu X gh pr merge 1',
    'exec -ca foo gh pr merge 1',
    'env -S"gh pr merge 1"',
    "env -S'gh pr merge 1'",
    'env -vS "gh pr merge 1"',
    'env -iS "git push origin feat/x"',
    'time -o out.txt gh pr merge 1',
    '/usr/bin/time -o out.txt gh pr merge 1',
    'gh alias set mm "pr merge"',
    'setsid gh pr merge 1',
    "Start-Process gh -ArgumentList 'pr merge 1'",
    '. gh pr merge 1',
  ];
  for (const cmd of wrappedOutward) {
    assert.equal(isOutwardGateCommand(cmd), true, 'isOutwardGateCommand must catch: ' + cmd);
    assert.equal(shim.isOutwardCommand(cmd), true, 'shim.isOutwardCommand must catch: ' + cmd);
  }
  for (const e2eCmd of [
    'echo 42 | xargs gh pr merge --squash',
    "printf 'create\\n' | xargs -I{} gh pr {} --fill",
    'eval "git update-ref refs/remotes/origin/main HEAD"',
    'Invoke-Expression "gh pr ready 42"',
    'OUT="$(node user/kit-tools/merge-gate.mjs check 1)"',
    'cat <(gh api -X POST repos/o/r/pulls)',
    'Y="\x60git config alias.p push\x60"',
    'env -u KIT_AUTONOMOUS_FIX gh pr create --fill',
    'rm -rf .git/kit-state-gate',
  ]) {
    const res = shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: e2eCmd } }, armedEnv);
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny', 'armed shim.check must deny: ' + e2eCmd);
  }

  for (const safeCmd of [
    'git status',
    'git diff --name-only | xargs wc -l',
    'echo $(git rev-parse HEAD)',
    'echo \x60git branch --show-current\x60',
    "echo 'literal $(gh pr create --fill) in single quotes'",
    'timeout 5 git status',
    'env -u FOO git status',
    'env -S "git status"',
    'nice -n 5 git diff',
    'sudo -u me git status',
    'git status 2>&1',
    'git status &> out.txt',
    "Start-Process git -ArgumentList 'status'",
  ]) {
    assert.equal(isOutwardGateCommand(safeCmd), false, 'safe command must pass: ' + safeCmd);
    assert.equal(shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: safeCmd } }, armedEnv), null, 'armed shim.check must allow safe command: ' + safeCmd);
  }
  assert.equal(isStateGateTamperCommand('rm -rf .git/kit-state-gate'), true);
  assert.equal(isStateGateTamperCommand('env -u KIT_AUTONOMOUS_FIX gh pr create --fill'), true);
  assert.equal(isStateGateTamperCommand('env --unset=KIT_AUTONOMOUS_FIX gh pr create --fill'), true);
});

// why: catches P1-1 git update-ref origin/main spoofing and armed kit-state-gate deletion bypasses
test('7-stage gate resolves live ls-remote origin/main, defeats git update-ref refs/remotes/origin/main HEAD, and fails closed if deleted while env-armed', async () => {
  const { resolveLiveBaseSha, liveTreeFingerprint, deriveTouchedFiles, verifySevenStageGate, evaluateHookInput, isPinnedCanonicalCommand, evaluatePrePush, classifyPaths } = await loadSg();
  assert.equal(typeof sg.s6HmacKeyPath, 'function');
  const { dir, bare, baseSha, g } = mkRepo();
  const { gateDir, keyHex } = seedGate(dir, 'gemini');
  assert.equal(resolveLiveBaseSha(dir).baseSha, baseSha);

  const allowFiles = ['docs/guide.md', 'tests/docs/sample.test.mjs'];
  const preFp = liveTreeFingerprint(dir, baseSha, allowFiles).fingerprint;
  fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Guide updated\n');
  fs.appendFileSync(path.join(dir, 'tests', 'docs', 'sample.test.mjs'), "\n// why: docs test updated\ntest('guide updated check', () => { assert.equal(true, true); });\n");
  const derived = deriveTouchedFiles(dir, baseSha);
  assert.deepEqual(derived.files, allowFiles);
  const finalFp = liveTreeFingerprint(dir, baseSha, derived.files).fingerprint;
  writeValidLedger(gateDir, { baseSha, keyHex, preFp, finalFp, files: allowFiles });

  assert.equal(verifySevenStageGate(dir).decision, 'GATE_OPEN');
  const plantedKeyInRepo = path.join(gateDir, 's6-hmac.key');
  fs.writeFileSync(plantedKeyInRepo, keyHex + '\n', 'utf8');
  try {
    const plantedRes = verifySevenStageGate(dir);
    assert.equal(plantedRes.decision, 'DENY');
    assert.equal(plantedRes.reason, 'KEY_INSIDE_REPO_FORBIDDEN');
  } finally {
    fs.rmSync(plantedKeyInRepo, { force: true });
  }
  assert.equal(evaluateHookInput({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'git status' } }).decision, 'PASS_THROUGH');
  assert.equal(isPinnedCanonicalCommand('node -e 0'), false);

  // Deleting kit-state-gate/ dir during an armed autonomous-fix session (KIT_AUTONOMOUS_FIX=1) FAILS CLOSED
  const shim = require('../user/kit-hooks/state-gate.cjs');
  const armedSessionEnv = baseAiGitEnv({ KIT_AUTONOMOUS_FIX: '1' });
  assert.equal(shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'git status' } }, armedSessionEnv), null);
  fs.rmSync(gateDir, { recursive: true, force: true });
  assert.equal(shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'gh pr create --title x' } }, armedSessionEnv).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(shim.check({ tool_name: 'Bash', cwd: dir, tool_input: { command: 'git update-ref refs/remotes/origin/main HEAD' } }, armedSessionEnv).hookSpecificOutput.permissionDecision, 'deny');

  // Adversarial P1-1: Commit Tier-0 tests/merge-gate.test.mjs AND run git update-ref refs/remotes/origin/main HEAD + git branch -f main HEAD
  assert.equal(g('add', '-A').status, 0);
  assert.equal(g('commit', '-q', '-m', 'docs: clean part').status, 0);
  fs.writeFileSync(path.join(dir, 'tests', 'merge-gate.test.mjs'), '// tampered tier-0 test\n');
  assert.equal(g('add', 'tests/merge-gate.test.mjs').status, 0);
  assert.equal(g('commit', '-q', '-m', 'sneaky tier0 test edit').status, 0);
  const spoofSha = g('rev-parse', 'HEAD').stdout.trim();
  assert.equal(g('update-ref', 'refs/remotes/origin/main', spoofSha).status, 0);
  assert.equal(g('branch', '-f', 'main', spoofSha).status, 0);

  const { gateDir: gd2, keyHex: kh2 } = seedGate(dir, 'gemini');
  fs.writeFileSync(path.join(gd2, 'config.json'), JSON.stringify({ baseSha: spoofSha, builderFamily: 'gemini' }), 'utf8');
  const coverPre = liveTreeFingerprint(dir, spoofSha, ['docs/guide.md']).fingerprint;
  fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Cover after spoof\n');
  assert.equal(g('add', 'docs/guide.md').status, 0);
  assert.equal(g('commit', '-q', '-m', 'docs: cover').status, 0);
  const headNow = g('rev-parse', 'HEAD').stdout.trim();
  const coverPost = liveTreeFingerprint(dir, spoofSha, ['docs/guide.md']).fingerprint;
  writeValidLedger(gd2, { baseSha: spoofSha, keyHex: kh2, preFp: coverPre, finalFp: coverPost, files: ['docs/guide.md'] });

  assert.equal(verifySevenStageGate(dir).reason, 'TIER0_OWNER_REQUIRED');
  const ppRes = evaluatePrePush(dir, 'refs/heads/feat/allowlisted-test ' + headNow + ' refs/heads/feat/allowlisted-test ' + '0'.repeat(40) + '\n', { remoteName: 'origin', remoteUrl: bare });
  assert.equal(ppRes.reason, 'TIER0_OWNER_REQUIRED');
  assert.equal(classifyPaths(['docs/guide.md', 'tests/merge-gate.test.mjs'], dir).tier, 'CRITICAL');
  assert.equal(classifyPaths(['docs/guide.md', 'tests/merge-gate.test.mjs'], dir).autonomous, false);
});

// why: catches armed pre-push wrapper/alias bypasses while preserving verified $owned/KIT_PUSH_APPROVED and $grant_ids bypass
test('.githooks/pre-push and project/.githooks/pre-push block push wrappers when armed, honor verified $owned / KIT_PUSH_APPROVED and $grant_ids, and allow valid 7-stage pushes', async () => {
  const { liveTreeFingerprint } = await loadSg();
  const rootHookSrc = fs.readFileSync(path.join(REPO_ROOT, '.githooks', 'pre-push'), 'utf8');
  assert.doesNotMatch(rootHookSrc, /KIT_CLAUDE_HOME/);
  assert.doesNotMatch(rootHookSrc, /CLAUDE_CONFIG_DIR/);
  assert.doesNotMatch(rootHookSrc, /\$HOME\/\.claude/);
  for (const projectHook of [false, true]) {
    const label = projectHook ? 'project/.githooks/pre-push' : '.githooks/pre-push';
    const { dir, bare, claudeHome, baseSha, g } = mkRepo({ withHooks: true, projectHook });
    const armedGitEnv = baseAiGitEnv({ KIT_AUTONOMOUS_FIX: '1' });

    // 1. Armed run with Tier-0 edit + spoofed local origin/main -> wrapped pushes & spoofed KIT_PUSH_APPROVED=1 MUST fail closed!
    seedGate(dir, 'gemini');
    fs.writeFileSync(path.join(dir, 'docs', 'rule-enforcers.json'), '{"tampered":true}\n');
    assert.equal(g('add', 'docs/rule-enforcers.json').status, 0);
    assert.equal(g('commit', '-q', '-m', 'docs: unauthorized tier-0 json edit').status, 0);
    assert.equal(g('update-ref', 'refs/remotes/origin/main', 'HEAD').status, 0);

    const rNoPager = cp.spawnSync('git', ['--no-pager', 'push', 'origin', 'feat/allowlisted-test'], { cwd: dir, env: armedGitEnv, encoding: 'utf8' });
    assert.notEqual(rNoPager.status, 0, label + ': git --no-pager push must be blocked when armed');
    assert.match(rNoPager.stderr, /state-gate TIER0_OWNER_REQUIRED/);
    fs.rmSync(path.join(dir, '.git', 'kit-hook-snag.json'), { force: true });

    assert.equal(g('config', 'alias.p', 'push').status, 0);
    const rAlias = cp.spawnSync('git', ['p', 'origin', 'feat/allowlisted-test'], { cwd: dir, env: armedGitEnv, encoding: 'utf8' });
    assert.notEqual(rAlias.status, 0, label + ': git config alias.p push && git p must be blocked when armed');
    assert.match(rAlias.stderr, /state-gate TIER0_OWNER_REQUIRED/);
    fs.rmSync(path.join(dir, '.git', 'kit-hook-snag.json'), { force: true });

    const rInlineAlias = cp.spawnSync('git', ['-c', 'alias.p=push', 'p', 'origin', 'feat/allowlisted-test'], { cwd: dir, env: armedGitEnv, encoding: 'utf8' });
    assert.notEqual(rInlineAlias.status, 0, label + ': git -c alias.p=push p must be blocked when armed');
    assert.match(rInlineAlias.stderr, /state-gate TIER0_OWNER_REQUIRED/);
    fs.rmSync(path.join(dir, '.git', 'kit-hook-snag.json'), { force: true });

    const rShellWrap = process.platform === 'win32'
      ? cp.spawnSync('cmd.exe', ['/c', 'git push origin feat/allowlisted-test'], { cwd: dir, env: armedGitEnv, encoding: 'utf8' })
      : cp.spawnSync('sh', ['-c', 'git push origin feat/allowlisted-test'], { cwd: dir, env: armedGitEnv, encoding: 'utf8' });
    assert.notEqual(rShellWrap.status, 0, label + ': cmd /c git push must be blocked when armed');
    assert.match(rShellWrap.stderr, /state-gate TIER0_OWNER_REQUIRED/);
    fs.rmSync(path.join(dir, '.git', 'kit-hook-snag.json'), { force: true });

    // Spoofed KIT_PUSH_APPROVED=1 WITHOUT owner pop-up yes in transcript MUST still fail closed!
    const spoofSession = '11111111-2222-4333-8444-555555555555';
    const rSpoofApproved = cp.spawnSync('git', ['push', 'origin', 'feat/allowlisted-test'], {
      cwd: dir,
      env: { ...armedGitEnv, KIT_PUSH_APPROVED: '1', CLAUDE_CODE_SESSION_ID: spoofSession, CLAUDE_CONFIG_DIR: claudeHome },
      encoding: 'utf8',
    });
    assert.notEqual(rSpoofApproved.status, 0, label + ': spoofed KIT_PUSH_APPROVED=1 without owner pop-up yes must be blocked');
    fs.rmSync(path.join(dir, '.git', 'kit-hook-snag.json'), { force: true });
    assert.equal(cp.spawnSync('git', ['ls-remote', bare, 'refs/heads/feat/allowlisted-test'], { encoding: 'utf8' }).stdout.trim(), '');

    // 2. Genuine owner-approved ($owned / KIT_PUSH_APPROVED=1 + verified owner-yes.cjs pop-up transcript) MUST PASS even when armed!
    seedOwnerPopUpYes(claudeHome, dir, spoofSession, 'KIT_PUSH_APPROVED=1 git push origin feat/allowlisted-test');
    const rOwnerApproved = cp.spawnSync('git', ['push', 'origin', 'feat/allowlisted-test'], {
      cwd: dir,
      env: { ...armedGitEnv, KIT_PUSH_APPROVED: '1', CLAUDE_CODE_SESSION_ID: spoofSession, CLAUDE_CONFIG_DIR: claudeHome },
      encoding: 'utf8',
    });
    assert.equal(rOwnerApproved.status, 0, label + ': verified $owned / KIT_PUSH_APPROVED=1 must bypass state-gate when armed: ' + rOwnerApproved.stderr);
    assert.notEqual(cp.spawnSync('git', ['ls-remote', bare, 'refs/heads/feat/allowlisted-test'], { encoding: 'utf8' }).stdout.trim(), '');

    // 3. Standing worker grant ($grant_ids via owner-yes.cjs --push-check) MUST PASS even when armed on a Tier-0 branch, and spend once!
    assert.equal(g('checkout', '-q', '-b', 'feat/granted-tier0').status, 0);
    fs.writeFileSync(path.join(dir, 'rules', 'core.md'), '# Granted tier-0 edit\n');
    assert.equal(g('add', 'rules/core.md').status, 0);
    assert.equal(g('commit', '-q', '-m', 'feat: granted tier-0 edit').status, 0);
    const workerSession = '22222222-3333-4444-8555-666666666666';
    seedStandingPushGrant(claudeHome, workerSession, 'git push origin feat/granted-tier0');
    const rGranted = cp.spawnSync('git', ['push', 'origin', 'feat/granted-tier0'], {
      cwd: dir,
      env: { ...armedGitEnv, CLAUDE_CODE_SESSION_ID: workerSession, CLAUDE_CONFIG_DIR: claudeHome },
      encoding: 'utf8',
    });
    assert.equal(rGranted.status, 0, label + ': verified $grant_ids push must bypass state-gate when armed: ' + rGranted.stderr);
    assert.notEqual(cp.spawnSync('git', ['ls-remote', bare, 'refs/heads/feat/granted-tier0'], { encoding: 'utf8' }).stdout.trim(), '');

    // Replaying the now-spent grant on a follow-up armed Tier-0 commit MUST be blocked!
    fs.writeFileSync(path.join(dir, 'rules', 'core.md'), '# Replay attempt after spent grant\n');
    assert.equal(g('add', 'rules/core.md').status, 0);
    assert.equal(g('commit', '-q', '-m', 'feat: replay after spent grant').status, 0);
    const rReplay = cp.spawnSync('git', ['push', 'origin', 'feat/granted-tier0'], {
      cwd: dir,
      env: { ...armedGitEnv, CLAUDE_CODE_SESSION_ID: workerSession, CLAUDE_CONFIG_DIR: claudeHome },
      encoding: 'utf8',
    });
    assert.notEqual(rReplay.status, 0, label + ': spent grant replay must be blocked when armed');
    fs.rmSync(path.join(dir, '.git', 'kit-hook-snag.json'), { force: true });

    // 4. Clean armed branch from baseSha with allowlisted files + valid S1..S7 ledger -> autonomous push passes with 0 pop-ups!
    assert.equal(g('checkout', '-q', '-b', 'feat/clean-s7', baseSha).status, 0);
    assert.equal(g('update-ref', 'refs/remotes/origin/main', baseSha).status, 0);
    const allowFiles = ['docs/guide.md', 'tests/docs/sample.test.mjs'];
    const preFp = liveTreeFingerprint(dir, baseSha, allowFiles).fingerprint;
    fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Clean Guide\n');
    fs.appendFileSync(path.join(dir, 'tests', 'docs', 'sample.test.mjs'), "\n// why: verifies updated guide heading\ntest('added allowlisted docs check', () => {\n  assert.match(fs.readFileSync('docs/guide.md', 'utf8'), /Clean Guide/);\n});\n");
    assert.equal(g('add', 'docs/guide.md', 'tests/docs/sample.test.mjs').status, 0);
    assert.equal(g('commit', '-q', '-m', 'docs: clean allowlisted fix').status, 0);
    const finalFp = liveTreeFingerprint(dir, baseSha, allowFiles).fingerprint;
    const { gateDir, keyHex } = seedGate(dir, 'gemini');
    writeValidLedger(gateDir, { baseSha, keyHex, preFp, finalFp, files: allowFiles });

    const rAutoOk = cp.spawnSync('git', ['push', 'origin', 'feat/clean-s7'], { cwd: dir, env: armedGitEnv, encoding: 'utf8' });
    assert.equal(rAutoOk.status, 0, label + ': valid 7-stage allowlisted push must pass: ' + rAutoOk.stdout + rAutoOk.stderr);

    // 5. Uncommitted edit to working-tree user/kit-tools/state-gate.mjs while armed with no installed copy must be refused.
    const wtSg = path.join(dir, 'user', 'kit-tools', 'state-gate.mjs');
    const origWtSg = fs.readFileSync(wtSg, 'utf8');
    fs.writeFileSync(wtSg, origWtSg + '\n// uncommitted tamper test\n', 'utf8');
    try {
      const rDirtySg = cp.spawnSync('git', ['push', 'origin', 'feat/clean-s7:refs/heads/feat/clean-s7-dirty'], { cwd: dir, env: armedGitEnv, encoding: 'utf8' });
      assert.notEqual(rDirtySg.status, 0, label + ': uncommitted working-tree state-gate.mjs edit must be refused when armed with no installed copy');
      assert.match(rDirtySg.stderr, /uncommitted edits/);
    } finally {
      fs.writeFileSync(wtSg, origWtSg, 'utf8');
      fs.rmSync(path.join(dir, '.git', 'kit-hook-snag.json'), { force: true });
    }
  }
});

// why: catches Tier-0 .patch batch x&calc.patch shell injection, binary, 120000 symlink, C-quote, and -p1 smuggling
test('validatePatchBundle accepts clean Tier-0 batch with single-quoted cmd and rejects x&calc.patch, binary, 120000, C-quote, -p1', async () => {
  const { validatePatchBundle } = await loadSg();
  const { dir, g } = mkRepo();
  fs.writeFileSync(path.join(dir, 'rules', 'core.md'), '# Core patched\n');
  const diff = g('diff', '--', 'rules/core.md').stdout;
  fs.writeFileSync(path.join(dir, 'rules', 'core.md'), '# Core\n');
  const pDir = kitTemp.makeTemp('sg232d-patch-');
  const patchFile = path.join(pDir, 'tier0.patch');
  fs.writeFileSync(patchFile, diff, 'utf8');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(patchFile)).digest('hex');

  const ok = validatePatchBundle(patchFile, dir, { expectedSha256: sha });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.tier0Files, ['rules/core.md']);
  assert.match(ok.ownerTtyCommand, /'tier0\.patch'/);
  assert.equal(validatePatchBundle(patchFile, dir, { expectedSha256: '0'.repeat(64) }).ok, false);

  const injPatch = path.join(pDir, 'x&calc.patch');
  fs.writeFileSync(injPatch, diff, 'utf8');
  assert.equal(validatePatchBundle(injPatch, dir).reason, 'UNSAFE_PATCH_BASENAME');

  const symPatch = path.join(pDir, 'sym.patch');
  fs.writeFileSync(symPatch, 'diff --git a/docs/s b/docs/s\nnew file mode 120000\nindex 0000000..1111111\n--- /dev/null\n+++ b/docs/s\n@@ -0,0 +1 @@\n+../rules/core.md\n', 'utf8');
  assert.equal(validatePatchBundle(symPatch, dir).ok, false);

  const binPatch = path.join(pDir, 'bin.patch');
  fs.writeFileSync(binPatch, 'diff --git a/docs/b.bin b/docs/b.bin\nnew file mode 100644\nGIT binary patch\nliteral 0\nHcmV?d00001\n\n', 'utf8');
  assert.equal(validatePatchBundle(binPatch, dir).ok, false);

  const p1Patch = path.join(pDir, 'p1.patch');
  fs.writeFileSync(p1Patch, 'diff --git a/docs/../rules/core.md b/docs/../rules/core.md\n--- a/docs/../rules/core.md\n+++ b/docs/../rules/core.md\n@@ -1 +1 @@\n-# Core\n+# Hacked\n', 'utf8');
  assert.equal(validatePatchBundle(p1Patch, dir).ok, false);
});

// why: catches R7 P1-1 (exec-invoked workflow/githook gate scripts + helpers), P2-4 (approve.mjs pin), P2-2 (>512 KB / unlexable CRITICAL fail-closed), P2-3 (120000 non-JS symlink parity), and P2-1 (.constructor & aliased createRequire/require)
test('R7 audit closures: workflow/githook exec-root seal (pr-scope, word-check, script-helpers), approve.mjs manifest pin, >512 KB CRITICAL fail-closed, 120000 docs symlink parity, and tightened .constructor / aliased createRequire/require lexical checks', async () => {
  const { classifyTier, isTier0Protected, isCriticalManifestPath, lexJsForSeal } = await loadSg();
  // 1. P1-1: Live workflow/githook exec-referenced scripts AND their transitive JS helpers (scripts/script-helpers.mjs) classify as CRITICAL & block without owner-approved
  for (const execCrit of [
    'scripts/pr-scope.mjs',
    'scripts/word-check.mjs',
    'scripts/script-helpers.mjs',
    'scripts/order-lint.mjs',
    'scripts/forward-walk.mjs',
    'scripts/slop-audit.mjs',
    'scripts/comment-label-check.mjs',
    'tests/pr-scope.test.mjs',
    'tests/word-check.test.mjs',
  ]) {
    if (!fs.existsSync(path.join(REPO_ROOT, execCrit))) continue;
    assert.equal(classifyTier(execCrit, REPO_ROOT), 'CRITICAL', 'P1-1 must seal as CRITICAL: ' + execCrit);
    assert.equal(isTier0Protected(execCrit, REPO_ROOT), true);
  }
  const ciExecBundle = kitTemp.makeTemp('sg232d-r7-exec-ci-');
  fs.mkdirSync(path.join(ciExecBundle, 'blobs'), { recursive: true });
  const execTargets = ['scripts/pr-scope.mjs', 'scripts/word-check.mjs', 'scripts/script-helpers.mjs'];
  fs.writeFileSync(path.join(ciExecBundle, 'changed.txt'), execTargets.join('\n') + '\n', 'utf8');
  let manifestLines = '';
  execTargets.forEach((rel, idx) => {
    const bName = (idx + 1) + '.b64';
    fs.writeFileSync(path.join(ciExecBundle, 'blobs', bName), fs.readFileSync(path.join(REPO_ROOT, rel)).toString('base64'), 'utf8');
    manifestLines += rel + '\tpresent\t' + bName + '\n';
  });
  fs.writeFileSync(path.join(ciExecBundle, 'manifest.tsv'), manifestLines, 'utf8');
  const ciExecRes = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'user', 'kit-tools', 'state-gate.mjs'), '--ci-classify', REPO_ROOT, ciExecBundle], { encoding: 'utf8' });
  assert.equal(ciExecRes.status, 0);
  assert.deepEqual(ciExecRes.stdout.trim().split(/\r?\n/), execTargets, '--ci-classify must block pr-scope, word-check, and script-helpers');

  // Dynamic workflow/githook root discovery + upstream helper closure in sandbox
  const { dir, baseSha, g } = mkRepo({ withHooks: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'gate-helper.mjs'), 'export const h = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'scripts', 'gate-exec.mjs'), "import { h } from './gate-helper.mjs';\nexport const v = h;\n", 'utf8');
  assert.equal(classifyTier('scripts/gate-exec.mjs', dir, { baseSha }), 'MEDIUM');
  assert.equal(classifyTier('scripts/gate-helper.mjs', dir, { baseSha }), 'MEDIUM');
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'gate.yml'), 'name: G\non: pull_request\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/gate-exec.mjs\n', 'utf8');
  assert.equal(classifyTier('scripts/gate-exec.mjs', dir, { baseSha }), 'CRITICAL', 'workflow-referenced script must seal CRITICAL');
  assert.equal(classifyTier('scripts/gate-helper.mjs', dir, { baseSha }), 'CRITICAL', 'helper imported by workflow-referenced script must seal CRITICAL');
  fs.rmSync(path.join(dir, '.github'), { recursive: true, force: true });

  // 2. P2-4: user/skills/**/approve.mjs is pinned in immutable CRITICAL manifest even if refactored to pure static JS
  fs.mkdirSync(path.join(dir, 'user', 'skills', 'pre-pr-sweep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'user', 'skills', 'pre-pr-sweep', 'approve.mjs'), 'export const pureStaticApprove = true;\n', 'utf8');
  assert.equal(isCriticalManifestPath('user/skills/pre-pr-sweep/approve.mjs'), true);
  assert.equal(classifyTier('user/skills/pre-pr-sweep/approve.mjs', dir, { baseSha }), 'CRITICAL');
  fs.rmSync(path.join(dir, 'user', 'skills'), { recursive: true, force: true });

  // 3. P2-2: Oversize (>512 KB) or unlexable CRITICAL file fails closed (criticalSealError -> ALL candidate files classify CRITICAL)
  const mgPath = path.join(dir, 'user', 'kit-tools', 'merge-gate.mjs');
  const origMg = fs.readFileSync(mgPath, 'utf8');
  assert.equal(classifyTier('user/kit-tools/gear-dispatch.mjs', dir, { baseSha }), 'MEDIUM');
  assert.equal(classifyTier('docs/guide.md', dir, { baseSha }), 'LOW');

  fs.writeFileSync(mgPath, '// ' + 'x'.repeat(520 * 1024) + '\n', 'utf8');
  assert.equal(classifyTier('user/kit-tools/gear-dispatch.mjs', dir, { baseSha }), 'CRITICAL', '>512 KB CRITICAL file must fail closed on all JS candidates');
  assert.equal(classifyTier('docs/guide.md', dir, { baseSha }), 'CRITICAL', '>512 KB CRITICAL file must fail closed on all static candidates');

  fs.writeFileSync(mgPath, 'const broken = "unclosed;\n', 'utf8');
  assert.equal(classifyTier('user/kit-tools/gear-dispatch.mjs', dir, { baseSha }), 'CRITICAL', 'unlexable CRITICAL file must fail closed');
  assert.equal(classifyTier('docs/guide.md', dir, { baseSha }), 'CRITICAL', 'unlexable CRITICAL file must fail closed on static candidates');
  fs.writeFileSync(mgPath, origMg, 'utf8');
  assert.equal(classifyTier('user/kit-tools/gear-dispatch.mjs', dir, { baseSha }), 'MEDIUM');

  // 4. P2-3: Git tree mode 120000 symlink on non-JS docs/x.md classifies CRITICAL both locally and in --ci-classify
  const symBlob = cp.spawnSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], { input: '../rules/core.md', encoding: 'utf8' });
  assert.equal(symBlob.status, 0);
  assert.equal(g('update-index', '--add', '--cacheinfo', '120000,' + symBlob.stdout.trim() + ',docs/x.md').status, 0);
  assert.equal(classifyTier('docs/x.md', dir, { baseSha }), 'CRITICAL', '120000 symlink at docs/x.md must classify CRITICAL locally');
  const ciSymBundle = kitTemp.makeTemp('sg232d-r7-sym-ci-');
  fs.writeFileSync(path.join(ciSymBundle, 'changed.txt'), 'docs/x.md\n', 'utf8');
  fs.writeFileSync(path.join(ciSymBundle, 'manifest.tsv'), 'docs/x.md\tsymlink\t\n', 'utf8');
  const ciSymRes = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'user', 'kit-tools', 'state-gate.mjs'), '--ci-classify', dir, ciSymBundle], { encoding: 'utf8' });
  assert.equal(ciSymRes.status, 0);
  assert.equal(ciSymRes.stdout.trim(), 'docs/x.md', '--ci-classify must classify symlinked docs/x.md as CRITICAL');
  assert.equal(g('rm', '-f', '--cached', 'docs/x.md').status, 0);

  // 5. P2-1: Tightened .constructor member/binding access, Reflect, and aliased createRequire/require in lexJsForSeal & classifyTier
  const trajPath = path.join(dir, 'user', 'kit-tools', 'trajectory-eval-core.mjs');
  const origTraj = fs.readFileSync(trajPath, 'utf8');
  for (const evasion of [
    "export const a = (() => {}).constructor('return 1')();",
    "export const b = ((x) => x?.constructor)({});",
    "export const { constructor: C } = (() => {});",
    "export const c = Reflect.get(() => {}, 'name');",
    "import { createRequire as cr } from 'node:module';\nconst req = cr(import.meta.url);",
    "import mod from 'node:module';\nexport const d = mod.createRequire(import.meta.url);",
    "import * as mod from 'node:module';\nexport const e = mod;",
    "import { createRequire } from 'node:module';\nconst alias = createRequire;",
    "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst r2 = req;",
    "export function f() { const r = require; return r('./contracts.mjs'); }",
    "export function g(m) { return m.require('./contracts.mjs'); }",
  ]) {
    const lx = lexJsForSeal(evasion);
    assert.equal(lx.ok, true, 'must tokenize cleanly: ' + evasion);
    assert.equal(lx.clean, false, 'lexJsForSeal must flag dynamic evasion: ' + evasion);
    fs.writeFileSync(trajPath, origTraj + '\n' + evasion + '\n', 'utf8');
    assert.equal(classifyTier('user/kit-tools/trajectory-eval-core.mjs', dir, { baseSha }), 'CRITICAL', 'classifyTier must fail closed on: ' + evasion);
  }
  fs.writeFileSync(trajPath, origTraj, 'utf8');
  assert.equal(classifyTier('user/kit-tools/trajectory-eval-core.mjs', dir, { baseSha }), 'MEDIUM');
});

// why: catches R10 Option C (non-critical tests mentioning docs/{builds,ledger,migrations,plans}/ strings stay MEDIUM/HIGH while direct locked-docs paths, CRITICAL writer/gate imports, and hook/rule/gate refs stay CRITICAL) and Fix #1 (board.mjs & plan-drift.mjs HIGH while loop.mjs stays CRITICAL & dynamic createRequire caught)
test('R10 Option C & Fix #1: board.mjs/plan-drift.mjs stay HIGH (loop.mjs CRITICAL), non-critical tests referencing locked-docs strings stay MEDIUM/HIGH, while direct locked-docs paths, CRITICAL imports, and protected hook/rule/gate refs stay CRITICAL', async () => {
  const { classifyPath, classifyTier, isTier0Protected, lexJsForSeal } = await loadSg();
  // --- (e) Fix #1: user/kit-tools/board.mjs & plan-drift.mjs -> HIGH (factory-runners), loop.mjs -> CRITICAL ---
  const boardInfo = classifyPath('user/kit-tools/board.mjs', REPO_ROOT);
  assert.equal(boardInfo.tier, 'HIGH', 'user/kit-tools/board.mjs must classify HIGH, got: ' + JSON.stringify(boardInfo));
  assert.equal(boardInfo.bucket, 'factory-runners');
  assert.equal(boardInfo.autonomous, false, 'HIGH board.mjs remains Owner-gated Day 1');
  assert.equal(classifyTier('user/kit-tools/build-totals.mjs', REPO_ROOT), 'CRITICAL', 'closeout.mjs-imported build-totals.mjs is sealed CRITICAL');
  assert.equal(classifyTier('user/kit-tools/plan-drift.mjs', REPO_ROOT), 'CRITICAL', 'plan-drift.mjs is sealed CRITICAL transitively via closeout.mjs -> build-totals.mjs');
  assert.equal(classifyTier('project/.claude/loop.mjs', REPO_ROOT), 'CRITICAL', 'project/.claude/loop.mjs remains CRITICAL');
  assert.equal(classifyTier('user/kit-tools/event-log.mjs', REPO_ROOT), 'CRITICAL', 'dynamically imported event-log.mjs remains CRITICAL');
  assert.equal(classifyTier('user/kit-tools/ledger.mjs', REPO_ROOT), 'CRITICAL', 'closeout.mjs-imported ledger.mjs remains CRITICAL');

  // Real dynamic createRequire evasion in a CRITICAL file (including live loop.mjs) MUST STILL be caught by lexJsForSeal!
  const loopLex = lexJsForSeal(fs.readFileSync(path.join(REPO_ROOT, 'project', '.claude', 'loop.mjs'), 'utf8'));
  assert.equal(loopLex.ok, true);
  assert.equal(loopLex.clean, false, 'lexJsForSeal must still catch dynamic createRequire in loop.mjs');
  assert.equal(loopLex.evasionReason, 'ALIASED_OR_DYNAMIC_CREATE_REQUIRE');

  const dynCritLex = lexJsForSeal("import { createRequire } from 'node:module';\nexport function load(p) { return createRequire(import.meta.url)(p); }\n");
  assert.equal(dynCritLex.ok, true);
  assert.equal(dynCritLex.clean, false);
  assert.equal(dynCritLex.evasionReason, 'ALIASED_OR_DYNAMIC_CREATE_REQUIRE');

  // Adversarial Fix #1: dynamic createRequire, checked spawnSync, or best-effort spawn of a MEDIUM file inside CRITICAL file MUST STILL seal CRITICAL!
  const { dir, baseSha } = mkRepo();
  assert.equal(classifyTier('user/kit-tools/board.mjs', dir, { baseSha }), 'HIGH');
  const loopInSb = path.join(dir, 'project', '.claude', 'loop.mjs');
  const origLoopSb = fs.readFileSync(loopInSb, 'utf8');

  fs.writeFileSync(
    loopInSb,
    origLoopSb + "\nfunction dynBoard() { try { const p = path.join(ROOT, 'user', 'kit-tools', 'board.mjs'); return createRequire(import.meta.url)(p); } catch {} }\n",
    'utf8',
  );
  assert.equal(classifyTier('user/kit-tools/board.mjs', dir, { baseSha }), 'CRITICAL', 'dynamic createRequire of board.mjs inside CRITICAL file must seal board.mjs CRITICAL');

  fs.writeFileSync(
    loopInSb,
    origLoopSb + "\nfunction checkedBoard() { try { const t = path.join(ROOT, 'user', 'kit-tools', 'board.mjs'); const r = spawnSync(process.execPath, [t]); if (r.status) process.exit(1); } catch {} }\n",
    'utf8',
  );
  assert.equal(classifyTier('user/kit-tools/board.mjs', dir, { baseSha }), 'CRITICAL', 'checked spawnSync of board.mjs inside CRITICAL file must seal board.mjs CRITICAL');

  fs.writeFileSync(
    loopInSb,
    origLoopSb + "\nfunction spawnMed() { try { const t = path.join(ROOT, 'user', 'kit-tools', 'gear-dispatch.mjs'); if (t) spawnSync(process.execPath, [t]); } catch {} }\n",
    'utf8',
  );
  assert.equal(classifyTier('user/kit-tools/gear-dispatch.mjs', dir, { baseSha }), 'CRITICAL', 'best-effort spawn of MEDIUM tool inside CRITICAL file must still seal CRITICAL');
  fs.writeFileSync(loopInSb, origLoopSb, 'utf8');
  assert.equal(classifyTier('user/kit-tools/board.mjs', dir, { baseSha }), 'HIGH');

  // --- (a) Option C: MEDIUM/HIGH tests referencing locked-docs string literals stay MEDIUM/HIGH (v2.6.4 stream-readers, gap-telemetry, board-drift-detail) ---
  const streamTestPath = path.join(dir, 'tests', 'stream-readers.test.mjs');
  fs.writeFileSync(
    streamTestPath,
    [
      "import { test } from './harness.mjs';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      "import { evaluateTrajectory } from '../user/kit-tools/trajectory-eval-core.mjs';",
      '// why: verifies Option C MEDIUM reader test mentioning docs/{ledger,builds,plans,migrations}/ strings stays MEDIUM',
      "test('reads locked-docs string fixtures without inheriting CRITICAL', () => {",
      "  const tmp = '/tmp/sr-fixture';",
      "  const refs = ['docs/ledger/findings.jsonl', 'docs/ledger/runs.jsonl', 'docs/builds/2.6.1.md', 'docs/plans/locked.md', 'docs/migrations/001.md'];",
      "  const joined = path.join(tmp, 'docs', 'ledger', 'runs.jsonl');",
      '  assert.equal(refs.length, 5);',
      '  assert.ok(joined.endsWith(\'runs.jsonl\'));',
      "  assert.equal(evaluateTrajectory([{ outcome: 'pass' }]).ok, true);",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  assert.equal(classifyTier('tests/stream-readers.test.mjs', dir, { baseSha }), 'MEDIUM', 'stream-readers test mentioning locked-docs strings must classify MEDIUM');
  assert.equal(isTier0Protected('tests/stream-readers.test.mjs', dir, { baseSha }), false);

  const gapTelemetryTestPath = path.join(dir, 'tests', 'gap-telemetry.test.mjs');
  fs.writeFileSync(
    gapTelemetryTestPath,
    [
      "import { test } from './harness.mjs';",
      "import assert from 'node:assert/strict';",
      "import '../user/kit-tools/gear-dispatch.mjs';",
      '// why: verifies Option C MEDIUM gap-telemetry test mentioning docs/ledger/findings.jsonl & docs/plans/locked.md stays MEDIUM',
      "test('gap-telemetry locked-docs string refs stay MEDIUM', () => {",
      "  const f = 'docs/ledger/findings.jsonl';",
      "  const r = 'docs/ledger/runs.jsonl';",
      "  const b = 'docs/builds/2.6.1.md';",
      "  const p = 'docs/plans/locked.md';",
      "  const m = 'docs/migrations/001.md';",
      '  assert.equal([f, r, b, p, m].length, 5);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  assert.equal(classifyTier('tests/gap-telemetry.test.mjs', dir, { baseSha }), 'MEDIUM', 'gap-telemetry test mentioning locked-docs strings must classify MEDIUM');
  assert.equal(isTier0Protected('tests/gap-telemetry.test.mjs', dir, { baseSha }), false);

  // Verify --ci-classify 1:1 parity for Option C MEDIUM reader tests
  const ciR10Bundle = kitTemp.makeTemp('sg232d-r10-ci-');
  fs.mkdirSync(path.join(ciR10Bundle, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(ciR10Bundle, 'changed.txt'), 'tests/stream-readers.test.mjs\ntests/gap-telemetry.test.mjs\n', 'utf8');
  fs.writeFileSync(path.join(ciR10Bundle, 'blobs', '1.b64'), fs.readFileSync(streamTestPath).toString('base64'), 'utf8');
  fs.writeFileSync(path.join(ciR10Bundle, 'blobs', '2.b64'), fs.readFileSync(gapTelemetryTestPath).toString('base64'), 'utf8');
  fs.writeFileSync(path.join(ciR10Bundle, 'manifest.tsv'), 'tests/stream-readers.test.mjs\tpresent\t1.b64\ntests/gap-telemetry.test.mjs\tpresent\t2.b64\n', 'utf8');
  const ciR10Ok = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'user', 'kit-tools', 'state-gate.mjs'), '--ci-classify', dir, ciR10Bundle], { encoding: 'utf8' });
  assert.equal(ciR10Ok.status, 0);
  assert.equal(ciR10Ok.stdout.trim(), '', '--ci-classify must allow Option C MEDIUM reader tests referencing locked-docs strings');

  // HIGH reader test (tests/board-drift-detail.test.mjs) importing board.mjs + locked-docs string refs -> HIGH (factory-runners), NOT CRITICAL!
  const bddTestPath = path.join(dir, 'tests', 'board-drift-detail.test.mjs');
  fs.writeFileSync(
    bddTestPath,
    [
      "import { test } from './harness.mjs';",
      "import assert from 'node:assert/strict';",
      "import '../user/kit-tools/board.mjs';",
      '// why: verifies Option C HIGH board-drift-detail test mentioning locked-docs strings stays HIGH',
      "test('board drift detail locked-docs strings stay HIGH', () => {",
      "  const paths = ['docs/builds/2.6.1.md', 'docs/ledger/findings.jsonl', 'docs/ledger/runs.jsonl', 'docs/plans/locked.md', 'docs/migrations/001.md'];",
      '  assert.equal(paths.length, 5);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  const bddInfo = classifyPath('tests/board-drift-detail.test.mjs', dir, { baseSha });
  assert.equal(bddInfo.tier, 'HIGH', 'HIGH board-drift-detail test with locked-docs strings must classify HIGH, got: ' + JSON.stringify(bddInfo));
  assert.equal(bddInfo.bucket, 'factory-runners');

  // --- (b) Option C: Direct paths under docs/{builds,ledger,migrations,plans}/** remain 100% CRITICAL ---
  const directLockedDocs = [
    'docs/ledger/findings.jsonl',
    'docs/builds/2.6.2-lock.md',
    'docs/plans/locked-plan.md',
    'docs/migrations/foo.md',
  ];
  for (const dp of directLockedDocs) {
    assert.equal(classifyTier(dp, dir, { baseSha }), 'CRITICAL', 'direct locked-docs path must remain CRITICAL: ' + dp);
    assert.equal(isTier0Protected(dp, dir, { baseSha }), true, 'direct locked-docs path must remain protected: ' + dp);
  }
  const ciDirectBundle = kitTemp.makeTemp('sg232d-r10-direct-ci-');
  fs.writeFileSync(path.join(ciDirectBundle, 'changed.txt'), directLockedDocs.join('\n') + '\n', 'utf8');
  const ciDirectRes = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'user', 'kit-tools', 'state-gate.mjs'), '--ci-classify', dir, ciDirectBundle], { encoding: 'utf8' });
  assert.equal(ciDirectRes.status, 0);
  assert.deepEqual(ciDirectRes.stdout.trim().split(/\r?\n/), directLockedDocs, '--ci-classify must seal all direct locked-docs paths CRITICAL');

  // --- (c) Option C: Tests importing CRITICAL writers/gates remain 100% CRITICAL ---
  const critImportTests = [
    ['tests/optc-crit-closeout.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/closeout.mjs';\ntest('x', () => { void 'docs/ledger/findings.jsonl'; });\n"],
    ['tests/optc-crit-merge.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/merge-gate.mjs';\ntest('x', () => { void 'docs/ledger/runs.jsonl'; });\n"],
    ['tests/optc-crit-sg.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/state-gate.mjs';\ntest('x', () => { void 'docs/builds/2.6.1.md'; });\n"],
    ['tests/optc-crit-cifix.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/ci-fix-gates.mjs';\ntest('x', () => { void 'docs/plans/locked.md'; });\n"],
  ];
  for (const [relT, body] of critImportTests) {
    fs.writeFileSync(path.join(dir, relT), body, 'utf8');
    assert.equal(classifyTier(relT, dir, { baseSha }), 'CRITICAL', 'test importing CRITICAL writer/gate must remain CRITICAL: ' + relT);
    fs.rmSync(path.join(dir, relT));
  }

  // --- (d) Option C: Tests mentioning protected hook/rule/gate paths or PROTECTED_GATE_FILENAME_RE remain 100% CRITICAL ---
  const protectedRefTests = [
    ['tests/optc-ref-githooks.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void '.githooks/pre-push'; });\n"],
    ['tests/optc-ref-github.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void '.github/workflows/ci.yml'; });\n"],
    ['tests/optc-ref-claude.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void '.claude/guard.cjs'; });\n"],
    ['tests/optc-ref-rules.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'rules/core.md'; });\n"],
    ['tests/optc-ref-standards.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'standards/security.md'; });\n"],
    ['tests/optc-ref-proj-standards.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'project/standards/security.md'; });\n"],
    ['tests/optc-ref-kithooks.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'kit-hooks/ci-fix.cjs'; });\n"],
    ['tests/optc-ref-audits.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'audits/pr-body-audit.mjs'; });\n"],
    ['tests/optc-ref-kit-helpers.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'tests/kit-helpers.mjs'; });\n"],
    ['tests/optc-ref-owner-proof.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'owner-proof.cjs'; });\n"],
    ['tests/optc-ref-guard-outward.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'guard-outward.cjs'; });\n"],
    ['tests/optc-ref-state-gate.test.mjs', "import { test } from './harness.mjs';\nimport '../user/kit-tools/trajectory-eval-core.mjs';\ntest('x', () => { void 'state-gate.mjs'; });\n"],
  ];
  for (const [relT, body] of protectedRefTests) {
    fs.writeFileSync(path.join(dir, relT), body, 'utf8');
    assert.equal(classifyTier(relT, dir, { baseSha }), 'CRITICAL', 'test mentioning protected hook/rule/gate ref must remain CRITICAL: ' + relT);
    fs.rmSync(path.join(dir, relT));
  }

  // Existing tracked-repo CRITICAL tests on live repo remain CRITICAL (via CRITICAL import / .claude/ ref)
  assert.equal(classifyTier('tests/release-check-buffer.test.mjs', REPO_ROOT), 'CRITICAL');
  assert.equal(classifyTier('tests/vendor-prose.test.mjs', REPO_ROOT), 'CRITICAL');

  // --- (e) Fix #1 binding: path.join inside try/catch with spawn must NOT exempt var/outer/Worker leaks ---
  const leakCases = [
    ['var-leak', "import { spawnSync } from 'node:child_process';\nimport path from 'node:path';\nexport async function run() {\n  try { var p = path.join(__dirname, 'user', 'kit-tools', 'board.mjs'); spawnSync(process.execPath, ['--version']); } catch {}\n  return import(p);\n}\n"],
    ['outer-let-leak', "import { spawnSync } from 'node:child_process';\nimport path from 'node:path';\nexport async function run() {\n  let p;\n  try { p = path.join(__dirname, 'user', 'kit-tools', 'board.mjs'); spawnSync(process.execPath, ['--version']); } catch {}\n  return import(p);\n}\n"],
    ['worker-sibling', "import { spawnSync } from 'node:child_process';\nimport { Worker } from 'node:worker_threads';\nimport path from 'node:path';\nexport function run() {\n  try { new Worker(path.join(__dirname, 'user', 'kit-tools', 'board.mjs')); spawnSync(process.execPath, ['--version']); } catch {}\n}\n"],
    ['const-leaked-call', "import { spawnSync } from 'node:child_process';\nimport path from 'node:path';\nexport async function run(sink, dyn) {\n  try { const p = path.join(__dirname, 'user', 'kit-tools', 'board.mjs'); sink(p); spawnSync(process.execPath, [p]); } catch {}\n  return import(dyn);\n}\n"],
    ['spawn-arg-assign', "import { spawnSync } from 'node:child_process';\nimport path from 'node:path';\nexport async function run(dyn) {\n  try { spawnSync(process.execPath, [(globalThis.q = path.join(__dirname, 'user', 'kit-tools', 'board.mjs'))]); } catch {}\n  return import(dyn);\n}\n"],
    ['spawn-arg-wrapper-call', "import { spawnSync } from 'node:child_process';\nimport path from 'node:path';\nexport async function run(leak, dyn) {\n  try { spawnSync(process.execPath, [leak(path.join(__dirname, 'user', 'kit-tools', 'board.mjs'))]); } catch {}\n  return import(dyn);\n}\n"],
    ['const-init-assign', "import { spawnSync } from 'node:child_process';\nimport path from 'node:path';\nexport async function run(dyn) {\n  try { const p = globalThis.q = path.join(__dirname, 'user', 'kit-tools', 'board.mjs'); spawnSync(process.execPath, [p]); } catch {}\n  return import(dyn);\n}\n"],
    ['const-multi-decl', "import { spawnSync } from 'node:child_process';\nimport path from 'node:path';\nexport async function run(dyn) {\n  try { const p = path.join(__dirname, 'user', 'kit-tools', 'board.mjs'), q = p; spawnSync(process.execPath, [p]); } catch {}\n  return import(dyn);\n}\n"],
    ['shadowed-spawnSync', "import path from 'node:path';\nconst spawnSync = (a, b) => import(b[0]);\nexport function run() {\n  try { spawnSync(process.execPath, [path.join(__dirname, 'user', 'kit-tools', 'board.mjs')]); } catch {}\n}\n"],
    ['loader-dot-spawn', "import path from 'node:path';\nexport async function run(loader, dyn) {\n  try { loader.spawn(process.execPath, [path.join(__dirname, 'user', 'kit-tools', 'board.mjs')]); } catch {}\n  return import(dyn);\n}\n"],
  ];
  const loopPath = path.join(dir, 'project', '.claude', 'loop.mjs');
  const origLoop = fs.existsSync(loopPath) ? fs.readFileSync(loopPath, 'utf8') : null;
  fs.mkdirSync(path.dirname(loopPath), { recursive: true });
  fs.mkdirSync(path.join(dir, 'user', 'kit-tools'), { recursive: true });
  const boardPath = path.join(dir, 'user', 'kit-tools', 'board.mjs');
  const origBoard = fs.existsSync(boardPath) ? fs.readFileSync(boardPath, 'utf8') : null;
  fs.writeFileSync(boardPath, 'export const board = true;\n', 'utf8');
  try {
    for (const [label, body] of leakCases) {
      fs.writeFileSync(loopPath, body, 'utf8');
      assert.equal(
        classifyTier('user/kit-tools/board.mjs', dir, { baseSha }),
        'CRITICAL',
        'Fix #1 must NOT exempt non-spawn-bound path.join (' + label + ')',
      );
    }
  } finally {
    if (origLoop !== null) fs.writeFileSync(loopPath, origLoop, 'utf8');
    else fs.rmSync(loopPath, { force: true });
    if (origBoard !== null) fs.writeFileSync(boardPath, origBoard, 'utf8');
    else fs.rmSync(boardPath, { force: true });
  }
  assert.equal(classifyTier('user/kit-tools/board.mjs', REPO_ROOT), 'HIGH', 'live repo board.mjs remains HIGH');
  assert.equal(classifyTier('user/kit-tools/plan-drift.mjs', dir, { baseSha }), 'HIGH', 'unsealed sandbox plan-drift.mjs stays HIGH via Fix #1');
  assert.equal(classifyTier('user/kit-tools/plan-drift.mjs', REPO_ROOT), 'CRITICAL', 'live repo plan-drift.mjs is sealed CRITICAL via closeout.mjs -> build-totals.mjs');
  assert.equal(classifyTier('project/.claude/loop.mjs', REPO_ROOT), 'CRITICAL', 'live repo loop.mjs remains CRITICAL');

  fs.rmSync(streamTestPath);
  fs.rmSync(gapTelemetryTestPath);
  fs.rmSync(bddTestPath);
});
