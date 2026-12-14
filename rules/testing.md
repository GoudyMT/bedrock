---
id: testing
load: files
paths:
  - "**/*.test.*"
  - "**/*.spec.*"
  - "tests/**"
when: Before planning or writing tests, and when a test file is opened.
tags:
  tdd: test first, test-driven, red green, write tests
  ci-gate: ci, pipeline, checks, green, when to run tests, hook, full gate, verification gate, exit code
  test-lanes: slow tests, fast lane, test size, ci budget, large test
  test-integrity: failing test, weaken, skip, assertion
  test-value: useful tests, fluff, test count, coverage
  sdd-triangle: spec, drift, adr, superseded
---

# Testing

## Test-Driven Development (TDD) {#tdd}

**Mandatory for every change in behaviour** (a feature, a bugfix), presentational, config and route-shell code included; a change with no behaviour in it (wording, docs, a removal) owes no new test (rule:test-value): RED (a failing test for the smallest behaviour, failing for the right reason - a compiling stub, not a 404 or type error) -> GREEN (minimum code) -> REFACTOR. Never defer the testable slice; a plan note deferring a test covers only parts needing unbuilt pieces - else surface the fork to the owner. Why: a test written after the code tests the code, not the requirement.

- **Coverage targets:** pure logic - every branch a caller or bad input can reach; UI - render + interaction + state; boundaries - contract + mocked integration; critical paths - E2E.
- **Exercise failure paths:** force failure / recovery branches and assert the restore (byte-compare), not just an error printed. A feature failing at its first gate has no coverage after it - go look downstream.
- **Verify the output artifact, not just the run:** diff real input -> output and search it for every form of loss; a gate proves only the property it checks, so each property the artifact needs gets its own check. Why: a green run can ship destroyed content.
- **First, per component:** acceptance criteria as test specs, edge cases, failure modes; then tests; then code. **Fixtures look like the data** - derived from real identity rules (the id builder, the slug function) and samples (length, character set, punctuation); shared ones live in one module. Why: tidy fixtures hide the cases worth testing.
- **Differential shadow parity (rewrite-or-port):** a rewrite, a port or a `*-core` split meets the `rewrite-or-port` horizon trigger and proves parity RED first: a recorded corpus runs through the old and new code with `scripts/diff-shadow.mjs` (stage checkpoints, mismatches grouped by fingerprint), and the plan's "## Differential Shadow" section names that corpus. Parity is the bar before merge. Why: a port passed 97 of 100 unit tests while 177 of 240 real inputs came out different.
- **Separated test teams** (contract with real types -> test agent -> adversarial inspector -> implementer who cannot edit the test) are heavy: foundation logic only (crypto, codecs, state machines, ranking).
- **Layout:** tests beside source (`<source>.test.<ext>`), E2E in `tests/`. <!-- PROJECT ADAPTER A8 -->

## CI Gate {#ci-gate}

**"Green" = every step of every CI workflow file**, not a remembered subset - or name the skipped step and why. Before a PR run the tests covering the change, however small (no CI on the PR: the full suite once locally); "reasoned unaffected" is not "ran it green"; copy each command from a full read of the workflow (a folded run block is one command); re-run the dependency audit before the PR and before merge commands. A test runner may reuse a server already on its port and test a stale build - check who owns it, never kill the owner's. Why: a remembered subset is how red mains happen. <!-- PROJECT ADAPTER A9/A10 -->

**The exit code is the gate, and exit-masking breaks it:** echo the exit code and never filter a gate's output through an invented pattern or a masking pipe or tail (`| tail`, `| head`, `|| true`, `; echo done`): the pipe's own status replaces the gate's, so a red run reads green. Run the gate bare, then read what it printed.

