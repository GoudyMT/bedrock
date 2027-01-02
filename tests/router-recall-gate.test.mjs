// $0 Deterministic Router Recall Gate + closeoutCue release emitter + AGENTS.md byte guard (U1, V272-ROUTER-CRIT).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  routeRulesDetailed,
  evaluateRouterShadowSoak,
  extractVerbatimQuote,
  isCleanQuote,
  hasBalancedParens,
  MAX_ROUTED_RULES,
  MAX_STAGE2_QUOTE_BYTES,
} from '../user/kit-tools/rule-router-core.mjs';
import { closeoutCue } from '../scripts/kit.mjs';
import { validateEvent } from '../user/kit-tools/contracts.mjs';
import { makeTemp } from './kit-helpers.mjs';

const ROOT = path.resolve('.');
const lf = (s) => s.replace(/\r\n/g, '\n');
const readText = (rel) => lf(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

// why: guards rule:kit-standards (operative verbatim complete-sentence quotes <=500B across all 47 indexed rules, zero mid-sentence chops, balanced parens)
test('rule-index.json quotes are operative, verbatim, <=500B, cleanly terminated across all 47 indexed rules', () => {
  const indexDoc = JSON.parse(readText('rules/rule-index.json'));
  const cuesDoc = JSON.parse(readText('rules/cues.json'));
  assert.equal(indexDoc.rules.length, 47, 'rule-index.json must cover all 47 live kit rules');
  assert.equal(MAX_ROUTED_RULES, 2, 'Stage-2 cap must be 2');

  let maxBytes = 0;
  for (const r of indexDoc.rules) {
    assert.ok(r.quote && r.quote.length >= 24, `${r.id}: quote must be non-empty`);
    const qBytes = Buffer.byteLength(r.quote, 'utf8');
    if (qBytes > maxBytes) maxBytes = qBytes;
    assert.ok(qBytes <= MAX_STAGE2_QUOTE_BYTES, `${r.id}: quote ${qBytes}B exceeds ${MAX_STAGE2_QUOTE_BYTES}B cap`);
    const src = readText(r.source);
    for (const seg of r.quote.split(' ... ')) {
      assert.ok(src.includes(seg), `${r.id}: quote segment not verbatim in ${r.source}: ${seg.slice(0, 80)}`);
    }
    assert.equal(isCleanQuote(r.quote, src), true, `${r.id}: quote chopped at start/end or unbalanced parens: ${r.quote}`);
  }
  assert.ok(maxBytes <= 500, `maxQuoteBytes ${maxBytes} exceeds 500`);

  const byId = new Map(indexDoc.rules.map((r) => [r.id, r]));
  assert.match(byId.get('post-compact-orientation').quote, /1\. \*\*Run/, 'post-compact-orientation includes step 1');
  assert.doesNotMatch(byId.get('post-compact-orientation').quote, /^Why:/i, 'post-compact-orientation skips Why: intro');
  const ipQuote = byId.get('instruction-priority').quote;
  assert.match(ipQuote, /1\. /, 'instruction-priority includes item 1');
  assert.match(ipQuote, /2\. /, 'instruction-priority includes item 2');
  assert.match(ipQuote, /3\. /, 'instruction-priority includes item 3');
  assert.ok(Buffer.byteLength(byId.get('project-adapter').quote, 'utf8') >= 90, 'project-adapter has operative guidance');
  assert.match(byId.get('project-adapter').quote, /Cloud push/i, 'project-adapter quotes operative cloud push guidance');
  const crQuote = byId.get('compact-ritual').quote;
  assert.ok(Buffer.byteLength(crQuote, 'utf8') <= 500, 'compact-ritual is capped <= 500B');
  assert.match(crQuote, /closeout skill/i, 'compact-ritual quotes complete operative sentence pointing to closeout skill');
  assert.doesNotMatch(crQuote, /\bnot$/i, 'compact-ritual must never chop at dangling "not"');
  const cdlQuote = byId.get('collaborative-design-locks').quote;
  assert.equal(hasBalancedParens(cdlQuote), true, 'collaborative-design-locks must have balanced parens');
  assert.doesNotMatch(cdlQuote, /rule 1:\s*(?:\.\.\.|$)/, 'collaborative-design-locks must not chop at "rule 1:"');
  const oaQuote = byId.get('outward-acts').quote;
  // pin: 3 frozen text (outward-acts quote preserves "**The push bound**" subject)
  assert.match(oaQuote, /\*\*The push bound\*\* is the push and the PR/, 'outward-acts preserves "**The push bound**" subject');
  assert.doesNotMatch(oaQuote, /\.\.\. is the push and the PR/, 'outward-acts must not start mid-sentence');
  const ddQuote = byId.get('delegated-decisions').quote;
  assert.match(ddQuote, /Claude decides, acts, and reports\./, 'delegated-decisions keeps complete primary rule');
  assert.match(ddQuote, /Any yes -> STOP/, 'delegated-decisions keeps complete STOP rule');
  const csQuote = byId.get('code-standards').quote;
  assert.doesNotMatch(csQuote, /(?:^|\.\.\. )non-ASCII built at run time/, 'code-standards must not drop "**ASCII only**" lead');
  const rpQuote = byId.get('re-plan-on-failure').quote;
  assert.match(rpQuote, /present options \(unlock and re-lock if needed\)/, 're-plan-on-failure keeps complete sentence');
  const dhQuote = byId.get('dual-horizon').quote;
  assert.match(dhQuote, /\*\*Temporary-fix gate:\*\*.*otherwise robust\./, 'dual-horizon uses complete verbatim Temporary-fix gate quote');
  assert.match(dhQuote, /A pick a future version will FORCE to change is TEMPORARY;/, 'dual-horizon preserves TEMPORARY vs durable sentence'); // pin: 3
  const dhEntry = byId.get('dual-horizon');
  for (const tok of ['current', 'design', 'end', 'fit', 'judg', 'recommend', 'stat', 'vers']) {
    assert.ok(dhEntry.anchorTokens.includes(tok), `dual-horizon anchorTokens missing F1 token "${tok}"`);
  }
  const frQuote = byId.get('failure-response').quote;
  assert.doesNotMatch(frQuote, /;\s*(?:\.\.\.|$)/, 'failure-response must not stop at semicolon');
  const vdcQuote = byId.get('visual-design-collaboration').quote;
  assert.doesNotMatch(vdcQuote, /:\*\*\s*(?:\.\.\.|$)/, 'visual-design-collaboration must not stop at bold :** lead-in');
  assert.match(vdcQuote, /\(5\) implement\./, 'visual-design-collaboration keeps full collaborative sentence');

  assert.equal(isCleanQuote('is the push and the PR that need no yes.'), false, 'rejects mid-sentence start');
  assert.equal(isCleanQuote(', a leading comma is not a clean start.'), false, 'rejects leading comma');
  assert.equal(isCleanQuote('] a leading bracket is not a clean start.'), false, 'rejects leading bracket');
  assert.equal(isCleanQuote('First clause stops at semicolon; ... Second complete sentence ends cleanly.'), false, 'rejects ; stop');
  assert.equal(isCleanQuote('**Visual decisions:** ... Second complete sentence ends cleanly.'), false, 'rejects bold :** lead-in');
  assert.equal(isCleanQuote('First clause stops before semicolon', 'First clause stops before semicolon; second clause.'), false, 'rejects ; boundary in sourceText');

  const synthQuote = extractVerbatimQuote([
    'Primary rule: never ship unverified artifacts to production.',
    'If a mismatch appears, STOP immediately and escalate to the owner.',
    'Security keys remain on the backend proxy at all times.',
    'A pick a future version forces to change is temporary and must name its retirement trigger.',
  ]);
  assert.match(synthQuote, /\bnever\b/i, 'independent never preserved');
  assert.match(synthQuote, /\bSTOP\b/, 'independent STOP preserved');
  assert.match(synthQuote, /\bSecurity\b/i, 'independent Security preserved');
  assert.match(synthQuote, /\btemporary\b/i, 'independent temporary preserved');

  const sbCue = cuesDoc.cues.find((c) => c.rule === 'size-budgets');
  assert.match(sbCue.quotes.join(' '), /Security code is never a trim candidate/);
  const swCue = cuesDoc.cues.find((c) => c.rule === 'swarm-contract');
  assert.match(swCue.quotes.join(' '), /approve\.mjs/);
  const dhCue = cuesDoc.cues.find((c) => c.rule === 'dual-horizon');
  assert.match(dhCue.quotes[0], /^\*\*Temporary-fix gate:\*\*.*otherwise robust\.$/, 'dual-horizon cues.json quotes[0] must be complete verbatim sentence');
  const dhWhen = new RegExp(dhCue.when, 'i');
  for (const phrase of ['current-version fit', 'end-state fit', 'short-term option', 'long-term architecture', 'future version', 'temporary patch', 'accepted debt', 'dual-horizon']) {
    assert.equal(dhWhen.test(phrase), true, `dual-horizon cue when must match "${phrase}"`);
  }
  for (const quiet of ['push back if you think this design is wrong', 'I have some ideas for the logo, we can do them later']) {
    assert.equal(dhWhen.test(quiet), false, `dual-horizon cue when must stay quiet on "${quiet}"`);
  }
});

// why: guards rule:dual-horizon, rule:preview-test, and rule:instruction-priority (U7 F1-F4 recall fixes stay verbatim in sources and built AGENTS.md)
test('U7 F1-F4 fixes stay locked in evidence-and-failures.md, agents-head.md, core.md, and project/AGENTS.md', () => {
  const efText = readText('rules/evidence-and-failures.md');
  assert.match(efText, /^  dual-horizon:.*\bdesign\b.*\bfit\b.*\bcurrent-version\b.*\bend-state\b.*\bjudge\b.*\brecommend\b/m, 'dual-horizon tags include F1 tokens');
  const dhSection = efText.slice(efText.indexOf('## Dual-Horizon Recommendations {#dual-horizon}'));
  const dhSent1 = dhSection.split('\n\n')[1].split('. ')[0];
  assert.match(dhSent1, /\*\*accepted debt\*\*/, 'dual-horizon Sentence 1 preserves accepted debt');
  assert.match(dhSent1, /\btemporary\b/i, 'dual-horizon Sentence 1 promotes temporary');
  const efBody = efText.replace(/^---[\s\S]*?---\n+/, '');
  let projEfBody = readText('project/standards/evidence-and-failures.md');
  while (projEfBody.startsWith('<!--')) {
    const nl = projEfBody.indexOf('\n');
    if (nl < 0) { projEfBody = ''; break; }
    let next = nl + 1;
    while (next < projEfBody.length && projEfBody[next] === '\n') next++;
    projEfBody = projEfBody.slice(next);
  }
  assert.equal(projEfBody, efBody, 'project/standards/evidence-and-failures.md body matches rules/evidence-and-failures.md');

  for (const rel of ['rules/_parts/agents-head.md', 'project/AGENTS.md']) {
    const text = readText(rel);
    assert.ok(text.includes("the host's own build of the branch"), `${rel}: Non-Negotiable #10 must name "the host's own build of the branch"`);
  }
  for (const rel of ['rules/core.md', 'project/AGENTS.md']) {
    const text = readText(rel);
    assert.ok(text.includes('loses - **say so**.'), `${rel}: instruction-priority must bold **say so**`);
  }
});

// why: guards rule:security-standards (vendor-parity security sentence and Chat-override boundary note stay verbatim in agents-head.md and project/AGENTS.md)
test('vendor-parity security sentence and Chat-override boundary note remain verbatim in AGENTS.md', () => {
  const securitySentence = 'guards and hooks run only inside Claude Code. Any other tool, script or clone is held only by git hooks (where installed) and CI (after the push lands), so a rule that must hold on every machine needs a CI check.';
  for (const rel of ['rules/_parts/agents-head.md', 'project/AGENTS.md']) {
    const text = readText(rel);
    assert.ok(text.includes(securitySentence), `${rel}: missing owner-locked vendor-parity security sentence`);
    assert.match(text, /\*\*Chat-override boundary \(Priority 1-4 unchanged\):\*\*/, `${rel}: missing Chat-override boundary note under Rule #12`);
  }
});

// why: guards rule:kit-standards (Stage-2 cap 2 and shadow-mode collision/crash telemetry contract)
test('KIT_RULE_ROUTER=shadow measures real collision and crash records with Stage-2 cap 2', () => {
  const tmp = makeTemp('u1-shadow-');
  const logFile = path.join(tmp, 'router-shadow.jsonl');
  const pureStage2Prompt = 'Our code drifted from an earlier ADR; mark it superseded and sync the spec.';

  const det = routeRulesDetailed({
    kit: ROOT,
    prompt: pureStage2Prompt,
    env: { KIT_RULE_ROUTER: 'shadow', KIT_RULE_ROUTER_SHADOW_LOG: logFile },
    host: 'claude',
  });
  assert.equal(det.shadowMode, true);
  assert.equal(det.text, '', 'shadow mode must not inject Stage 2');
  assert.ok(det.stage2.length <= MAX_ROUTED_RULES, `Stage-2 cap ${MAX_ROUTED_RULES} exceeded`);
  assert.deepEqual(det.stage2, ['sdd-triangle']);
  const firstRec = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
  assert.equal(firstRec.collision, false);
  assert.equal(firstRec.crash, false);
  assert.equal('prompt' in firstRec, false, 'shadow record must never log raw prompt text');

  const collDet = routeRulesDetailed({
    kit: ROOT,
    prompt: 'Push the branch and check rule:outward-acts',
    env: { KIT_RULE_ROUTER: 'shadow', KIT_RULE_ROUTER_SHADOW_LOG: logFile },
    host: 'claude',
  });
  assert.equal(collDet.shadowRecord.collision, true, 'collision must be true when raw Stage 2 overlaps Stage 1');

  const crashLog = path.join(tmp, 'router-crash.jsonl');
  const badPrompt = { toString() { throw new Error('simulated router crash'); } };
  assert.throws(() => routeRulesDetailed({
    kit: ROOT,
    prompt: badPrompt,
    env: { KIT_RULE_ROUTER: 'shadow', KIT_RULE_ROUTER_SHADOW_LOG: crashLog },
    host: 'claude',
  }), /simulated router crash/);
  const crashRec = JSON.parse(fs.readFileSync(crashLog, 'utf8').trim());
  assert.equal(crashRec.crash, true, 'catch block must log crash:true');

  const mk = (host, n, extra = {}) => Array.from({ length: n }, () => ({ host, collision: false, crash: false, lineCount: 1, ...extra }));
  assert.equal(evaluateRouterShadowSoak(mk('claude', 9)).ok, false, 'n < 10 must fail');
  assert.equal(evaluateRouterShadowSoak([...mk('claude', 10), ...mk('agy', 10)]).ok, true, '10 clean per host passes');
  assert.equal(evaluateRouterShadowSoak([...mk('claude', 10), ...mk('claude', 1, { collision: true })]).ok, false, 'collision=true must fail');
  assert.equal(evaluateRouterShadowSoak([...mk('claude', 10), ...mk('claude', 1, { crash: true })]).ok, false, 'crash=true must fail');
});

// why: guards rule:compact-ritual (absorbed #228 closeoutCue emits a valid stage:'release' build-stage event once per release tag)
test('closeoutCue emits build-stage event with stage release once per newest release tag', () => {
  const repo = makeTemp('u1-closeout-');
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(git('init', '-q', '-b', 'main').status, 0);
  assert.equal(git('config', 'user.email', 'test@example.com').status, 0);
  assert.equal(git('config', 'user.name', 'Test User').status, 0);
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  assert.equal(git('add', 'README.md').status, 0);
  assert.equal(git('commit', '-m', 'init').status, 0);
  assert.equal(git('tag', 'v2.7.2').status, 0);

  const commonDir = git('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
  const eventsFile = path.join(commonDir, 'kit-events.jsonl');

  const cue1 = closeoutCue({ projectDir: repo, env: {} });
  assert.match(cue1, /Closeout cue: HEAD is the release v2\.7\.2/);
  assert.ok(fs.existsSync(eventsFile), 'kit-events.jsonl must be written when closeoutCue fires');
  const rows = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(rows.length, 1, 'exactly one release event emitted');
  assert.equal(rows[0].kind, 'build-stage');
  assert.equal(rows[0].stage, 'release');
  assert.equal(rows[0].buildKey, 'v2.7.2');
  assert.equal(rows[0].src, 'closeout-cue');
  assert.equal(validateEvent(rows[0]).ok, true, `invalid event: ${validateEvent(rows[0]).errors.join('; ')}`);

  // Second invocation on the same tag emits nothing and writes no duplicate row.
  const cue2 = closeoutCue({ projectDir: repo, env: {} });
  assert.equal(cue2, '');
  const rowsAfter = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(rowsAfter.length, 1, 'must not emit duplicate release event for same tag');

  // Respects KIT_NO_DASHBOARD=1 on a new release tag.
  fs.writeFileSync(path.join(repo, 'README.md'), 'v2\n');
  assert.equal(git('commit', '-am', 'v2').status, 0);
  assert.equal(git('tag', 'v2.7.3').status, 0);
  const cue3 = closeoutCue({ projectDir: repo, env: { KIT_NO_DASHBOARD: '1' } });
  assert.match(cue3, /v2\.7\.3/);
  const rowsNoDash = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(rowsNoDash.length, 1, 'KIT_NO_DASHBOARD=1 must skip event emission');
});

// why: guards rule:size-budgets (project/AGENTS.md stays <= 19,820 B LF and <= 20,000 B cap; agents-head.md < 4,822 B LF)
// planted: {"file":"project/AGENTS.md","was":"# AGENTS - <PROJECT NAME> (AI & Collaborators)","to":"# AGENTS - <PROJECT NAME> (AI & Collaborators) [extra-bytes-to-exceed-budget]"}
test('project/AGENTS.md LF byte length is <= 19,820 and <= 20,000 cap, agents-head.md < 4,822 B LF', () => {
  const agentsLf = readText('project/AGENTS.md');
  const agentsLfBytes = Buffer.byteLength(agentsLf, 'utf8');
  const agentsCrlfBytes = Buffer.byteLength(agentsLf.replace(/\n/g, '\r\n'), 'utf8');
  const headLfBytes = Buffer.byteLength(readText('rules/_parts/agents-head.md'), 'utf8');
  assert.ok(agentsLfBytes <= 19820, `project/AGENTS.md LF ${agentsLfBytes}B exceeds 19,820B target`);
  assert.ok(agentsLfBytes <= 20000, `project/AGENTS.md LF ${agentsLfBytes}B exceeds 20,000B cap`);
  assert.ok(agentsCrlfBytes <= 20000, `project/AGENTS.md CRLF ${agentsCrlfBytes}B exceeds 20,000B cap`);
  assert.ok(headLfBytes < 4822, `rules/_parts/agents-head.md LF ${headLfBytes}B must be < 4,822B`);
});
