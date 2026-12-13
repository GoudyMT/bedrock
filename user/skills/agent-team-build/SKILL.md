---
name: agent-team-build
description: Build an approved feature with a team of agents, in batch or orchestrated mode. Each role runs on the model the step table in kit.config.json names. Use once the user has approved the plan, or when the user runs /agent-team-build.
---

# Agent-Team Build

Ship more work per session without lowering the bar. This file is the same in every project. Project-specific fields live in the project's adapter. Batch: the main session leads. Orchestrated: the main session oversees one lead per phase. The mode choice, the setup check, the role table and the scoreboard are in [references/patterns-and-dispatch.md](references/patterns-and-dispatch.md).

## When to use it, and when not

**Use it** for a feature or fix batch with three or more units of real, testable work.

**Do not use it** for a small or tightly coupled change (the lead does it), for design work (decisions stay with the user), or for anything the adapter lists as a hard stop until the user has cleared it.

## The flow

Every build has a written plan file that every agent reads before its unit runs: the lead writes it from [templates/batch-plan.md](templates/batch-plan.md), and `{{CLAUDE_HOME}}/kit-tools/plan-check.mjs <plan.md> [--records <folder>]` refuses a plan whose Units table lacks a column, names no file or run order, or has a fault in the plan graph, then checks the saved hand-back records against it.

1. **Plan (lead).** Rank the work by user value. One plan from [templates/batch-plan.md](templates/batch-plan.md): exact files, tests to write first, the done-condition, and the collision list from a repo-wide search. Name the base commit. Mark what may run in parallel.
2. **Approve (user).** The user's approval of the plan starts the build. Hard-stop questions are answered here, together.
3. **Build (builders).** One brief per unit from [templates/builder-brief.md](templates/builder-brief.md). Parallel units run at once, each with its own ports.
4. **Check.** A per-unit checker runs only on a high-risk unit. Brief it from [templates/checker-brief.md](templates/checker-brief.md). Verdict: **PASS**, **FIX** or **ESCALATE**. A FIX goes back to the same builder. At most 2 FIX rounds; then the lead finishes the unit or escalates.

