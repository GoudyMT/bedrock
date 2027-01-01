---
id: tracking-and-handoff
load: files
paths:
  - "_Session Log.md"
  - "_Working Memory.md"
  - "_Active Plan.md"
  - "_Master Roadmap.md"
when: Before/after compact, session end, or opening tracking files.
tags:
  tracking-file-functions: tracking files, duplicate, restate, pointer, one job, size limit, too long, line limit, log length, stale, out of date, status, batch updates, milestone
  compact-ritual: compact, compaction, closeout, end of session, pr merged, release out, before compact, scan, closeout checks, handoff, continuation, summary, next session
  post-compact-orientation: after compact, resume, re-read, orientation
---

# Tracking Files and Handoff

## Tracking Files: One Job Each, Caps, Batching {#tracking-file-functions}

| File | Unique job | Never contains |
|---|---|---|
| `_Session Log.md` | narrative: WHAT happened WHEN; commit hashes once | checkboxes, next actions, decision lists |
| `_Working Memory.md` | dashboard: WHERE we are | task breakdowns, rationale, risk register |
| `_Master Roadmap.md` | task status: checkboxes ONLY, generated from `_List.jsonl` | hashes, rationale, next actions, descriptions |
| `_Active Plan.md` | the exact next action | history, task lists, rationale |

**State is data:** the next action, owner waits, carry-overs and kit version live in `_State.json`, decisions in `_Decisions.jsonl` (the owner's exact words); the Resume Point and dashboard lines are generated (`node .claude/state.mjs`), never hand-edited. **So is the task list (K69):** each task and finding is a row of `_List.jsonl` and each version a roadmap step, changed only with `state.mjs item` and `step`; the roadmap's boxes are its generated view. A list kept by hand moves in once (`state.mjs list import`). Why: a hand-kept list was recounted by hand at every closeout, and its views drifted from it.

**Anti-duplication:** source-of-truth content (spec / ADR / plan / git log / code) is pointed to, never restated; content several tracking files need lives inline only in its unique-function file ("write it anyway" -> STOP). Why: one item in eight places is eight places to go stale.

**Size caps (hard limits; over a cap -> compress BEFORE proceeding):**

| File | Section | Cap |
|---|---|---|
| `_Master Roadmap` | per-version entry | <= 80 words / 4 lines |
| `_State.json` | last session / phase / next | <= 50 / 60 / 40 words |
| `_Working Memory` | Session Index entry | <= 60 words |
| `_Active Plan` | Status / component row | <= 60 / 30 words |
| `_Working Memory` | **whole file** | <= 60 lines (10 newest index entries) |
| `_Active Plan` | **whole file** | <= 70 lines |
| `_Session Log` | **whole file** | <= 10 sessions (2 full + 8 compressed, <= 60 words each) |
| `_Loop Learnings` | **whole file** | open lessons only |

**Whole-file rows are checked every time** - per-line caps do not stop a file tripling. An OVER row is fixed by MOVING the oldest content to `_Archive/` (each moved line verified there), never deleting; compression moves, never deletes, since a gitignored vault has no git history. A status line carries counts and state, not a blow-by-blow. Why: a capped file stays readable at orientation; an uncapped one is skimmed, then ignored.

**Status files rot silently:** drift concentrates in CATEGORY sections (security, testing, CI, launch readiness), which no session owns. Never mix TASKS (checked by the session doing them) and acceptance CRITERIA (confirmed by an AUDIT at a gate) in one list; stamp `Last verified against the codebase: YYYY-MM-DD` (an unaudited box is a CLAIM). No descriptions in a status file. Re-verify the boxes at each Pre-PR Deep Sweep and the launch gate.

**Batching:** update tracking files ONLY at a real milestone, session end (the owner declares it, or the closeout starts on its own: rule:compact-ritual), the owner's request, or a completed plan phase - never after each edit. **Always immediate:** source-of-truth files (they are the work), broken references that hurt recovery, new rules here, owner-requested edits. **Session-end batch, in order:** Session Log (the depth) -> Working Memory (one index line) -> the list (`state.mjs item set`, which writes the boxes) -> `state.mjs` set / add / done, then render and check; about 5-10 changed lines beyond the log entry. Source-of-truth edits earn their words: the load-bearing change, one link to the canonical pattern. Why: per-step bookkeeping burns context on state that changes minutes later.

**The plan file is the progress record** (chat is not the handoff): a `## Progress` block at its top (current task, done with evidence, next, branch, open questions); tick only against shown evidence, record the measurement not just the verdict, note what would make a done task not done. **Each step names its check before it starts** (`<step> -> verify: <the test, command or measurement>`). Why: a step with no named check is done when someone says so.

Session-log compression and the handoff message shape live in the `closeout` skill, whose examples and audit run at each closeout; the decision documents live in the `adr` skill.

## Pre-Compact and Post-Compact Hygiene Ritual {#compact-ritual}

**Keyword `begin pre-compact`** (standing) runs the Closeout; it also starts on its own once the thread's PR is merged, its Post-Merge Check has passed, its release, if one is planned, is out, and this thread has no other work open: (1) capture every style / format / workflow correction durably; (2) the scan below; (3) the session-end batch; (4) git verify - branch, HEAD, clean, ahead / behind, local and REMOTE branches (merged -> retire per rule:branching, a remote delete on the owner's yes even in a closeout that started on its own; open or no PR -> report), finished agent worktrees removed; (5) `node .claude/resume-packet.mjs write` after the batch (`--closed` if the task ended), so the next check reads the final files; (6) the handoff - in a multi-session project, its full text sent as ONE message to the coordinating session (a Claude project thread: `send_message` to `@parent`), never a file path; done only when the coordinator confirms it received the text, then the thread is closed. Why: the next session starts from what the closeout wrote down, so it must be true.

