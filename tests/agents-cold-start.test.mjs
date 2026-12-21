// Cold-start Non-Negotiable rule tweaks, core/evidence refinements, and kit.mjs build byte parity (v2.3.6 U1).

import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from '../scripts/kit.mjs';

const ROOT = process.cwd();
const readUtf8 = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function parseNonNegotiableNumbers(markdown) {
  const start = markdown.indexOf('## Non-Negotiable');
  assert.ok(start >= 0, '## Non-Negotiable heading must exist');
  const rest = markdown.slice(start);
  const end = rest.indexOf('\n---');
  const section = end >= 0 ? rest.slice(0, end) : rest;
  const nums = [];
  for (const line of section.split('\n')) {
    const m = /^(\d+)\.\s+/.exec(line);
    if (m) nums.push(Number(m[1]));
  }
  return { section, nums };
}

// why: guards rule:collaborative-design-locks - pins Non-Negotiable #1..#12 unique numbering and sharpened cold-start clauses in agents-head.md and project/AGENTS.md
test('U1 Non-Negotiable #1..#12 unique numbering and sharpened cold-start clauses', () => {
  const expectedNums = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  for (const rel of ['rules/_parts/agents-head.md', 'project/AGENTS.md']) {
    const text = readUtf8(rel);
    const { section, nums } = parseNonNegotiableNumbers(text);
    assert.deepEqual(nums, expectedNums, `${rel} must number Non-Negotiable items 1..12 with zero collisions`);

    // #1 bulk-override stop line
    assert.match(
      section,
      /^1\.\s+\*\*One issue at a time, locked by the owner\.\*\*.*don't stop until done.*implement the plan.*NEVER override this lock.*STOP and ask before editing any second issue/m,
      `${rel} #1 must carry bulk-override stop clause`,
    );

    // #5 dump-before-edit clause
    assert.match(
      section,
      /^5\.\s+\*\*Tests never yield to implementation:\*\* run the failing test before any edit; dump what the code produces and compare it to the spec;/m,
      `${rel} #5 must carry dump-before-edit clause`,
    );

    // #8 5 Whys + temporary instrumentation clause
    assert.match(
      section,
      /^8\.\s+\*\*Bug, cause unknown:\*\* first dump real state \(add temporary instrumentation if you cannot see it\), never a fix; run the \*\*5 Whys\*\* \(ask why five times\) to a cause you can show; only then fix at that cause/m,
      `${rel} #8 must carry 5 Whys + temporary instrumentation clause`,
    );

    // #9 sharpen in rule module
    assert.match(
      section,
      /^9\.\s+\*\*Same correction twice:\*\*.*sharpen the rule in its rule module\./m,
      `${rel} #9 must require sharpening the rule in its rule module`,
    );

    // #10 preview test
    assert.match(
      section,
      /^10\.\s+\*\*User-facing PR, before merge:\*\*.*\(rule:preview-test\)\./m,
      `${rel} #10 must reference rule:preview-test`,
    );

    // #11 merged Visual choice / UI layout stop line
    assert.match(
      section,
      /^11\.\s+\*\*Visual choice \/ UI layout:\*\*.*NEVER build or edit UI\/layout before showing a rendered wireframe\/options and getting owner approval -- even if asked directly/m,
      `${rel} #11 must carry merged Visual choice / UI layout stop clause`,
    );

    // #12 sweep finding
    assert.match(
      section,
      /^12\.\s+\*\*Sweep finding:\*\* fix it in the same PR\./m,
      `${rel} #12 must carry sweep finding lock`,
    );
  }
});

// why: guards rule:anti-hallucination - pins compact-ritual pointer in rules/core.md and dual-horizon parenthetical in evidence-and-failures.md
test('U1 core.md compact-ritual pointer and evidence-and-failures.md dual-horizon parenthetical', () => {
  const core = readUtf8('rules/core.md');
  assert.match(
    core,
    /\*\*End:\*\*.*Pre-Compact ritual \(rule:compact-ritual\) if near the limit\./,
    'rules/core.md End: must link (rule:compact-ritual)',
  );

  for (const rel of ['rules/evidence-and-failures.md', 'project/standards/evidence-and-failures.md']) {
    const text = readUtf8(rel);
    assert.match(
      text,
      /docs describing an intended end state are not the current state \(judge a pick on current-version fit and end-state fit; a pick a future version will force to change is temporary\)\./,
      `${rel} #anti-hallucination must carry current-version vs end-state fit parenthetical`,
    );
  }
});

// why: guards rule:kit-standards - enforces byte-exact kit.mjs build parity for project/AGENTS.md, evidence-and-failures.md, and generated role-rule skills
test('U1 kit.mjs build byte parity for tracked outputs', () => {
  const out = build({ kit: ROOT });
  assert.match(out.get('project/AGENTS.md') || '', /5 Whys/, 'rebuilt project/AGENTS.md must carry the new 5 Whys clause');
  for (const rel of [
    'project/AGENTS.md',
    'project/standards/evidence-and-failures.md',
    'user/skills/checker-rules/SKILL.md',
    'user/skills/reviewer-rules/SKILL.md',
    'user/skills/researcher-rules/SKILL.md',
  ]) {
    assert.ok(out.has(rel), `kit.mjs build must emit ${rel}`);
    assert.equal(readUtf8(rel), out.get(rel).replace(/\r\n/g, '\n'), `${rel} must match kit.mjs build byte-for-byte`);
  }
});