5. **Integrate (lead).** Before a unit merges, the lead folds or drops each new test that catches nothing: the value check (the project's test-value step) lists the tests no flip they reach catches, and a test that catches nothing is folded into another or dropped before the unit merges. Apply the units onto the feature branch in plan order (cherry-pick from each builder's
   branch, with a blob check per file against the builder's commit) and resolve any conflict. Every pick goes through the commit hook. Run the size checks once
   per batch, after all picks: units that each fit alone can overflow a budget together; only when a budget is over,
   bisect by re-checking per pick. A trim pass's brief
   carries an allow-list of what may be trimmed; the lead diffs each trim commit against it before keeping it, and a
   line outside it is reverted and the run stops for the user. Run the project's **full gate** - every step its CI
   runs; where CI runs it, the push is that run (rule:ci-gate). A red gate is a finding: diagnose with data, fix the root, one change per commit. On CI red, run `ci-fix.mjs list` (never raw logs), then `ci-fix.mjs diagnose`, then fix only the named files. A second red on the same test means ask the owner; a cap raise is the owner's choice. Remove the finished
   worktrees.
6. **Review (lead and user).** The project's pre-PR review runs as ONE review wave on the integrated branch,
   scaled to stakes, under a Swarm Contract cleared by `{{CLAUDE_HOME}}/skills/pre-pr-sweep/approve.mjs` first (the user decides only on its ASK; FIX THE CONTRACT is the lead's to fix and rerun;
   rule:swarm-contract). The contract names each role, the distinct question
   only it asks, its context and what a finding from it looks like, and gives each role a call cap (`calls`; the
   script computes its budget) and a stop rule: at most 8 findings, each under 80 words, and the first counter-example in each area,
   then move on. Findings go through the project's finding pipeline, one root per
   commit; a high, critical, security or owner-rule fix with a test that fails before it, a low or medium one only when a
   real input shows it (rule:finding-pipeline). Then the fix check (rule:finding-pipeline): each fix's test fails on the
   code before it, and CI's test check states each named fix test's verdict. No checker re-reviews the fixes, and
   there is no re-sweep: a second sweep is the user's call. Group the findings with `{{CLAUDE_HOME}}/kit-tools/lanes.mjs <findings.jsonl> [--files <files.json>]`, so each lane shares no file with another (lanes.mjs groups sweep findings only; a plan's units are split by plan-graph), and a fix merges once its tests pass and CI is green, with no re-review. Sweep fixes get no review or check rounds: after the sweep, fixes are test-first and CI is the gate. Then
   one visual check with the user if anything visible changed. Outward acts (push, pull request, merge, release)
   wait for the user. A feature-branch push never asks in the kit repo (a project's pre-push hook still holds one with a test change until test-integrity ships in the project CI template), while main, tags, force and deletes still need the owner's pop-up or yes record (rule:outward-acts). For any other push
   the lead asks in a pop-up quoting the exact command, `KIT_PUSH_APPROVED=1` included, and runs it after the user's
   Yes; the project's git pre-push hook blocks an agent's push to main, a tag, a force or a delete without both.

7. **Record (lead).** Tick the plan's progress with evidence, add the scoreboard line, and write the rundown.

**The canary (rule:agent-canary).** The hook checks each agent message. Before using a report, check kit-canary.log: a miss voids the report.

## The overwatch lead

The build lead runs the batch as the overwatch lead. It is the build lead, not an extra role: it adds no seat to the roles table, and it keeps the lead's tools.

A fresh lead (a new session, or a lead after a compaction) runs `lead-state check` before taking a phase. Its run, in order:

1. **Plan and split.** Write the plan from the template, run plan-check and plan-graph on it, and build the lanes from plan-graph's output: units that touch one file share a lane. At kickoff, lock the Rows line with `plan-check.mjs <plan.md> --lock-rows`; a later find goes out with `closeout.mjs defer "<text>"`, and the locked Rows line does not change.
2. **Start the teams.** Start the builders and the tester for the lanes the split gives, each with its brief. The lead writes a tester's or writer's unit list file (`kit-unit-files.txt`) with `unit-lock.mjs --tester --files <test files>` run inside that agent's worktree, so it lands at that worktree's git path (`git -C <worktree> rev-parse --git-path kit-unit-files.txt`), not in the worktree (see "Lead lessons from this patch"). For a spawn into a worktree that already exists, write it before the spawn, since the hook holds the spawn without it; for a spawn that makes its own isolated worktree, write it right after the spawn, before the agent's first edit, which edit-fence holds until the list is there.
3. **Answer lane questions.** Each question from a lane gets one answer, written in that lane's log.
4. **Log every step.** Write each step as a JSON line (unit, step, at, by), and read the checklist after each merge: `node {{CLAUDE_HOME}}/kit-tools/flow-check.mjs checklist <log.jsonl> --plan <plan.md>`. After the tester's red commit, the lead locks the unit's row with `node {{CLAUDE_HOME}}/kit-tools/plan-check.mjs <plan.md> --lock <unit>`; the count gate then checks the commit's new tests against that row with `node {{CLAUDE_HOME}}/kit-tools/unit-check.mjs <base>..<head> --plan <plan.md> --unit <id>`.
5. **Spin down the teams.** Stop each agent once its lane hands back, and leave none running. The lead adds an `agent` key (the agent id it got back) to the role line of every hand-back record it saves.
6. **Merge the lanes and pre-sweep CI.** Merge each lane's branch into the feature branch, in plan order.
7. **One sweep.** Run the pre-PR sweep once, on the integrated branch.
8. **Fixes in lanes.** Each finding the sweep names is fixed in its own lane, under the same merge rule.
9. **Final CI gate, then the owner's yes.** Wait for CI to go green, then ask the owner's yes before any outward act.

A gate, study, trial or check asked for in a build's thread starts with `side-job.mjs start`; the lead keeps building.

Before a builder starts, copy templates/tester-brief.md. Stage the unit list with --stage so kit-unit-locks exists at Turn-0, before the spawn.

Close checks, in order: `node {{CLAUDE_HOME}}/kit-tools/flow-check.mjs close <unit> --base <sha> --reexec`, then `node {{CLAUDE_HOME}}/kit-tools/plan-check.mjs <plan.md> --check-coverage`. A flow-check red stops the merge. test-integrity.mjs reads the close.

The three tiers align on planSha256, kit-unit-close.jsonl and kit-gate-lock.json.

CI for a batch runs `node scripts/test-run.mjs --shards 4`. A unit row with stepUp true may use the next model in the step table. Hub-first: the hub lane lands before a spoke lane.

Effort: medium by default; security high, xhigh with a 24+ char Effort-Justification:; routine medium -> high only after 2 measured failures.

## Lead lessons from this patch

Each lesson below came from a real run. Follow it as written.

**Lanes and briefs.**
- Run at most 4 lanes building at once.
- Make each tester and builder brief from the plan with `plan-check.mjs <plan.md> --brief <unit> --role tester` (or
  `--role builder`). `plan-check.mjs <plan.md> --whys` prints each test's name and why. Each brief starts with
  `Plan:`, `Unit:`, `Role:` and `Worktree:` lines (the templates show them).
- Whenever the base moves, re-run the plan's Claims and Collision greps on the new base before the next brief goes out.
- A retest unit is its own row in the plan. A lead ruling goes in the plan as `lead ruling: <decision> - proof: <proof>`.

**Isolated worktrees and the unit lock.**
- Testers and builders run isolated, each in its own worktree. Its first step is to reset to the lane sha (the lane
  sha is the base commit the brief names), never a bare `git reset` on the main checkout.
- The edit fence reads the hook's folder, so the lead writes the lock right after the spawn, into the agent's
  worktree, from a subshell: `(cd <agent worktree> && node {{CLAUDE_HOME}}/kit-tools/unit-lock.mjs --tester --files
  <tests>)`. The lead's own folder never moves.
- An isolated agent that stops with no change loses its worktree. Its brief says: make a wip commit before you stop to
  ask.

**Warm agents and check rounds.**
- The agent-model hook holds a fresh tester or builder spawn while an open agent of the same lane is under 150000
  tokens (`WARM_LIMIT` in `warm.mjs`): continue that agent with `SendMessage`. At or over 150000 tokens, the
  agent-model hook holds the SendMessage instead: spawn a fresh agent and log the reset with `warm.mjs reset`.
- A unit gets at most 2 check rounds. The agent-model hook enforces the cap and refuses a third checker spawn. The round cap counts only briefs with a `Plan:` line and a `Unit:` id.

**Hook errors, by tier.**
- High: the lead reviews the error; if it cannot, pause and tell the owner.
- Small: log it and report it.
- A high-tier block: the lead triages it and states its scope; fixes it as well as it can at that point so the build
  keeps going; and opens a separate investigation as a `study` job with `side-job.mjs start` that finds the root cause and corrects
  it, so the block does not recur. One job of a kind runs at a time: while a study runs, the investigation waits for
  it or the lead stops it. The job runs under the same user hooks, so a block in a user-level hook may need the owner.

**How many at once, and the log.**
- Lead practice, not checked by code: up to 3 test reviewers and 2 checkers run at once. Start one more only when over 2 units wait for that role. The lane caps above are lead practice too.
- Lead practice: log each start as a line of kind "scale" with its role, count, queue and at.
- Read `date -u` before you write any time into a log. Never write a time from memory.

**Review step: the closeout card.**
1. After the sweep, the lead writes `docs/builds/<version>.closeout.json` and commits it once. There is no open command.
2. Make one fix per finding. Each fix has its own commit.
3. A finding you will not fix now goes to `closeout.mjs defer "<text>"`; it prints "written, carry on".
4. Run `closeout.mjs check` last. A build record with a sweep and no passing closeout fails CI.

A base-copy report fault goes into one lands-first patch to main, planned when the report first shows it.

| Step | The lead may | The lead may not |
|---|---|---|
| Findings | fix one finding per commit, or defer it | fix two findings in one commit |
| Closeout file | write and commit it once | skip `closeout.mjs check` |
| Tests | add one test per ticket | add a test beyond the ticket |

The test count only goes down in closeout, except one test per ticket.

In closeout and sweep fixes, a tester or writer brief carries a `Ticket: <id>` line naming its ticket. The agent-model hook refuses one without it.

## Who decides

- **Builder:** details inside its unit, each reported under "Decided alone".
- **Lead:** anything the records already answer, after the impact test. Any yes means stop.
- **User:** the hard stops, including anything outward or hard to undo.
- **Everything else:** act, then report. The full list is in [references/patterns-and-dispatch.md](references/patterns-and-dispatch.md).

