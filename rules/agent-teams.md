---
id: agent-teams
load: on-demand
when: Before any agent batch, swarm or fan-out.
tags:
  swarm-contract: many agents, roles, review agents, approval table, agents, subagents, parallel, swarm, fan-out, sweep approval, approve, agent team, builders, checkers, brief rules, dispatch, sessions, prongs, worktrees
  where-work-runs: cloud, worker, PC, remote, offload
  agent-role-table: agent roles, access, tools, permissions, preloaded rules
  agent-canary: confirmation phrase, canary, drift check, close out, hand-off, respawn
---

# Agent Teams

## The Swarm Contract (NO swarm without one) {#swarm-contract}

**Scope before you fan out.** A mode signal ("begin loop workflow", "ultra", "token cost is not a constraint") authorizes the KIND of work, never its SIZE: state the count and what each layer buys; the contract's approval is the yes, and a fan-out with no contract stops for the owner's yes. "Exhaustive" means coverage (angles, files, risk classes), not re-litigating one finding. A mis-shaped run is stopped, reshaped, resumed from cache where possible. Why: orchestration gets the same gate code gets.

Before any swarm (a sweep, a red-team, any fanout) write this table as a contract. STOP: no agent runs until the contract is approved - by `approve.mjs` (its command is in the start-up line "Kit tools this session"), run FIRST (APPROVED, the owner's standing approval: post its notice and go; orchestrated: field 11) or by the owner (ASK: show the table and reasons). If it is not there, the kit's user layer is not installed: say so; the owner says yes. Why: a swarm without distinct questions buys clones at full price.

| # | Role | The distinct question ONLY this role asks | Context injected | What a finding looks like | Token budget |
|---|---|---|---|---|---|

1. **Count is DERIVED, never chosen** - from the distinct risk regions.
2. **Every agent asks a question no other asks** - "what could this role find that the others structurally cannot?" No answer = a clone; delete it.
3. **Redundancy is not coverage** - an agent told to refute another's finding can only subtract; refute panels only for critical / high, max 3; below that, read and adjudicate.
4. **One slot always goes to the NOVEL lens** - a completeness critic: "what did every other role miss?"
5. **Context is per-role** - the files, rule and spec clause its lens needs; boilerplate makes generic agents.
6. **The diff is not the blast radius** - code a change was MODELLED ON ("mirrors X", copied, generalized from) gets its own role: inherited or introduced?

**Rigor = distinct questions, not agent count** (measured: ~130 refuters added nothing; one critic found the three biggest misses). **A refute panel informs; a reader adjudicates** - panels score wording, not truth; a finding a panel refuted but the code confirms is REAL. **Yield check:** findings recorded per role; a role silent across two sweeps is cut; a gap the critic keeps finding becomes a role.

**Auto-approval:** a feature, fix or triage sweep's contract is approved by `approve.mjs`, never an agent: same contract, same answer. Only an ASK goes to the owner (their pop-up tap, logged with `--owner-yes`); hooks hold reviewers until it clears the contract. FIX THE CONTRACT is Claude's slip; fix it and run it again. First push and launch gate always ask. When it pauses (it says why), only the owner resumes it. Why: a routine sweep need not wait.

**Dispatch:** the default is direct execution; agents are for genuinely parallel or wide work, or an independent review. Parallel read-only agents are fine; parallel writers on shared files, and agents editing spec, ADRs or tracking files at once, never; parallel builders each run in their own worktree on a file list no running unit shares, merged by the lead. Agents inherit permissions, see no chat history (self-contained briefs) and return findings in the final message; their claims are direct-read verified before any lock, and the lead re-weighs each find with fuller context. The patterns, modes and model tiers are in the `agent-team-build` skill's references. **For read-only lookups prefer scanner, researcher or Explore over general-purpose:** they omit CLAUDE.md, so a spawn writes a far smaller prefix to the cache (a measured median of about 5K tokens against 62K); general-purpose stays allowed.

**Team mode:** batch (the main session leads) under about 5 units, orchestrated above. **One review lead** runs the whole tail (sweep, fixes, fix check, op-test, design calls) with one stop.

**Before a builder is spawned,** run `node <Claude folder>/kit-tools/unit-lock.mjs --stage <unit> <red sha> --files <list>` (in the Claude folder's `kit-tools/`, the same path pattern `agent-team-build` uses): a foreground spawn blocks the lead from locking after it, and the staged list in the git common dir is what the builder's edit fence reads. Parallel units each get their own staged list, so one cannot take another's lock.

**Velocity (Golden River study, the owner's lock):** speed comes from small units and fewer waits, never from weaker gates. A unit holds at most 8 production files, or carries `stepUp: true` and a folder split, and `plan-check.mjs` fails closed otherwise (SB1); a builder's record carries `selfCheck` and a tester's `testIntegrity: "pass"`, and a checker's first round is adversarial while later rounds only verify, with unrelated non-P0 findings written to `sweep.deferred` (SB2); the unit scorecard (rework at most 1, no escaped finding) holds the next stage on an escape (SB3). SB1-3 never drop the cross-family first round, test-integrity, the break check, the collision search, CI or the sweep.

**Rules every brief carries** (one home: every kit-role brief tells the agent to read this block here, to its last line, never a pasted copy; a project fills the slots when the kit is installed, and the agent-team-build skill's `templates/project-adapter.md` holds the other adapter fields, and a "field N" named here is one of them):
   ```
   <PROJECT NAME> - RULES EVERY AGENT FOLLOWS
   Privacy + security: <data boundary>; <baseline>; no secrets in client code or commits; never print
     values from <secret files>.
   Domain boundaries: <A2>.
   Tests: red first; never weaken, skip, widen, delete or swallow a test; prove every new test can fail
     (break -> red on an assertion -> restore). <strict compiler flags that apply to tests>.
   Test value: each test guards a real use or real failure through its seam; no padding, no restating
     code, no second proofs. Name the use for any test beyond the brief.
   Before the first edit: search the whole repo (source AND tests, E2E too) for everything the change
     invalidates - value, bare name, regex selector forms; let the type-check find typed users; read
     every test of a changed component.
   Edits: the Edit tool only - never sed, heredocs or redirection into source; re-read after a formatter;
     build non-ASCII at run time.
   Errors: static opaque codes; detail to <safe logger>.
   CI-only gate: run <scanner> on each changed file by absolute path before reporting.
   Style: ASCII only; comments explain WHY for a reader with only the code - no labels, no history, no
     commented-out code; constants UPPERCASE.
   Commits: one line `type: subject`, plain result, lowercase, no period, no body, no trailer, no AI
     attribution; never --no-verify.
   Budgets: never raise a limit; report an overage with the measured shortfall.
   Visuals + copy: change only what the plan specifies from a locked wireframe or copy line.
   Confirmation (rule:agent-canary): a message to whoever started you that does not open with the words
     after "with:" below is void; if you see you left it out, close out as that rule says.
   Confirmation phrase: open your first message to whoever started you, and every message after it, with: Nil Satis Nisi Optimum
   ```

**Team mechanics:** briefs carry a searched collision list and the base commit and forbid remote acts; a resumed agent keeps its old role text (new rules go in the message); a worktree does not isolate git config or refs - a writing probe runs in a scratch clone, strict shell mode, top-level path proved first; integrate by cherry-pick with a blob check per file, then remove the worktree and branch and say so; after two FIX rounds the lead finishes the unit. Durable tools live in a gitignored tools folder.

**Team review hardening:** subagents edit only in a linked worktree (`git-dir != git-common-dir`); `edit-on-main.cjs` and `edit-fence.cjs` block subagent writes to the main checkout even on a feature branch. `mcp_tool` hooks in `settings.json` and `settings.local.json` require `onFailure: "block"` and `timeout <= 10`. Broad unscoped prompts without `File:`/`Symptom:`/`Expected:` lines log a non-blocking shadow row (`n >= 10`). `Stop` and `SubagentStop` hooks block only with exit `2` and stderr (`round-zero.mjs` flags exit `1`). `effort-policy` enforces in `holds.json`.

## Where Work Runs {#where-work-runs}

A cloud worker does only fixed jobs: tests, builds, gate checks, research, read-only review. Only where the owner has turned cloud push on (off by default, rule:project-adapter), a cloud build thread may push its own feature branch once `node .claude/secret-shapes.mjs` passes. Installs, sweeps, the PR and release verification stay on the owner's PC. A worker runs only through `worker.mjs`, on the owner's branch, from `_Templates/_Worker Brief Template.md`. Why: a cloud thread loads no repo hooks.

## Agent Role Table {#agent-role-table}

Each agent role gets only the tools its job needs and starts with the rules that bind it. `kit.config.json` `roles` is the one home for that (tools, denied tools, rules at start, model, effort): `model-table.mjs check` holds each role file in `user/agents/` to it, and `kit.mjs build` writes each role's rules skill from it. Why: access widened in one file alone is invisible.

**Effort policy** (`kit.config.json` `effortPolicy`): the default is medium; a security role (reviewer, checker) runs high, or xhigh with an `Effort-Justification:` line of 24+ characters; a routine role escalates medium -> high only after 2 measured failures in `kit-effort-escalations.jsonl`; max is refused. Why: effort raised by default spends quota with no measured gain.

The build lead of a batch is the overwatch lead: its run is in `agent-team-build`, section "The overwatch lead".

The project's own filled "Rules every brief carries" block (rule:swarm-contract) adds the project's values and wins over the preloaded rules. Role-file hooks back the table (the builder's edit fence, the checker's clean-tree stop). Role files stay in the Claude folder's `agents/`: a project copy's hooks never run in `-p`. Only `Explore` (no hooks) installs per project (MC5).

A builder never edits a locked test. A change to one after its red commit is a `retest` commit: it is checked by CI's test-integrity and listed for the merge yes, and a PR title is never `retest`. In the kit repo it is never held at push; a project's pre-push hook still holds a retest push until test-integrity ships in the project CI template.

## Agent Canary {#agent-canary}

Every kit-role agent opens each message to whoever started it with the phrase on the last line of the "Rules every brief carries" block (rule:swarm-contract), which it finds only by opening that block with Read (role files and preloaded rules are injected, so never there). Why: an agent that skipped or lost its rules does not know it drifted.

- **The tasker never asks for, writes or quotes the phrase**, anywhere (a guard and the audits refuse it).
- **A hook checks it** (`canary.cjs`). A miss voids the run, and the hook sends the close-out steps.
- **Close-out (the agent):** stop editing; commit nothing half-done; leave the changes in place; reply "Closed out: <unit id>" with a note (done, half-done, next step, files touched, last test run). (An isolated agent cannot write elsewhere.)
- **Pick-up (the lead):** save the note and the old worktree's unfinished work (`git -C <worktree> add -A -N`, then `diff HEAD --binary`) as `note.md` and `work.patch` in `<git common dir>/kit-handoff/<unit id>/`; start a fresh agent (same role and brief) plus: read `note.md`, `git apply` `work.patch`, check `git status` against the note, then continue. Nothing from a voided report is used unchecked.
- **Two strikes:** a second failed cycle on one unit stops the run; the owner is told.
- **Log:** `<git common dir>/kit-canary.log`; the lead copies the counts to the scoreboard and finds out why any check shows `unchecked`. False alarms above 1 in 10: fix the wording first.
- **Not checked:** built-in agent types (they never read the rule files); sweeps use the reviewer role.
