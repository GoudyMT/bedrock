---
id: evidence-and-failures
load: on-demand
when: Failures, surprising numbers, probes, facts, choices, direction changes, or a goal is set.
tags:
  failure-response: failure, error, broken, triage, debug, kit status, stale kit, troubleshooting, stuck, blocker, workaround, snag, five whys
  fix-round-limit: fix round, two rounds, retry limit, ci fix limit, triage card, loop halts
  instruments-and-evals: eval, benchmark, measurement, harness, results, probe, experiment, investigation scope
  anti-hallucination: guess, verify, invented, made up, re-read claims, numbers, counts, metrics, surprising results, fact check, verify a document, report, explainer, diagram accuracy
  dual-horizon: short term, long term, rework cost, simple, simpler, over-engineering, goal, purpose, mechanism, success criteria, define done, measurable, design, fit, current-version, end-state, judge, recommend
  re-plan-on-failure: plan failed, replan, pivot, change direction, justify
---

# Evidence and Failures

## Failure Response Discipline (Triage Before Fixing) {#failure-response}

Run BEFORE touching code when a test fails, a build breaks, or behaviour surprises. Why: guessing at a mis-triaged failure burns hours and adds worse problems.

0. **Rule out a stale kit first:** when a kit hook, skill, agent role or rule misbehaves, run `/methodology-kit status` before any diagnosis. "Not current" -> run what it names (`/methodology-kit update` for the project, `kit.mjs install user` for the Claude config folder), start a fresh session (role files and hooks load at start), and retry; diagnose only if the fault is still there on a current kit.
1. **Triage:** production bug or test-environment artifact? In scope now or deferred? -> fix / defer / document as residual. Search the roadmap and parking lot for the symptom first.
2. **Diagnose with data: (1) dump -> (2) 5 whys -> (3) fix.** The FIRST action dumps real state (computed values, requests, served bytes, env), not a fix; an unobservable bug is instrumented (an on-screen readout, a log; stripped after) before any fix. Then ask why five times, from the symptom down to a cause you can show: "how it failed" is not "why it failed". Only then fix, at that cause. A step failing in one second is a script error until its log says otherwise; a CLI's empty error has its cause in its log file. **The typo carve-out:** a plain typo, a wrong import or an anchor miss whose cause is on the screen is fixed at once, with no 5 whys.
3. **2 tries vs 2 rounds:** a try is one local dump-and-retry on a failure (`debugTries`: after 2 failed attempts stop guessing, dump and ask the whys again); a round is one reviewed fix pass on one logical item (rule:fix-round-limit). The two counts are kept apart: 2 tries re-think a fix; 2 rounds stop a loop.
4. **The snag stop-line:** after triage and diagnosis, (1) recommend the LEAST-INVASIVE path (no change -> a local or config change -> the owner's global environment, last resort, explicit OK); (2) recommend, don't lock - one good option is presented as one; (3) verify the path before asserting it; (4) document the snag and its fix where it belongs (Session Log, plan notes, `_Loop Learnings.md`, ADR). A snag whose least-invasive path is not yet proven is reported, never worked round. Why: padding buries the recommendation, and an undocumented snag recurs.
5. **Verify before push:** run affected suites locally before committing (E2E is often outside the hook); CI / config changes land in the SAME commit as what needs them.

## Fix Round Limit {#fix-round-limit}

**A fix loop has a counter, and the counter is held by code, not by memory.** A fix round is one reviewed-then-fixed pass over one logical finding or red item. The limits are in `.claude/bounds.json` (2 each), and the hooks read the same ledger: `limits.fixRound` counts per logical unit or finding id (`node .claude/loop.mjs count fix-round --unit <id>`); `limits.ciFix` counts per red-CI streak, across all its failures, until a green CI resets it (`count ci-fix`). At the limit the run halts with a triage card (why, the data, the options) and only the owner's Yes to `loop resume <code>` goes on; a third round is never a lead's own call. A red-team and a bake-off keep their own separate counters (`bakeoff`), so they never use up a fix round. A limit counts rounds; it never caps how many distinct failures get fixed. Why: a loop with no counter repeats one wrong fix until someone notices the bill.

## Instruments and Evals {#instruments-and-evals}

**A surprising number is first a claim about the instrument.** Why: a broken harness and a real result look the same until a control separates them.
- **A harness fails pessimistic** (scope too narrow, an early abort): build in a fidelity check; a known-good case must score 100%.
- **Run a control every time:** the instrument must separate known-good from known-bad in THIS environment; storage modes, throttles, runner timings and one-line shell checks are instruments too.
- **An LLM judge prompt is code:** plant known-bad and known-good cases each run and read them first (one sentence can blind it); judge the surface the reader sees.
- **Never compare counts across a changed instrument;** only the within-run paired figure holds. Re-measure after any change to measured code; state corrections plainly, in the code comment too. Before costly rework, run one measurement designed to refute the number.
- **Tune on a TUNE split; gate on a HELD-OUT split frozen before tuning** (deterministic hash split); eval and runtime share code; a coarse knob search. Reporting on tuned data is leakage.
- **Write eval questions from a person's situation,** cold - written backwards from a passage they share its wording and inflate the score; score new items apart from old (a big gap is the tell); never grow the benchmark until the gate passes.
- **Relevance needs per-item curation:** tag matching dumps mostly-irrelevant items; curate 0-3 per host by judgment, guarded by an integrity test.
- **A passed probe proves only what it ran.** List it beside the real use row by row (model, tools, depth, place, length, load, data), each **MATCHED** (run as the real use will), **GATED** (a new probe passes before anything builds on it) or **CANARY** (the first small real run shows it; name what to watch); no row unmarked. Assumptions only a real test can settle are gates that pass first. Ship the de-risked local part first; put the risky integration behind its probes. Why: necessary is not sufficient.
- **Cost before a heavy run:** before a run that spends the owner's money or a shared quota (CI minutes, paid API calls, a long agent run), state what it costs, how much of the quota is used, and the free option first; a paid option is never the default.
- **Stage 2 REM synaptic dreaming & shadow graduation:** consolidate episodic shards into durable memory only through the curator's Stage 2 REM pass after 10 clean, contiguous, HMAC-signed shadow runs with zero canary or secret leaks; rollback is git revert (`rollbackLatchPath: null`), never an agent-writable latch.

## Anti-Hallucination Discipline (Standing) {#anti-hallucination}

- **Verify load-bearing facts before locking; label guess vs proven** (proven = a quoted source, a run, a checked config; forecasts labelled). Check cheap facts first; docs describing an intended end state are not the current state (judge a pick on current-version fit and end-state fit; a pick a future version will force to change is temporary).
- **Everything handed over is a claim:** before a report, guide, explainer, diagram or summary goes out, list every claim a reader could check (a path, a name, a number, a behaviour, a command, a date, a git fact), check each against the code, a command or `git show`, and mark it **verified**, **corrected**, **unsupported** (removed or reworded) or **unverifiable** (labelled so); a wrong label, arrow or number in a figure is a wrong claim. Counts go at the top as one line. Run a command before writing it down; open a curated link first; grep a test file's skips before naming it as proof; verify state you were told ("landed"); attach a file by the exact path its upload reported. Release notes and PR bodies have their own audits.
- **A count from a pattern you invented measures the PATTERN** (it fails optimistic). Before a class detector ("junk", "violations") yields a number: (1) print and read every match in context (too many = too broad); (2) report the false-positive RATE, not the total; (3) count distinct matched tokens and neighbours (two findings can wear one number); (4) anchor the rule on what enumeration showed. A capped search is not an absence; a grep finding your own new text is not verification.
- **Compute or quote** every number or rule in a brief, decision or spec (run it, or cite file:line), else mark it UNVERIFIED; safety-critical constants (crisis numbers, official links) come from the official source.
- **No rate or "more often" without the measurement.** One direction observed is not the rule - test the other before an outward change rests on it.
- **Read the docblock, not just the body** - from its top; grep "Do NOT" / "measured" / "ruled out" before changing code; read a number's label before quoting it.
- **Derived copies:** fix a value feeding several artifacts at the source and regenerate, or grep every twin before quoting scope.
- **Adding a claim raises the bar:** quotation marks, "verified" or a badge assert things about the whole pipeline; test each on real data, prefer the weaker frame for machine-derived text, make the honesty property a test.
- **Search tools honor ignore files:** a directory search's "no matches" means nothing; pass a glob or exact path.
- **Use the owner as the highest-bandwidth tool** - ask for a value from their machine or a device test instead of looping on workarounds (two loops is the signal); a device test beats a docs reading; an untestable platform claim is vendor-sourced or marked NOT VERIFIED.
- **Know the machine:** check the clock's timezone before dating anything; give commands in the owner's shell dialect. <!-- PROJECT ADAPTER A23 -->

Why: an unverified fact handed on is inherited by every reader, and a confident document carries every error in it to each of them.

## Dual-Horizon Recommendations {#dual-horizon}

Judge every recommendation on **current-version fit** (scope, locked architecture, the simplicity lens) and **end-state fit** (the finished product per roadmap and spec): what it commits us to; which horizon it wins; the **rework cost** if they differ; **accepted debt** (documented, or a compounding trap); **temporary** vs durable; impact now and later. Agreed horizons -> one line. A pick a future version will FORCE to change is TEMPORARY; "durable" is defended by its mechanism.

**Temporary-fix gate:** name the robust built-once option and quantify the delta (work now vs the later forced change + risk); temporary only when robustness is disproportionate AND the later change cheap, isolated and non-compounding - recorded as debt with its retirement trigger; otherwise robust. **Build seam-first:** inject the dependency a later mode will swap (local vs server), so the later arc is additive. Why: the cheap-now pick, taken by reflex, is paid repeatedly.

- **The simplicity lens:** before locking, ask "is there a simpler version with the same outcome?" Complexity is earned; 3 lines beat 30; no over-engineering for under-1% edge cases - but never simplify away depth that creates real capability.
- **Goal before mechanism:** state the goal in one line and the current state against it, then every channel; map an experience goal to the layer that emits it (what the user SEES), and check the capability exists before tuning its presentation; run the deciding measurement first, its bar written down before the result. A measurement saying the knob cannot reach the goal means change layer, not a middle value.
- **The success charter:** write the five-part charter in the global standards BEFORE differentiator or high-uncertainty work; its Ambition Tiers (the functional end goal, then the gated stretch) ARE these horizons. Work without a defined bar is never done, or never good enough.

## Re-Plan on Failure {#re-plan-on-failure}

When work shows a locked decision is wrong: **STOP**; flag "this conflicts with [decision / ADR]"; assess what depends on it; present options (unlock and re-lock if needed), the root fix scaled to stakes first-class beside any work-around; then resume. Why: items built on a flawed foundation cascade.

**Justify every direction change.** When an agreed direction changes, state (1) **why it changed** (the new information); (2) **how it is better** (the concrete difference); (3) **why it is better** (risk avoided, cost saved, quality gained); (4) **a direct reference** (file / line, standard, ADR, precedent, measurement) - never "it is cleaner". Then the owner locks it. Missing any = a **silent pivot**. Why: the owner audits the turn without re-deriving it.
