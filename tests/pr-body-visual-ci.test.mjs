import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function readRel(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');
}

function getJob(yamlText, jobName) {
  const parts = yamlText.split(new RegExp(`^  ${jobName}:$`, 'm'));
  assert.ok(parts.length > 1, `missing job ${jobName}`);
  return parts[1].split(/^  [a-z-]+:$/m)[0];
}

// why: guards rule:ci-gate catches ci.yml dropping or reordering ui-craft-check.mjs relative to PR-copy steps
test('ci.yml wires ui-craft-check.mjs into the static job before PR-copy steps and preserves Base-copy faults last', () => {
  const ci = readRel('.github/workflows/ci.yml');
  const staticJob = getJob(ci, 'static');
  assert.match(staticJob, /scripts\/ui-craft-check\.mjs/, 'static job must invoke scripts/ui-craft-check.mjs');
  assert.match(staticJob, /- name: UI craft check\n/, 'static job must declare UI craft check step');
  const craftAt = staticJob.indexOf('- name: UI craft check\n');
  const firstOwnAt = staticJob.indexOf("- name: Scrub, the PR's own copy\n");
  assert.ok(craftAt >= 0 && firstOwnAt > craftAt, 'UI craft check must run before first PR-copy step');
  assert.match(staticJob.slice(craftAt, firstOwnAt), /\$RUNNER_TEMP\/base\/scripts\/ui-craft-check\.mjs/, 'UI craft check must run base copy first');
});

// why: guards rule:ci-gate catches pr-body.yml losing the live-PNG parity gate for visual UI changes
test('pr-body.yml enforces live-PNG parity when visual UI files changed without PNG proof', () => {
  const prBody = readRel('.github/workflows/pr-body.yml');
  assert.match(prBody, /- name: Visual PR live-PNG parity\n/, 'pr-body.yml must declare Visual PR live-PNG parity step');
  const stepAt = prBody.indexOf('- name: Visual PR live-PNG parity\n');
  const auditAt = prBody.indexOf('- name: PR body audit\n');
  const recordAt = prBody.indexOf('- name: The fix lines match the build record\n');
  assert.ok(stepAt > auditAt && stepAt > recordAt, 'live-PNG parity step must run after base-copy audit steps');
  const stepText = prBody.slice(stepAt);
  assert.match(stepText, /PR_BASE:\s*origin\/\$\{\{\s*github\.base_ref\s*\}\}/, 'step must bind PR_BASE via env');
  assert.match(stepText, /\.svg/, 'step must detect .svg mockup embeds');
  assert.match(stepText, /\.png/, 'step must require live .png proof');
  assert.match(stepText, /exit 1/, 'step must block mockup-only SVG PR bodies');
});

// why: guards rule:ci-gate catches missing live-PNG parity checks or hand-edited generated audit copies
test('live-PNG parity check is present in U14 owner-tty patch or applied pr-body-audit.mjs without hand-editing generated copy', () => {
  const patchPath = path.join(REPO_ROOT, '.t3', 'scratch', 'v272-owner-tty', 'U14-owner-tty.patch');
  const auditPath = path.join(REPO_ROOT, 'project', '.claude', 'pr-body-audit.mjs');
  if (fs.existsSync(patchPath)) {
    const patch = fs.readFileSync(patchPath, 'utf8').replace(/\r\n/g, '\n');
    // pin: 1 a machine reads it (git diff header)
    assert.match(patch, /^diff --git a\/project\/\.claude\/pr-body-audit\.mjs b\/project\/\.claude\/pr-body-audit\.mjs$/m);
    assert.match(patch, /\+.*live PNG parity/i, 'patch must add live PNG parity check row');
    assert.match(patch, /\+.*mockup-only \.svg/i, 'patch must block mockup-only .svg embeds');
    assert.match(patch, /\+.*\.png/i, 'patch must check live .png proof');
    assert.doesNotMatch(patch, /user\/kit-tools\/audits\/pr-body-audit\.mjs/, 'patch must never hand-edit generated audit copy');
  } else {
    const audit = fs.readFileSync(auditPath, 'utf8').replace(/\r\n/g, '\n');
    assert.match(audit, /live PNG parity/i, 'pr-body-audit.mjs must include live PNG parity check row');
    assert.match(audit, /mockup-only \.svg/i, 'pr-body-audit.mjs must block mockup-only .svg embeds');
    assert.match(audit, /\.png/i, 'pr-body-audit.mjs must check live .png proof');
  }
});