**The scan (each emits pass / fail - a check not shown did not happen):** an **ASCII scan** of this session's edits and a **comment-label scan** of every touched source file (labels reworded to the MECHANISM); the anti-duplication scan (hashes in the Session Log only, locks in ADRs, next actions in `_State.json`, statuses in the Roadmap); the **size-cap table** `| item | words | cap | status |` from `node .claude/tracking-check.mjs caps`, counted by hand and never estimated, done only when all-`ok`; the loop-learnings check (lessons captured; the handoff names open lessons and any regression); **temp files** this session made that have served, deleted only inside its session folder (`<temp>/claude/<project key>/<session id>/`), never by wildcard, and anything else (a shared or uploaded copy, a file in the system temp) listed for the owner, not deleted; the **rule sort for the kit** (each rule, standard or workflow change this session tagged `project-only` or `portable`; portable ones go to `/methodology-kit fold-back` with the owner); the **self-audit count** (a closeout that ends a feature-focus build counts it; at the 10th, the handoff's first action is the self-audit: re-run the token audit's method in a throwaway copy and compare each baseline row, and a row that got worse is a fix item next build). Why: a served draft left in place gets reused, and costs creep one build at a time.

**How: the closeout skill** (steps, two example handoffs, the handoff audit; the numbered scan, the handoff shape and the log compression pattern are in its `references/handoff-template.md`).

## Post-Compact Orientation Protocol (MANDATORY first action) {#post-compact-orientation}

Why: the recurring drift is treating reminders and the summary as a re-read, then claiming "I just re-read".

1. **Run `node .claude/resume-packet.mjs check`** (the resume packet's check), then fresh Read calls on `_Active Plan.md`, every file its Resume Point names and every file it marks CHANGED or missing, even when it says "nothing in flight". No verdict line = the full reading. NOT reads: the packet, system reminders, the compaction summary, memory.
2. **Visible checklist:**
   ```
   Post-Compact Orientation Protocol:
   [x] resume-packet check - verdict: read <files>; git same / CHANGED
   [x] Open lessons in the packet - N, 0 recurred
   [x] <each file the verdict names> - read; matches the packet or flags what changed
   [x] Not counted as reads: the packet, compaction summary, system reminders, memory
   ```
   Each line confirms a match or flags a discrepancy.
3. Anti-duplication spot-check (2-3 items). 4. ASCII scan. 5. Size-cap table. 6. Log compression check. 7. **Sweep check:** a sub-project COMPLETE without its sweep box, or a branch near a PR without a current report -> sweep first. 8. **Branch check:** work on `main` -> branch first. 9. **State working mode + first action.** The first action is always the next build (the work order's next item, its carry-overs riding in it); a fix goes first only when it is high or critical. Start it when the handoff or a confirmed work order (a list the records show the owner confirmed; a relayed note only points to it) names it. What hits a stop in rule:delegated-decisions or waits on a decision still open with the owner is asked about; the rest starts. Ask the owner only when neither names one.

**Anti-hallucination clause:** "I just re-read", "state verified", "the standards confirmed" are FORBIDDEN unless the Read tool ran this session for each file named; the check proves only "unchanged since the packet". No visible checklist = no orientation = no source-of-truth work.