**The 3-tier verification gate** (the same three on the kit's own repo, which self-hosts it): (1) the tests that cover the change, run locally; (2) `unit-check` over the unit's files, which holds the unit to its plan; (3) CI, which runs the full suite (the kit's own CI also runs the guard proofs). A unit is never reported done on tier 1 alone, and a green tier 3 is the gate before merge.

**Cadence (how often, never how strict):** test first, the break check and the gate before every PR never change.
- **Decide up front:** copy lines and, in a project with size budgets (rule:size-budgets), a size-raise band are settled at plan approval; one scheduled check-in per phase; a raise inside the band is not a stop.
- **Commit hook:** lint, format, type check, the whole fast suite, and only the slow (browser) tests related to staged code. Configs, workflows, the lockfile, files outside the source folders, or any deletion run everything. Prove the narrowing with a known-bad control (break a test, see red) before relying on it. Every commit runs the hook, builder commits included.
- **Full gate:** once per phase end and before every PR (where CI runs the suite, a push and CI's run is that gate); independent steps run side by side, every step still runs; E2E never runs beside a build (shared folders and servers). A fix after an Op-Test re-runs only the touched suites; the PR's final gate covers the rest. Size budgets are measured once per batch; bisect only when a line is over. The hook and the gate first run `node .claude/load-guard.cjs` (refuses CPU over 40% averaged over 3 s; a starved machine fails tests falsely).
- **Fix sets:** each test a fix names must fail on the code before it; CI's test check states it per fix. Why: with no re-sweep, the failing-first test catches a half-done fix.
- **Let CI do its job:** run targeted tests locally (the ones covering the change: the runner's change selection where there is one, else the touched files' tests and their callers'); CI runs the rest. Red in CI: reproduce only what failed. Why: a full local run costs minutes each time and finds what CI finds.
- **CI fix batching:** on a red CI run, wait for the full matrix, root-cause the failures one by one, verify each locally, then push once. Why: a push per failure spends a CI run on each.
- **Crashes:** a crash failing a step in seconds (access violation, segfault, spawn failure) is logged (date, step, what else ran), not investigated; retry once alone; after two identical ones propose a restart. A loaded machine times out heavy tests: wait for quiet, never raise a limit.
- **Reviewer step limit:** each reviewer is held to its step limit; over is a contract miss.
- **Reviewer models (the owner, 2026-11-17):** a role runs on the model it names, else the mid model; security and the novel lens run on the top model, and `pre-pr-sweep/approve.mjs` refuses the mid model on them. Every high finding is re-checked on the top model.

## Test Lanes {#test-lanes}

Size a test by what it needs, not its type: **small** (one process), **medium** (this machine), **large** (another machine, a real service, a browser, a live model); ask before writing it. Large tests live in the slow-lane folder (`tests/slow`, or `.kit/lanes.json`). Two lanes on one PR, both required to merge: the fast lane reports first; the slow lane runs beside it, on by a job-level `if` when its folder holds a test, never a path filter. `node .claude/lane-state.mjs` reports one lane, two lanes or over budget (fast lane over its budget, default 3 minutes, 3 PR runs in a row); then the levers in order: measure, parallel (workers inside the job, then shards), cancel stale runs, change-scoped selection, and moving a test to the slow lane last. A lane over about 2 to 3 minutes is sharded, packed by each test's last run time so the shards finish together (a file-count runner needs a time-sorted file list). A fast test over its limit (300 s) fails: fix or move it, with the reason. A bug the slow lane catches gets a fast test before its fix. The owner's alone: a lane leaving the merge decision. A security or owner-rule test never changes lane for speed. Model-calling evals run in their own lane against the owner's threshold. **CI shape:** `_Templates/ci-<stack>.yml`; gaps: `node .claude/ci-shape.mjs`. pytest lanes: the template's comments. Why: fast feedback without lowering the gate.

## Test Integrity (Tests Never Yield to Implementation) {#test-integrity}

**NEVER compromise a test to pass the implementation.** Why: a test that always passes gives false confidence and ships green bugs.

**When a test fails (verification-first):** don't touch the test; (1) dump what the implementation produces; (2) compare to the spec's intent; (3) implementation wrong -> fix it; (4) test wrong (wrong place, outdated detail) -> fix it to the spec's intent, documented. Skipping the dump compromises the test by assumption.

**Allowed:** moving a test's LOOKUP location (assertion unchanged, output verified correct there FIRST); a spec assertion change only after a spec change locked with the owner; diagnostics; a documented platform skip only when the TEST PLATFORM lacks the API (the comment says why and where real coverage comes from). **Forbidden:** weakening an assertion; relaxing a regex; ranges wider than the spec; "close enough"; silent catches around assertions; `.skip()` on a real failure; deleting a "flaky" test without its root cause; moving a lookup unverified.

**Integrity is the line, not immutability.** Maintenance that does not lower what a test proves: (1) raising the bar (new case, tighter assertion, security coverage); (2) realigning an expected value to a LOCKED rename (matcher, strength, intent unchanged) - in a loop only when pre-listed in its contract. **Always a hard halt:** anything that would let genuinely broken behaviour pass. Why: the gap between "test passes" and "code is correct" is where low-effort products live.

## Test Value (Practical Tests, Not Test Counts) {#test-value}

**Every test names the real use or real failure it guards** - a person on a screen, a caller or agent on an API, an attacker's input, a bug that happened. No answer -> not written. Coverage and counts are signals, never goals. Why: fluff raises counts and upkeep, not confidence.

**Proof by break:** break the code the way a real bug would and show the row that turns red, on an assertion. A row no plausible bug reddens is rewritten or cut; a plausible bug no row catches gets a row.

- **Keep:** behaviour through its user's seam (screen, exported function, protocol), not private helpers; every security / privacy / legal rule and reachable failure path; boundaries, one case each side; a named regression test per real bug; table rows only for distinct branches or real inputs.
- **Cut:** tests restating the code; second proofs; assertions on freely changeable internals; rows reaching no new branch; tests passing against a do-nothing stub (unless a break-checked "nothing happens" check).
- **A new test stays** only if it fails first and catches a mutant or guards a security / owner rule.
- **Checked by:** the break check; builders naming the use of any test beyond the brief; checkers' `test-value` findings (keep / cut / repoint per added or edited test); the sweep's Test Value agent; **fix forward** (cut fluff only in files a PR already touches, when cheap and safe).
- **Word pins:** the exact-words rule is in rule:kit-standards (a test pins words only when the words are the behaviour).

## Spec-Driven Development (SDD) Triangle {#sdd-triangle}

**Spec + tests + code stay in sync;** a change at one vertex examines the other two. Code changed -> spec updated, tests cover it? (else justify in the PR, ADR if structural). Tests changed -> did the spec require it? Spec changed -> plan the drift fix in `_Active Plan.md`. Pre-merge, source changed without spec, ADR or tests gets a why. Why: silent spec drift makes a later session re-implement the old behaviour.

**A structural decision gets an ADR: the adr skill** (MADR format from the project's template, numbered, indexed, the audit, two examples).

**Locked-Decision Drift Markers.** When code deviates from a locked ADR / spec decision, the SAME session amends every affected location (with a Revision History line), or puts `> SUPERSEDED (<date>): <what changed> - see <pointer>` at EACH one AND logs the pending sync in the plan's "Execution Notes & Deviations". The rewrite may batch, the WARNING may not; markers link forward and never delete the old prose. Why: a reader landing on a stale line will not know to read the plan addendum.
