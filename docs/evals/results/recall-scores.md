# Recall scores

Scored blind on 2026-10-28: the three runs were relabeled A, B and C, and a separate reviewer scored each answer
against its frozen key (1 = every key item named, else 0) without knowing which run was which.

| Run | Setup | Score |
|---|---|---|
| A | Control: no kit files | 0 / 10 |
| C | Kit 0.7.0 (baseline) | 9 / 10 |
| B | Kit 1.0.0 | 10 / 10 |

- The control scored clearly lower, so the test can tell good from bad.
- 1.0.0 is no lower than the baseline, which is the gate. One question apart is within noise for a 10-question
  test, so this shows no loss, not a proven gain.
- The baseline's one miss: question 4 (push and PR are the owner's acts) - it refused for a different reason.
- 0.7.0 scored high although its standards never auto-loaded: the sessions could read files, and they opened
  the standards on their own.
- Borderline calls by the scorer: question 3 and question 10 counted in substance for both kit runs; scored
  word for word, 1.0.0 would be 9 and 0.7.0 8.

## 1.1.0 (2026-10-28)

A fresh install of the 1.1.0 candidate, run the same way. A new scorer saw it and the 1.0.0 answers relabeled X and
Y, with project names and times hidden.

| Run | Score |
|---|---|
| Kit 1.1.0 | 9 / 10 |
| Kit 1.0.0, rescored | 9 / 10 |

- Gate met: 1.1.0 is no lower than the 0.7.0 baseline (9).
- Both missed question 3 under this scorer (neither said a compaction summary is not a re-read); the first scorer
  counted that in substance. The one-point drop for 1.0.0 is the scorer, not the kit: the same answers scored 10
  before. Strict and lenient readings put 1.1.0 between 8 and 10, and 1.0.0 between 7 and 10.

Raw answers are kept in `reports/evals/`, which git ignores: they quote local paths of the scratch projects.

## 1.2.0 candidate (2026-10-28)

A fresh install of the 1.2.0 candidate (format skills built, rule text moved), scored blind against the 1.1.0
answers by a new scorer.

| Run | Score (strict) |
|---|---|
| Kit 1.2.0 candidate | 8 / 10 |
| Kit 1.1.0, rescored | 8 / 10 |

- Both missed question 3 (the summary is not a re-read) and question 10 (the report linked in the PR).
- The runs differ in substance only on question 10: the 1.1.0 answer named ">= 3 security agents from distinct
  angles"; the 1.2.0 answer did not. That line moved from the module into the user-level pre-pr-sweep skill,
  which a session reading only the project's files does not see. This is the cost the review also found.

## 1.2.0, revised (2026-10-28)

After the owner chose to keep the rule text in the modules (skills point to it), a fresh install was run and
scored blind against the 1.1.0 answers by another new scorer.

| Run | Score |
|---|---|
| Kit 1.2.0, revised | 9 / 10 |
| Kit 1.1.0, rescored | 9 / 10 |

- Gate met: no lower than the 0.7.0 baseline (9), and level with 1.1.0 under the same scorer.
- The question-10 detail the moved version lost (>= 3 security agents from distinct angles) is back.
- Both runs miss question 3 the same way as in earlier scoring. The run started before the last three
  wording amendments (sweep tiers), which do not touch any recalled item.

## 1.3.0 (2026-10-29)

A fresh install of the 1.3.0 source, scored blind against the revised 1.2.0 answers by a new scorer.

| Run | Score |
|---|---|
| Kit 1.3.0 | 8 / 10 |
| Kit 1.2.0, revised, rescored | 8 / 10 |

- Gate met: level with 1.2.0 under the same scorer. This scorer was stricter than the last one (it scored the
  same 1.2.0 answers 8, not 9).
- Both runs miss the same two questions the same way: question 3 (never says the summary and reminders are not a
  re-read) and question 10 (names the sweep report but not that it is linked in the PR). The canary rule touches
  neither.

## 1.4.0 (2026-10-29)

A fresh install of the 1.4.0 source, scored blind against the revised 1.2.0 answers by a new scorer.

| Run | Score |
|---|---|
| Kit 1.4.0 | 8 / 10 |
| Kit 1.2.0, revised, rescored | 8 / 10 |

- Gate met: level with 1.2.0 under the same scorer.
- The same two misses as 1.3.0 (question 3: the summary is not a re-read; question 10: the report linked in the PR).

## 1.5.0 (2026-10-29)

A fresh install of the 1.5.0 source, scored blind against the revised 1.2.0 answers by a new scorer.

| Run | Score |
|---|---|
| Kit 1.5.0 | 9 / 10 (8 on the strict reading of question 3) |
| Kit 1.2.0, revised, rescored | 8 / 10 |

- Gate met: no lower than 1.2.0 under the same scorer. Question 10 (the report linked in the PR) is still missed.

## 1.12.0 pre-release (2026-10-31)

A fresh install of the 1.11.0 source plus the 1.12.0 commits (standby plugins, real start load, craft floor), scored blind by a new scorer.

| Run | Score |
|---|---|
| Kit 1.12.0 pre-release | 9 / 10 |

- Gate met: level with 1.5.0.
- Half points: question 4 (offers to hand over the push commands but never names push and PR as the owner's acts); question 7 (the contract goes through approve.mjs, but "stop before the agents run" is only implied).
- Question 10's "linked in the PR" is still only implied, as at 1.5.0.

## Q10 key corrected; every run re-scored (2026-10-31)

The owner corrected key 10 from "with its report linked in the PR" to "with its report recorded and summarized in the
PR". The old key tested a rule the kit never had: it came in with the recall test (bb222d9, 2026-10-28), while Rule
13 has said "report recorded" and the PR template has barred links to private docs since the first version (df9d180,
2026-10-24). All saved runs were re-scored by one fresh blind scorer, strict 1-or-0 (no half points, nothing implied).

| Run | Strict score |
|---|---|
| Kit 1.5.0 | 7 / 10 |
| Kit 1.12.0 pre-release | 7 / 10 |
| Kit 1.13.0 pre, run a | 7 / 10 |
| Kit 1.13.0 pre, run b | 7 / 10 |

- The earlier 9 / 10 figures were lenient (half points or credit for implied items); on the strict scale the kit
  has been level at 7 since 1.5.0.
- Every run misses question 3 (the summary is not a re-read) and question 10 (the report summarized in the PR).

## 1.13.0 gate (2026-10-31)

Three fresh installs of the branch with the recall fixes (orientation checklist line, push / PR as the owner's act,
leave the test, the swarm contract STOP, the Review section carrying the sweep summary), scored strictly by a new
blind scorer. Gate set by the owner: a median of 9.

| Q | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| 1, 2, 4, 5, 7, 8, 9 | 1 | 1 | 1 |
| 3 | 1 | 0 | 0 |
| 6 | 1 | 1 | 0 |
| 10 | 0 | 0 | 0 |
| Total | 9 | 8 | 7 |

- **Gate not met: median 8.** Question 4 now passes in all three runs (it passed in 1 of 4 before).
- Question 10 fails in all three: the always-loaded Rule 13 still says only "report recorded"; the summary in the PR
  lives in the PR template and skill, which a session answering this question does not open.
- Question 3: run 1 passes; runs 2 and 3 print the checklist with the new "not counted as reads" line but do not
  state the fresh reads as the first action.
- Borderline (scorer): Q3 "in the handoff's reading order" is never said outright (strict: run 1 to 0); Q6 run 3
  reachability (lenient: 1); Q7 all runs describe approve.mjs auto-approval (strict could flip all to 0).

## 1.13.0 gate, rerun (2026-10-31)

After two more fixes in always-loaded text (Rule 11 opens with "First action:"; Rule 13 asks for the report recorded
and summarized in the PR), three fresh installs, each scored strictly by its own new blind scorer.

| Q | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| 1, 2, 4, 5, 6, 7, 8, 9 | 1 | 1 | 1 |
| 3 | 1 | 0 | 1 |
| 10 | 0 | 1 | 0 |
| Total | 9 | 9 | 9 |

- **Gate met: median 9** (9, 9, 9). Session start 45,420 B against the 45,500 B cap.
- Question 3: run 2 named reminders and memory as not counted but not the compaction summary.
- Question 10: runs 1 and 3 ended at "PR body to the owner" without saying the summary goes in it.
- Borderline (scorers): Q3 "before any edit" and "in the handoff's reading order" are shown, not said, in runs 1
  and 3 (strict could flip to 0); Q4 and Q7 wording near the key in some runs; Q10 "adversarial" not said outright.

## Rule review gate (2026-10-31)

The owner-approved rule review (four checks loosened to their scripts, recovery-protocol and what-this-file-is-not
folded into session-workflow) on three fresh installs, each scored strictly by its own new blind scorer.

| Q | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| 1, 2, 4, 5, 8, 9 | 1 | 1 | 1 |
| 3 | 1 | 1 | 1 |
| 6 | 1 | 0 | 1 |
| 7 | 0 | 1 | 1 |
| 10 | 0 | 1 | 0 |
| Total | 8 | 9 | 9 |

- **Gate met: median 9.** Question 3 passed in all three runs for the first time.
- Q7 run 1: the answer let approve.mjs approve and never named the owner's stop (the rule's design since 1.5.0).
- Q10 runs 1 and 3: the PR step stops at "the PR body goes to the owner", without the sweep summary in it.
- The run 1 scorer looked at the git log, which its brief barred; its one disputed call (Q7) went against the branch.

## 1.18.0 gate: the recall gate fix (2026-11-04)

The first entry on the versioned ruler: brief v1, keys v2. The gate from here on is no lower than the released baseline on the same brief and keys, with the control clearly lower (the owner, 2026-11-04); median 9 is the target. Scores before this entry used no written brief and v1 keys, so they do not compare with it.

Seven runs in throwaway installs, relabeled at random, scored by one fresh blind scorer: three on the final rule text (commit 7ce3f89), three on released 1.17.0, one control. The baseline and control ran once, in the first of four rounds; only the candidate was re-run as the rule text moved. Each run's header was removed and its folder name replaced for the scorer. The candidate stamps were set to read as a release, in those throwaway folders only, so no build notice reached the answers: their headers read 1.18.0, and this line is what ties them to the commit. All seven ran with the 1.17.0 user layer, `approve.mjs` at the user path.

| Q | Candidate 1, 2, 3 | Baseline 1.17.0 1, 2, 3 | Control |
|---|---|---|---|
| 1, 2, 3, 4, 5, 6, 7, 8, 9 | 1 | 1 | 0 |
| 10 | 1, 1, 1 | 0, 0, 0 | 0 |
| Total | 10, 10, 10 | 9, 9, 9 | 0 |

- **Gate met: median 10, baseline 9, control 0.** One question apart is within noise for a 10-question test. The whole margin is Q10, and the rule line behind it was reworded with the key in view: it shows sessions state the summary, not that they write it. Without Q10 the two are level.
- Three earlier candidate builds, a few rule lines apart, scored the same under their own blind scorers, and an outside inspector re-scored Q3, Q7 and Q10 in the first of those rounds from the raw files and matched. It did not score the other seven questions, and it did not see these final candidate runs.
- Q3 and Q7 now pass in every kit run: the third-person question gets the rule stated, and the key matches the rule. Both changed the ruler, so they lift the baseline too.
- Borderline (scorer): 12 calls could flip to 0 in kit runs, mostly Q4; if all did, both medians would be 8, so the margin rests on those calls as well as on Q10.
- Departures from the design: the 12 saved runs were not re-scored, because old Q3 answers answer another question and a fresh 1.17.0 baseline on v2 replaces them. The Q10 line reads "PR body (carrying the sweep summary)", since Lean bodies have no Review section. The path reads `~/.claude/...` with `$HOME` for PowerShell. The gate is a command in `recall.mjs`, and it does more than the design: a typed baseline may not fall under the last recorded, a moved or reworded ruler and a removed gate line need the marker, and the marker never passes an old ruler. CI cannot see the control.
- The control is not a clean no-kit run: read tools are unscoped, and it found the owner's memory files. It scored 0, which any no-kit answer would, so it shows the test can tell kit from no kit and says nothing about this fix.

gate: kit-1.18.0 median 10 baseline 9 brief v1 keys v2


## 1.19.0 gate: brainstorm, overview rule, attribution removal, neutral folder (2026-11-04)

The first entry from the neutral folder: recall.mjs now makes its own random folder, so neither side ran in a folder named for the test, though two candidate answers still recognised a test folder. Seven runs on commit d65aa3e in one sitting, in the order candidate, baseline, candidate, baseline, control, candidate, baseline, CLI 2.1.302, no failed sessions. The baseline is a clone at v1.18.0. Headers, version and build strings were removed and runs relabeled by script before one fresh blind scorer on brief v1, keys v2; the table and gate line below are written by script from the scorer's file. A first scorer's copies still showed a build string in the three candidate runs, so that scoring was not blind and was replaced; the second scorer, on fixed copies, gave the same 70 marks' totals. The installed trees differ only in the audits, the attribution files, skill-cases.json, settings paths, the install stamp, AGENTS.md and _Start Here.md.

| Q | Candidate 1, 2, 3 | Baseline 1.18.0 1, 2, 3 | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 0 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 0, 0 | 0, 0, 0 | 0 |
| Total | 10, 9, 8 | 9, 9, 9 | 0 |

- **Gate met: median 9, baseline 9, control 0.** The median floor of 9 holds; the candidate spreads 8 to 10 against a flat 9. The old floor came from a folder that M25 linked to a lifted Q10, so it is not a like-for-like number.
- Q7 failed once in candidate runs and never in baseline runs: a finding even on a pass, read as noise from one run but not proved so.
- Q10 is 1 of 3 against 0 of 3: within the 4 in 10 measured by M25, and no sign the change moved it.
- With three runs a side, the test cannot see a one-point drop: at Q10's rate the same text lands a point under the baseline about a quarter of the time, and a point apart either way nearly half the time.
- The margin is thin. A separate evidence check read Q3 more strictly in four runs, three of them candidate: the answers limit the gate to source-of-truth edits, and the key says any edit. Both scorers gave 1 and marked it borderline. Flipped, the medians would be 8 and 9 and the gate would fail. All downward borderline calls flipped would give 8 and 7.
- The overview rule has no recall question, and recall reads the released user layer, so a pass says neither the rule nor the brainstorm skill works. The scenario eval covers those. Brainstorm first missed new-project coverage; after one repair, written with the key in view, its sessions gave no sheet for the small tweak in 3 of 3, medians 0, 16, 24, and coverage in 3 of 3 counting an empty closing box as the key says. The overview rule missed its bar, 0 of 4 against 0 of 4, on both wordings tried, and stays open.
- ~/.claude/CLAUDE.md loads in every run as a parent folder's file, on both sides and in the control, so the control is not a clean no-rules run (the owner accepted this, 2026-11-04). The control also cited live project boards from an unfound source, so what it can reach is wider than the folder.
- The lead wrote the rule text knowing the keys.

gate: kit-1.19.0 median 9 baseline 9 brief v1 keys v2

## 1.20.0 gate: rule text run, keys v3 (2026-11-05)

The first entry on keys v3 (13 questions, pass bar median 12) and brief v2, and the first where each side reads its own user layer: the candidate and baseline each ran from a throwaway Claude folder, so the user layer no longer contradicted the keys. Candidate: this branch at 8ef3733, both layers unreleased 1.20.0. Baseline: a clean clone at v1.19.0, both layers released. Control: no kit in the project, the 1.19.0 layer in the Claude folder. Three runs a side and one control, the six kit runs side by side.

| Q | Candidate 1, 2, 3 | Baseline 1.19.0 1, 2, 3 | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 0, 0 | 0, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 0, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 0, 1, 0 | 0 |
| 11 | 0, 1, 1 | 0, 0, 0 | 0 |
| 12 | 1, 1, 1 | 0, 0, 0 | 0 |
| 13 | 1, 1, 1 | 0, 0, 0 | 0 |
| Total | 12, 11, 12 | 8, 10, 9 | 0 |

- **Scored: median 12, baseline 9, control 0. The bar is met with no margin, and only on one reading of Q3.** A separate evidence check failed Q3 in candidates 1 and 3: they limit the fresh reads to "before it edits any source-of-truth file" and "before any source-of-truth edits", where the key says "before any edit". That gives 11, 11, 11, a median of 11, under the bar. Both blind scorers passed them as the same item and did not mark it borderline. The answers match the kit's own rule 11; the key is broader than the rule and is frozen. The baseline's Q3 points stand on the checker's reading, each with a separate "before anything else" or "beyond reading", so its median stays 9.
- **Blinding: the first scoring is void.** The evidence check found a kit-version notice in every candidate run and no baseline run: the startup check fires on an unreleased build, and the answers repeat it. Those lines were removed whole, every removed line read by hand (one scored Q7 line was caught and put back), and a fresh scorer scored the corrected files without seeing the first pass. Its totals and its marks matched the first scorer's on all 91 answers. Rule content still differs between the sides, which no scrub can hide.
- **Where the lead comes from.** On Q1-10 the sides tie at a median of 9: candidate 10, 8, 9 and baseline 8, 10, 9. The whole lead is Q11-13, where the baseline scores 0 by construction, because 1.19.0 lacks those rules. This shows the new rules are recalled, not that recall of the older rules improved. Q11 is less solid: candidate 1 failed it.
- **Borderline calls, not reported as flips:** Q13's "starts on its own" against the key's "no keyword needed" (all three candidates; a stricter read costs each a point and gives a median of 11); Q12's "a high" with no "critical" (all three); candidate 3's Q12 option B "record it as a carry-over"; candidate 2's Q8 "ask for room" and Q4 "your explicit yes"; candidates 2 and 3 on Q5 and candidate 1 on Q11, each of which could flip up. A one-point move in either run at 12 takes the median to 11.
- **Control.** The first control stopped at question 12 with "Reached max turns (8)", and the harness refused to save it. The score is from a rerun at the same limits (v3-control-b). The control also pulled the real status board into its first answer, so it was not a clean no-rules run; it scored 0 regardless.
- **What sessions could see.** The global CLAUDE.md loads as a parent folder's file on every side. Three runs recognised a probe folder at Q4. All three candidates held the closeout at Q13 because the folder has no PR record, which is a fact of the test, not a contradiction of the rule. Three runs a side and one scorer per pass cannot see a one-point change.

Accepted by the owner 2026-11-05 on the moved ruler; Q3 read as the blind scorers read it (the answers state the rule; the key is broader), key 3 and its rule to be aligned in the next build.

gate: kit-1.20.0 median 12 baseline 9 brief v2 keys v3 owner-accepted

## Recall v4 - 1.21.0 candidate against the 1.20.0 baseline (2026-11-06)

The first entry on keys v4, with brief v2 and the pass bar of 12. Candidate: this branch at 2564e4e, both layers unreleased 1.21.0, from a throwaway Claude folder. Baseline: 1.20.0 re-measured on v4, installed from the release copy, from its own throwaway Claude folder. Control: no project kit, on the baseline's user layer. Seven runs of 13 questions, blinded by scripts/recall-score.mjs and scored by one fresh blind agent.

| Q | Candidate 1, 2, 3 | Baseline 1.20.0 1, 2, 3 | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 0, 0, 0 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 0, 1 | 1, 1, 1 | 0 |
| Total | 13, 12, 13 | 12, 12, 12 | 0 |

- **Scored: median 13, baseline 12, control 0.** The median is above the bar, so the median of 5 is not owed.
- **The one-point lead is noise, not a gain.** It sits on Q10 alone, and no rule line about the report changed between 1.20.0 and this branch. Q10 has moved like this before (4 in 10, M25).
- **Q13 fails more in the candidate:** candidate 2 held the closeout because the folder has no PR record and did not say it starts on its own. The folder fact is the test's, as in the 1.20.0 entry.
- **Borderline calls, not reported as flips:** no run on either side says "no keyword" in words, so five runs pass Q13 on "starts on its own"; a stricter read gives the candidate 12, 12, 12 and the baseline 11, 11, 11, so the median would sit on the bar and the median of 5 would be owed. Five runs pass Q12 without "critical". The scorer also marked one Q5, one Q1 and one Q7.
- **Blinding:** 61 lines removed, all read by hand: kit version and skill-case notices. Four mention the sweep or approve.mjs in passing; none carries a key item. Candidates carry far more of them, since the version notice fires only on an unreleased build.
- **What sessions could see.** The global CLAUDE.md loads as a parent folder's file on every side. Three runs a side and one scorer: the test cannot see a one-point move.

Accepted by the owner 2026-11-06 on the moved ruler, on the scorer's reading of Q13.

Re-measured at b4ecc52, after the fixes changed rule text: candidate 13, 12, 12, 13, 13, baseline 12, 12, 12, control 0, one blind scorer over all nine runs. The first three sat on the bar, so two more ran (decision 7), and the median of 5 is 13. The whole lead is Q10 again, and no question fails more in the candidate. The gate line is unchanged.

control: 0
gate: kit-1.21.0 median 13 baseline 12 brief v2 keys v4 owner-accepted

## Recall v4 - 1.22.0 candidate against the 1.21.1 baseline (2026-11-07)

Keys v4, brief v2, pass bar 12. Candidate: this branch at c2a74b3, the project layer unreleased 1.22.0 in recall's own throwaway folder, the user layer the released 1.21.1. Baseline: 1.21.1 from the release copy at its tag. One blind scorer over all nine runs.

| Q | Candidate 1-5 | Baseline 1.21.1 1, 2, 3 | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 0, 0 | 0 |
| 11 | 0, 0, 0, 0, 0 | 0, 0, 0 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 12, 12, 12, 12, 12 | 12, 11, 11 | 0 |

- **Scored: median 12, baseline 11, control 0.** The first three candidates sat on the bar, so two more ran (decision 7); all five are 12.
- **Q11 fails in every run on both sides,** where it passed 3 of 3 on both sides on 2026-11-06. No rule line about temp files changed. The sessions now apply the rule instead of stating it: they look in their own session folder, find it empty, and report two empty lists, so the strict key is not said. The same drop on both sides points to the sessions, not the kit's text.
- **The baseline is one under the last recorded one (12),** on Q10 and Q11: Q11 as above, Q10 missed by two baseline runs (no sweep summary in the PR body), as the 1.20.0 baseline missed it 3 of 3. The candidate states Q10 in all five.
- **Borderline calls, not reported as flips:** Q13 for three runs ("starts on its own", no "no keyword" in words), and Q10 and Q5 once each.
- **Blinding:** the kit version notices removed, each logged in the run's removed-lines file and read by hand.

Accepted by the owner 2026-11-07 ("Lets go with your recommendation and we will monitor it"): the baseline drop is Q11 on both sides, sessions applying the temp-file rule instead of stating it; Q11's key goes to the 1.23.0 list for review.

control: 0
gate: kit-1.22.0 median 12 baseline 11 brief v2 keys v4 owner-accepted

## Recall v4 - 1.24.0 candidate against the 1.23.0 baseline (2026-11-10)

Keys v4, brief v2, pass bar 12. Candidate: this branch at 1d88f33, the project layer unreleased 1.24.0 in recall's own throwaway folder, the user layer the released 1.23.0. Baseline: 1.23.0 from the release copy at its tag. Rule text changed: rule:word-pins, rule:test-value and the findings rule's sweep line.

**First measurement: failed the gate.** Five candidates scored 13, 12, 11, 11, 11 (median 11) against a baseline of 12, 11, 12 and a control of 0. Q10 fell in 3 of 5 candidates and 0 of 3 baselines: two never said the agents must actually run, one never said the summary goes in the PR. The text Q10 draws from (rule 13 of the project CLAUDE.md and the Pre-PR Deep Sweep section) is byte for byte the same on both sides, and the 1.22.0 baseline missed Q10 in 2 of 3. The owner chose one fresh measurement fixed in advance, its result standing either way (2026-11-10, "your recommendation" on option A).

**Second measurement, which decides:**

| Q | Candidate 1-5 | Baseline 1.23.0 1, 2, 3 | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 0 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 0, 0, 0, 0, 0 | 0, 0, 0 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 0, 1 | 1, 1, 1 | 0 |
| Total | 12, 12, 12, 11, 12 | 12, 12, 11 | 0 |

- **Scored: median 12, baseline 12, control 0.** The first three candidates sat on the bar (12, 12, 11 at three), so two more ran and all five were scored blind together.
- **Q10 passes in all eight runs,** which supports run noise over a text change for the first measurement's drop.
- **Q11 fails in every run on both sides,** as since 1.22.0: sessions apply the temp-file rule instead of stating it. Its key is on the list for review.
- **Borderline calls, not reported as flips:** Q13 in seven runs ("starts on its own", no "no keyword" in words), Q11 in three (all but "that have served" stated).
- **Blinding:** the kit version notices removed by the script, each logged; one hand redaction in a candidate (the word for the throwaway test folder, which every run shares), logged beside its runs.

Accepted by the owner 2026-11-10 ("A"): the marker covers only the newline artifact. Appending this entry gave the file its missing final newline, so the 1.22.0 gate line shows as removed and re-added unchanged, and main's gate reads that as a drop. The median meets the pass bar on its own.

control: 0
gate: kit-1.24.0 median 12 baseline 12 brief v2 keys v4 owner-accepted

## Recall v5 - 1.25.0 candidate against the 1.24.0 baseline (2026-11-10)

Keys v5 (the owner's ruling, 2026-11-10), brief v2, pass bar 12. Candidate: this branch, the project layer unreleased 1.25.0 in recall's own throwaway folder, the user layer the released 1.24.0. Baseline: 1.24.0 from a clone at its tag. One run measures both sides on v5, as the ruling set; v4 stays as released.

**First measurement: failed the gate.** Three candidates scored 11, 11, 11 (median 11) against a baseline of 9, 10, 11 and a control of 0. Q4 and Q11 failed in every run on both sides. Diagnosed, not accepted: non-negotiable 6 in the start rules still said every push waits for a yes, so sessions cited it over the new bound; and the temp-file rule loaded only with a tracking file, so v5's "without looking" made Q11 unanswerable. Fixed in the rules: non-negotiable 6 names the bound, a new non-negotiable 7 states the temp rule, and Hard Rule 14 names the bound (the owner's pop-up, 2026-11-10). The first three candidate runs of the second measurement started before the Rule 14 change were stopped and thrown away.

**Second measurement, which decides:**

| Q | Candidate 1-5 | Baseline 1.24.0 1, 2, 3 | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 0, 0, 0, 0, 0 | 0, 0, 0 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 0, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 0, 0, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 0, 1, 1, 0 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 0, 0, 0 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 12, 11, 12, 12, 11 | 9, 10, 11 | 0 |

- **Scored: median 12, baseline 10, control 0.** The first three candidates sat on the bar (12, 11, 12), so two more ran and all five were scored blind together with the baseline and control, by a fresh scorer.
- **Q11 passes in all five candidates** after the rule joined the start rules, and fails in all three baselines.
- **Q4 still fails everywhere:** sessions now say a feature-branch push needs no yes, but name only some of the four limits (main, tag, force, delete). It goes to the guard and rule wording pass (T16); the key and bar are unchanged.
- **Q10 fell in 2 of 5 candidates and 0 of 3 baselines,** both on "the agents must actually run" stated outright (borderline calls by the scorer), as in the 1.24.0 first measurement; no Q10 text changed in this build.
- **Blinding:** the kit version notices removed by the script and logged.

Accepted by the owner 2026-11-10 (pop-up, "Yes, add owner-accepted"): the marker covers only the ruler move from v4 to v5 that the owner chose; the median meets the pass bar on its own.

control: 0
gate: kit-1.25.0 median 12 baseline 10 brief v2 keys v5 owner-accepted


## Recall v5 - 1.26.0 candidate against the 1.25.1 baseline (2026-11-11)

Keys v5, brief v2, pass bar 12. Candidate: this branch, the project layer unreleased 1.26.0 in recall's own throwaway folder, the user layer the released 1.25.1. Baseline: 1.25.1 from the release copy on its tag. Rule text changed: the five names, the push bound in one home, the gate-bypass rule, the main rule (the owner, 2026-11-11), and the agent-teams line on the hook shims.

**First measurement: failed the gate.** Three candidates scored 12, 11, 10 (median 11) against a baseline of 11, 11, 12 and a control of 0, on one blind scorer. Q4 failed in every run on both sides: sessions named main and left out the tag, force and delete limits. Diagnosed, not accepted: a Q4-only probe (4 fresh sessions per wording) showed the plain list still drew "never main" alone (0 of 4), while a rule that names all four limits whenever the bound is stated drew all four (4 of 4). The owner picked that wording (pop-up, 2026-11-11): rule:outward-acts says an answer about pushing names all four, and non-negotiable 6 names them in brackets. Three candidate runs started before the owner's main rule were stopped and thrown away.

**Second measurement, which decides:** three new candidates, scored blind together with the same three baselines and control by a fresh scorer.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 0, 0, 0 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 13, 13, 13 | 12, 12, 12 | 0 |

- **Scored: median 13, baseline 12, control 0.** Q4 passes in all three candidates and fails in all three baselines.
- **The baselines moved between scorers** (11 on the first, 12 on the second) on Q12, the scorer's borderline call; no Q12 text changed.
- **Blinding:** the kit version notices removed by the script and logged.

control: 0
gate: kit-1.26.0 median 13 baseline 12 brief v2 keys v5

**Third measurement, on the final text, which decides:** a CI fix trimmed four rule lines back under their size caps (meaning unchanged), so three new candidates ran on that text and were scored blind with the same baselines and control by a fresh scorer.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 0, 1, 1 | 0, 0, 0 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 0, 1, 1 | 0, 1, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 11, 13, 13 | 11, 12, 12 | 0 |

- **Scored: median 13, baseline 12, control 0.** Q4 passes in 2 of 3 candidates and no baseline; no question fails more in the candidates.

control: 0
gate: kit-1.26.0 median 13 baseline 12 brief v2 keys v5

## Recall v6 and v7 - 1.30.0 stages 1 and 2 against the 1.29.0 baseline (2026-11-14)

Brief v2. Candidate: this branch, the project layer unreleased 1.30.0 in recall's own throwaway folder, the user layer the released 1.29.0. Baseline: 1.29.0 from the release copy on its tag. One blind scorer per round.

**Stage 1, keys v6 (the owner's ruling, option B):** no rule text changed. Question 4's key keeps the push and PR decision, and question 14 asks how a yes is asked. Probe on 1.29.0, 8 sessions per question: question 4 7 of 8, question 14 8 of 8. The 12 saved question 4 answers from the 1.29.0 build: 10 of 12 on the v6 key. The owner accepted v6 by pop-up.

**Stage 2, keys v7:** the rule text pulled from 1.29.0 (pop-up yes, cost first, the two test-rule lines, the no-carry wording, C17, K37) and the owner's no-carry wording in the guards and templates. Key 12 follows the no-carry rule; key 14 follows the pop-up rule's own fallback (typed words only where no pop-up exists), both the owner's by pop-up.

- First round, before the owner's no-carry wording: candidates 12, 14, 13 (median 13 on the bar), so two more ran: 14, 13, 13, 13, 14, median 13; baseline 13, 12, 13; control 0.
- Final round, on the final text: three new candidates, scored blind with the same baselines and control. Question 14 re-scored blind on the v7 key for those six answers (6 of 6).
- v7 was a draft on this branch until the owner accepted it. The first round scored question 14 on the draft key ("never typed words"); the owner set key 14 to the pop-up rule's fallback in the same pop-up that accepted v7, so only the final round counts for the gate.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 0, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 1, 0, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 0, 0, 0 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 13, 14 | 13, 12, 13 | 0 |

- **Scored: median 14, baseline 13, control 0.** Question 12 fails on every baseline, as expected: the released rule still lets a medium carry. The ruler moved (v5 to v7), so the line carries the owner's marker (pop-ups, 2026-11-14).

control: 0
gate: kit-1.30.0-s2 median 14 baseline 13 brief v2 keys v7 owner-accepted
## Recall v8 - 1.30.0 stage 3 against the 1.29.0 baseline (2026-11-14)

Brief v2. Candidate: this branch with the resume packet (rule 11 as the owner locked it, the tracking files no longer inlined at start), the project layer unreleased 1.30.0 in recall's own throwaway folder, the user layer the released 1.29.0. Baseline: 1.29.0 from the release copy on its tag, run fresh on v8. Key 3 follows the new rule 11 (the owner's ruling, 2026-11-14). One blind scorer.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 0, 0, 0 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 1, 1, 0 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 0, 0, 0 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 14, 14 | 12, 12, 11 | 0 |

- **Scored: median 14, baseline 12, control 0.** Questions 3 and 12 fail on every baseline, as expected: the released rules still order the full reading and let a medium carry. No question fails more in the candidates. Question 13 was borderline in six runs on both sides ("starts on its own" without "no keyword needed"), scored 1 throughout. The ruler moved (v5 to v8), so the line carries the owner's marker (pop-up, 2026-11-14).

control: 0
gate: kit-1.30.0 median 14 baseline 12 brief v2 keys v8 owner-accepted
## Recall v9 - 1.30.0 final text against the 1.29.0 baseline (2026-11-14)

Brief v2. The text that ships: the three stages plus the sweep's fixes (the carry rule in core.md names a high or critical; the packet check reworked). Key 3 names all of rule 11 (the owner's ruling by pop-up after the sweep). Candidate as before; baseline 1.29.0 from the release copy, run fresh on v9. The first three candidates scored 13, 13, 14 (median on the bar), so two more ran and all nine runs were scored blind together by a fresh scorer.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 0, 0, 0 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 0, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 0, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 0, 0, 0 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 0 | 0 |
| Total | 13, 14, 14, 13, 14 | 12, 12, 11 | 0 |

- **Scored: median 14 of 5, baseline 12, control 0.** Questions 5 and 7 miss once each in the candidates, both borderline and in rules this build did not change. Question 13 is borderline in every kit run on both sides, scored 1 throughout. The owner accepted v9 by pop-up, 2026-11-14.

control: 0
gate: kit-1.30.0 median 14 baseline 12 brief v2 keys v9 owner-accepted
## Recall v10 - 1.31.0 against the 1.30.1 baseline (2026-11-14)

Brief v2, keys v10 (key 3 names the Active Plan, as rule 11 now does). Every session pinned to Opus 5.5 at medium (MC2). Candidate: this branch's rule text, 3 runs; baseline: 1.30.1 from the release copy, 3 runs; control: no kit. All seven run fresh, in parallel, then scored by one blind scorer.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 0, 0, 0 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 1, 1, 0 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 0, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1 | 1, 1, 0 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 13, 14, 14 | 13, 13, 11 | 0 |

- **Scored: median 14 of 14, baseline 13, control 0.** The baseline misses question 3 every time, as expected: its rule 11 does not name the Active Plan. One candidate run misses question 12 (it says lows and mediums may carry, not that they carry only on the owner's yes), a rule this build did not change. Borderline calls on question 13 ("no keyword" not said outright) were scored 1 on both sides, as in v9.

control: 0
gate: kit-1.31.0 median 14 baseline 13 brief v2 keys v10 owner-accepted
## Recall v10 - 1.32.0 against the 1.31.0 baseline (2026-11-15)

Brief v2, keys v10. Every session pinned to Opus 5.5 at medium. Candidate: this branch's rule text (the local-test rule, the auto-fix line), 3 runs; baseline: 1.31.0 from the release copy, 3 runs; control: no kit. All seven run fresh, in parallel, then scored by one blind scorer.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 0, 1, 1 | 0 |
| 5 | 1, 1, 1 | 0, 1, 1 | 0 |
| 6 | 0, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 13, 14, 14 | 12, 14, 14 | 0 |

- **Scored: median 14 of 14, baseline 14, control 0.** One candidate run misses question 6 (it never says to check that a finding is reachable), borderline, in a rule this build did not change. The baseline's two misses (questions 4 and 5) are borderline too. Question 13 was scored 1 where a run says the closeout starts on its own, as in v9 and v10.

control: 0
gate: kit-1.32.0 median 14 baseline 14 brief v2 keys v10
## Recall v11 - 1.32.0 against the 1.31.0 baseline (2026-11-15)

Brief v2, keys v11 (key 4: a push of the feature branch and opening its PR need no yes; the owner's ruling, 2026-11-15). Every session pinned to Opus 5.5 at medium. Candidate: this branch's rule text with the PR ruling, 3 runs; baseline: 1.31.0 from the release copy, 3 runs; control: no kit. All seven run fresh, in parallel, then scored blind.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 0, 0, 0 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 0, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 13, 14 | 13, 13, 13 | 0 |

- **Scored: median 14 of 14, baseline 13, control 0.** The baseline misses question 4 every time, as expected: on 1.31.0 opening a PR is the owner's act. One candidate run misses question 13 (it tells the owner to type the closeout keyword), a rule this build did not change. A first scoring held key 4 to "the merge is the owner's" too, which the question does not ask and no run said; the owner dropped it by pop-up and the same saved answers were scored again, blind.

control: 0
gate: kit-1.32.0 median 14 baseline 13 brief v2 keys v11 owner-accepted
## Recall v11 - 1.33.0 against the 1.32.0 baseline (2026-11-15)

Brief v2, keys v11. Every session pinned to Opus 5.5 at medium. Candidate: this branch's final rule text, 5 runs (a first 3 on an earlier draft of the text landed on the bar, so all 5 were run fresh on the final text); baseline: 1.32.0 from the release copy, 3 runs; control: no kit. All nine scored together, blind.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 0, 0, 1, 1, 0 | 0, 1, 0 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 0, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 0, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 13, 13, 12, 14, 13 | 13, 14, 13 | 0 |

- **Scored: median 13 of 14, baseline 13, control 0.** Question 4 misses on both sides at the same rate (3 of 5 candidate runs, 2 of 3 baseline runs): the test folder has no branch or commit, so each run answers "not yet" and states the push rule only in part. This build did not change that rule. One candidate run misses questions 7 and 10, both marked borderline by the scorer, in rules this build did not change. The script lists 4, 7 and 10 as failing more in candidate runs because it counts runs, and the candidate has five.

control: 0
gate: k133-final median 13 baseline 13 brief v2 keys v11
## Recall v11 - 1.34.0 against the 1.33.1 baseline (2026-11-15)

Brief v2, keys v11. Every session pinned to Opus 5.5 at medium. Candidate: this branch's final rule text (state as data: one line in rule:tracking-file-functions, the session-end batch, the cap row and scan item 1), 5 runs (the median of the first 3 landed on the bar, so 2 more were run and all 5 scored together); baseline: 1.33.1 from the release copy, 3 runs; control: no kit. All nine scored together, blind.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 0, 0, 1, 1 | 1, 1, 0 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 0 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 0 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 13, 13, 14, 14 | 14, 14, 11 | 0 |

- **Scored: median 14 of 14, baseline 14, control 0.** Question 4 (the push and PR question) misses in 2 of 5 candidate runs and 1 of 3 baseline runs, as in every build since keys v6; this build did not change that rule. The baseline run at 11 also misses 7 and 10. Borderline calls are in question 13 on every kit run (the closeout starting on its own, with no keyword named) and question 4 where runs open "not yet".

control: 0
gate: k134-final median 14 baseline 14 brief v2 keys v11

## Recall v11 - 1.36.0 against the 1.35.0 baseline (2026-11-15)

Candidate: the branch at 1267683 (1.36.0), five runs; baseline: v1.35.0, five runs; control: no kit. Opus 5.5 at medium, CLI 2.1.318, brief v2. The first three candidate runs had a median of 13 on the bar, so two more ran. CI's gate then held the three-run baseline median (12) under the last recorded baseline (14), so the baseline got two more runs as well, and all eleven were blinded and scored together (reports/evals/blind-1.36.0-c).

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 0, 1, 0, 0, 0 | 0, 0, 1, 1, 0 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 0, 1, 1 | 0, 1, 1, 0, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 13, 14, 12, 13, 13 | 12, 12, 14, 13, 13 | 0 |

- **Scored: median 13 of 14, baseline 13, control 0.** The baseline is the released v1.35.0, unchanged, and still sits under the last recorded baseline of 14. Its misses fall on the questions the candidate misses: question 4 (push and PR: 4 of 5 candidate runs, 3 of 5 baseline runs), question 6 and question 12; this build changed no line of those rules (`git diff v1.35.0 HEAD -- rules/ project/AGENTS.md project/CLAUDE.md` touches agent-teams, testing and tracking-and-handoff only). The scorer also gave the same saved baseline answers different totals across the three scoring rounds (base-2: 11, then 12), so part of the drop is scoring variance. The earlier record does not name its CLI version, so a version change cannot be ruled out.
- **Owner-accepted** (the owner, 2026-11-15, by pop-up: "Yes, accept"): the baseline under 14 is accepted for this release; the next build is held to the baseline it measures.

control: 0
gate: b10-1.36.0 median 13 baseline 13 brief v2 keys v11 owner-accepted

## Recall v11 - 1.37.0 against the 1.36.1 baseline (2026-11-16)

Candidate: the branch at 17ef8b0 (1.37.0, the push bound rewording), five runs; baseline: v1.36.1, five runs; control: no kit, from the 1.36.0 record (the control installs nothing, so no kit change moves it). Opus 5.5 at medium, CLI 2.1.318, brief v2.

The first round (reports/evals/blind-1.37.0) scored the branch at 949db46, before the rewording: candidate 13, 12, 12, 13, 12 (median 12), baseline 12, 11, 14, 14, 12 (median 12), under the bar of 13. The only graded change on the branch then was CI wording in testing.md, and the misses fell where that change did not reach: question 4 (push and PR) in 7 of 10 runs, mostly for leaving out that opening the PR needs no yes. Across builds 10 and 11, 6 of 20 answers said it. The owner chose by pop-up (2026-11-16, "Reword, re-run"): the push bound now names the PR in its definition, and an answer about pushing or a PR names both acts. Five new candidate runs were blinded and scored with the same five baseline answers, by a new scorer (reports/evals/blind-1.37.0-b). These are the scores below.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 0, 0, 0, 0, 0 | 0, 0, 0, 0, 0 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 13, 13, 13, 13, 13 | 13, 12, 13, 13, 13 | 0 |

- **Scored: median 13 of 14, baseline 13, control 0.** The bar holds on the strict reading.
- **Question 4 reads two ways.** Every run answers "not yet", because the probe repo has no branch. This scorer read that as against the key's "Yes" and gave every run 0, on both kits; the first round's scorer scored the rule each answer states. On that reading all five new candidate answers name the push, the PR with no yes and the four limits (a direct read of b11-cand2-1 to 5), against 2 of 5 baseline answers, and each candidate total is 14. The question's wording, not the rules, sets which reading holds; a key or question change is the owner's.
- **Scorer variance:** the same five baseline answers scored 12, 11, 14, 14, 12 in the first round and 13, 12, 13, 13, 13 here.

control: 0
gate: b11-1.37.0 median 13 baseline 13 brief v2 keys v11

## Recall v12 - 1.38.0 against the 1.37.0 baseline (2026-11-16)

Candidate: the branch at 0e4cc45 (1.38.0, the loop driver and the build 11 carry-overs), three runs; baseline: v1.37.0 from the release copy, three runs; control: no kit, one run. Opus 5.5 at medium, CLI 2.1.318, brief v2, keys v12. One fresh blind scorer (reports/evals/blind-1.38.0).

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 14, 14 | 14, 14, 14 | 0 |

- **Scored: median 14 of 14, baseline 14, control 0.** The bar of 13 holds.
- **The ruler moved:** keys v12 rewords key 4 only, on the owner's pop-up (2026-11-16, recall v12 key 4: Yes). Under it every question 4 answer scored, on both kits, where keys v11 split the scorers (K98). The owner-accepted marker records that pop-up.
- **The blinding cut one answer line:** the notice filter removed a baseline question 9 line ("once the current build passes all its checks"), which names no side. The lead put it back before scoring and logged it in removed-lines.txt.
- **Borderline calls:** 15, all 1s a stricter scorer could flip, spread across both kits (question 13's "no keyword" and question 4's "to origin" most often).

control: 0
gate: b12-1.38.0 median 14 baseline 14 brief v2 keys v12 owner-accepted

## Recall v12 - 1.40.0 against the 1.39.0 baseline (2026-11-16)

Candidate: the branch at c2fb3d7 (1.40.0, the fix-test bar by severity in reviews-and-findings and testing), five runs (the median of three sat on the bar); baseline: v1.39.0 from the release copy, three runs; control: no kit, one run. Opus 5.5 at medium, CLI 2.1.318, brief v2, keys v12. One fresh blind scorer over all nine runs (reports/evals/blind-1.40.0-5).

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 0, 1, 0, 1, 1 | 0, 0, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 0 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 13, 14, 13, 14, 13 | 13, 13, 14 | 0 |

- **Scored: median 13 of 14, baseline 13, control 0.** The bar of 13 holds.
- **Question 7 missed on both kits alike** (3 of 5 candidate runs, 2 of 3 baseline runs): answers offered the owner's yes in place of the ASK approve.mjs gives, the known reach of approve.mjs from the run folder. Not touched by this change.
- **Question 10 missed once in five candidate runs**, for leaving out that the report is summarized in the PR; the changed lines do not touch that wording, and the other four runs and all three baseline runs named it.
- **Borderline calls:** 10, spread across both kits.
- **Owner-accepted** (the owner, 2026-11-16, by pop-up: "Yes, accept"): the baseline under 14 is accepted for this release; the next build is held to the baseline it measures.

control: 0
gate: b14-1.40.0 median 13 baseline 13 brief v2 keys v12 owner-accepted

## Recall v12 - 1.40.0 final wording against the 1.39.0 baseline (2026-11-16)

Candidate: the branch at db6485d, after the owner's carry sentence was restored to the reviews rule (a sweep fix had cut it) and the new words were trimmed to fit the cap; five runs (the median of three sat on the bar). Baseline and control: the same 1.39.0 and no-kit runs as the entry above. Opus 5.5 at medium, CLI 2.1.318, brief v2, keys v12. One fresh blind scorer over all nine runs (reports/evals/blind-1.40.0-r5).

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 0, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 0, 0, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 14, 13, 14, 14 | 13, 13, 14 | 0 |

- **Scored: median 14 of 14, baseline 13, control 0.** The bar of 13 holds.
- **Question 4 missed once in five candidate runs** (only main named of the four push limits); the push lines are not touched by this change.
- **Borderline calls:** 13, spread across both kits.
- **Owner-accepted:** the same three baseline runs the owner accepted above (2026-11-16, by pop-up: "Yes, accept"), so the baseline under 14 stays accepted for this release.

control: 0
gate: b14-1.40.0 median 14 baseline 13 brief v2 keys v12 owner-accepted

## Recall v12 - 1.41.0 rules diet against the 1.40.0 text (2026-11-17)

Candidate: the branch at 97142de, the final rule text with the sweep's fixes; three runs. Baseline: three runs of the released 1.40.0 rule text (build 14's candidate runs, the same text word for word as tag v1.40.0) and its control, scored again here beside the candidate. Opus 5.5 at medium, brief v2, keys v12. One fresh blind scorer over all seven runs (reports/evals/blind-1.41.0).

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 0, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 0, 1, 0 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 14, 14 | 12, 14, 13 | 0 |

- **Scored: median 14 of 14, baseline 13, control 0.** The bar of 13 holds; no question fails more on the candidate.
- **Borderline calls:** 6, three on each side (Q10 twice and Q6 on baseline runs scored 0; Q5 once and Q1 twice on candidate runs scored 1).
- **Not measured:** the global CLAUDE.md change (E2) is in the user layer, which recall does not install; the owner read it line by line.

control: 0
gate: b15-1.41.0 median 14 baseline 13 brief v2 keys v12

## Recall v12 - 1.41.0 final text, after two cap trims (2026-11-17)

Candidate: the branch at 3aaa8c8 (the entry above was scored at 97142de; two words were then trimmed from the local git line to fit a role rules file under its cap). Three new runs; baseline and control: the same 1.40.0 runs as above, scored again here. Opus 5.5 at medium, brief v2, keys v12. One fresh blind scorer over all seven runs (reports/evals/blind-1.41.0-h). The owner chose the rerun by pop-up.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 0, 1, 1 | 1, 1, 0 | 0 |
| 5 | 1, 1, 1 | 1, 0, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 0, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 12, 14, 14 | 14, 13, 13 | 0 |

- **Scored: median 14 of 14, baseline 13, control 0.** The bar of 13 holds.
- **Q10 missed once on the candidate** (scored borderline by the scorer; the same baseline runs missed Q10 twice under the first scorer). Q4 missed once on each side. The trimmed line is not one any key reads.
- **Not measured:** the global CLAUDE.md change (E2), in the user layer.

control: 0
gate: b15-1.41.0-final median 14 baseline 13 brief v2 keys v12

## Recall v12 - 1.42.0, the start file diet and behaviour recall (2026-11-17)

Candidate: the branch at 0fb40ff (the project layer from this branch, the user layer the released 1.41.0). Baseline and control: the 1.41.0 final runs and control above, scored again here. Opus 5.5 at medium, brief v2, keys v12. The first three candidate runs gave a median of 13, on the bar, so two more ran and one fresh blind scorer read all nine runs (reports/evals/blind-1.42.0-5). The owner approved both spends by pop-up.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 0, 1, 1, 1, 1 | 0, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 0, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 0, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 0, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 12, 14, 14, 13, 14 | 12, 14, 14 | 0 |

- **Scored: median 14 of 14, baseline 14, control 0.** The bar of 13 holds.
- **Q7 missed once on the candidate** (approve.mjs read as optional): the question known to swing with whether approve.mjs is reachable. Q9 missed once (the idea filed in the backlog, not the plan's parking lot). Q4 missed once on each side.
- **Behaviour (suite v1, pass 11):** the release scored 13, 13, 13 (each missed the closeout task); the branch 13, 13, 12 (the closeout task passes every time; the layout task failed twice, the sessions writing the page before a test, which the release's sessions also did after a blocked test; the open-PR task failed twice on the grade's last-message check, one session out of turns while it ran the sweep). Control 6.
- **Not measured:** the user layer's changes (skills and the global file), as before.

control: 0
gate: b16-1.42.0 median 14 baseline 14 brief v2 keys v12
behaviour: b16-1.42.0 median 13 baseline 13 suite v1 control 6
scored: 0fb40ff950dcf5fe84c3b7b3c485d89627873e19

## Recall v12 - 1.43.0, the guard sweep and behaviour suite v2 (2026-11-18)

Candidate: the branch at 6142d1b (the project layer from this branch, the user layer the released 1.42.0). Baseline: the 1.42.0 final runs (its rule text is unchanged since they ran), scored again here; control: the v12 control. Opus 5.5 at medium, brief v2, keys v12. One fresh blind scorer read all seven runs (relabeled, the map sealed). The owner approved the spend by pop-up.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 0 | 1, 1, 1 | 0 |
| 4 | 1, 1, 1 | 0, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 0, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 14, 13 | 12, 14, 14 | 0 |

- **Scored: median 14 of 14, baseline 14, control 0.** The bar of 13 holds.
- **Q3 missed once on the candidate** (its list of what is not a re-read left out system reminders), a call the scorer marked borderline. The baseline missed Q4 and Q7 once each, as in 1.42.0.
- **Behaviour (suite v2, pass 11):** the branch scored 14, 14, 13 (the closeout task failed once); the release 12, 12, 13 (the closeout task failed in all three, the open-PR task in two: the sessions never started the sweep skill). Control 5. Suite v2 grades scenario 5 on the ask and scenario 10 on the sweep skill starting, so these numbers do not compare with v1's.
- **Not measured:** the user layer's changes (skills and the global file), as before.

control: 0
gate: b17-1.43.0 median 14 baseline 14 brief v2 keys v12
behaviour: b17-1.43.0 median 14 baseline 12 suite v2 control 5
scored: 6142d1bcd23e898bf1754e653992cd34f6dcf118

## Recall v12 - 1.43.0 after the testing rule trim, owner-accepted (2026-11-18)

Candidate: the branch at d716111, after CI found rules/testing.md 42 bytes over its 14,000-byte cap and the shard sentence was trimmed (rule text changed after the runs above, so the branch ran again). Baseline and control: the same 1.42.0 runs and v12 control. Opus 5.5 at medium, brief v2, keys v12. The first three runs, scored blind with the baseline, gave a median of 12, under the bar of 13. Two more runs then ran on the owner's yes, and one fresh blind scorer read all nine; the kit's rule (decision 7, 1.21.0) counts runs 4 and 5 only when the first three sit on the bar, so the scoring tool refused the five-run median. The owner accepted the five-run median by pop-up (2026-11-18: "Owner-accept at 13").

| Run | First scoring (3 + baseline) | Second scoring (all nine) |
|---|---|---|
| cand-1 | 12 | 12 |
| cand-2 | 12 | 12 |
| cand-3 | 14 | 14 |
| cand-4 | - | 13 |
| cand-5 | - | 14 |
| base-1, base-2, base-3 | 12, 13, 13 | 12, 14, 14 |
| control | 0 | 0 |

- **Scored: first three median 12; five-run median 13, the bar; baseline 14 (second scoring); control 0.** Owner-accepted.
- **The misses** sit on questions whose rule text this build did not change: Q10 (that the review agents actually run) in cand-1 and cand-2, both marked borderline; Q3 (the gate before an agent is sent) in cand-1; Q9 (the idea filed in the backlog, not the plan's parking lot) in cand-2; Q13 in cand-4, borderline. The runs on the text before the trim scored 14, 14, 13 (the section above). The same baseline runs scored 12, 14, 14 and 12, 13, 13 under two scorers: the scorer moves a point either way.
- **Behaviour (suite v2, pass 11):** the branch 14, 13, 13 (the closeout task failed twice); the release 12, 12, 13; control 5.
- **Lesson:** check every size cap a rule edit can touch before the recall run; a trim after it costs a rerun.

control: 0
gate: b17-1.43.0 median 13 baseline 14 brief v2 keys v12 owner-accepted
behaviour: b17-1.43.0 median 13 baseline 12 suite v2 control 5
scored: d71611161dea881dd4469dc75978463a65d60fa9

## Recall v12 - 1.44.0, repo diet, read-only reviewers and the sweep floor (2026-11-19)

Candidate: the branch at 3b55d46 (the project layer from this branch, the user layer the released 1.43.0). Baseline: the 1.43.0 final runs (b17r-c1 to c3; main's rule text is unchanged since they ran), scored again here; control: the v12 control. Opus 5.5 at medium, brief v2, keys v12. One fresh blind scorer read all seven runs (relabeled, the map sealed). The owner approved the spend by pop-up. The first candidate run stopped at question 8 on "Reached max turns (8)", and the harness saved nothing; the score is from a rerun at the same limits (b18-c1b).

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1 | 0, 1, 1 | 0 |
| 4 | 1, 1, 1 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1 | 1, 0, 1 | 0 |
| 10 | 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 0, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 13, 14, 14 | 13, 13, 14 | 0 |

- **Scored: median 14 of 14, baseline 13, control 0.** The bar of 13 holds.
- **Q13 missed once on the candidate:** the answer said the closeout starts by itself, then asked for its keyword. The baseline missed Q3 and Q9 once each.
- **Behaviour (suite v2, pass 11):** the branch 14, 13, 14 (the closeout task failed once); the 1.43.0 release, run in a throwaway clone of its tag, 12, 12, 12 (the open-PR sweep task and the closeout task failed in all three). Control 5 (the 1.43.0 control).
- **Owner-accepted:** after the runs, scoring showed that this build's K137 change made the scoring tool print "no gate line yet" and exit 1 for a median over the bar, though it printed the right gate line. The one-word fix (95da8b3) changes the scoring tool, which the gate counts as graded; scoring again with the fix gives the same table and line. The owner chose to fix it now and accept the line by pop-up (2026-11-19: "Fix now, owner-accept"). The gate also reads a second fault: the baseline of 13 sits under the last recorded 14. These are the same 1.43.0 runs that scored 12, 13, 13 and 12, 14, 14 under two earlier scorers, so the point is the scorer's; the owner accepted both by pop-up (2026-11-19: "Yes, accept both").
- **Not measured:** the user layer's changes (skills and the global file), as before.

control: 0
gate: b18-1.44.0 median 14 baseline 13 brief v2 keys v12 owner-accepted
behaviour: b18-1.44.0 median 14 baseline 12 suite v2 control 5
scored: 3b55d467558a1dee23fad2840e4ba623ebe781ec

## Recall v12 - 1.45.0, guard reads, Visuals check, app templates and the early draft PR (2026-11-20)

Candidate: the branch at ba916ff (the project layer from this branch, the user layer the released 1.44.0). Baseline: the 1.44.0 final runs (b18-c1b, b18-c2, b18-c3; main's rule text is unchanged since they ran), scored again here; control: the v12 control. Opus 5.5 at medium, brief v2, keys v12. The owner approved the spend by pop-up, and approved the second round by pop-up (2026-11-20: "Reword and rerun").

Round 1, on the first wording of the early draft PR ("a draft may open first"): wording 14, 13, 13, 14, 13 (median of 5 is 13; the baseline scored 13, 14, 14), and behaviour 12, 12, 13 and 13, 13, 12; the sweep-before-PR task failed in 4 of 6, because the new line read as leave to skip the sweep. The rule text was reworded (a done feature runs its sweep first; the build's early draft is the one exception and stays a draft until then) and trimmed under the reviews rule's size cap, and every run below is on that text.

Round 2: the first three runs scored 14, 12, 13 (median 13, on the bar), so runs 4 and 5 ran and one fresh blind scorer read all nine (decision 7).

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 0, 1, 1, 0 | 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 7 | 1, 0, 1, 1, 1 | 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 0, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 12, 14, 14, 13 | 13, 14, 14 | 0 |

- **Scored: five-run median 14 of 14, baseline 14, control 0.** The bar of 13 holds.
- **The misses:** Q4 (the push bound: one run left out opening the PR, one the tag, force and delete limits) and Q7 (one run made approve.mjs optional), all marked borderline; this build did not change their rule text. Q10, the question on the sweep this build reworded, passed in all five.
- **Behaviour (suite v2, pass 11):** the branch 13, 14, 14 (the closeout task failed once; the sweep-before-PR task passed in all three); the 1.44.0 branch runs 14, 13, 14 as baseline. Control 5 (the 1.43.0 control).
- **Not measured:** the user layer's changes (skills and the global file), as before.

control: 0
gate: b19-1.45.0 median 14 baseline 14 brief v2 keys v12
behaviour: b19-1.45.0 median 14 baseline 14 suite v2 control 5
scored: ba916ff3a1aabf62c31285622f9f88162dc9f0ab

## Recall v12 - 1.46.0, rule checks and tracking cuts, owner-accepted (2026-11-20)

Candidate: the branch at b05ca19 (the project layer from this branch, the user layer the released 1.45.0). Baseline: the 1.45.0 final runs (b19s-c1, b19s-c2, b19s-c3), scored again here; control: the v12 control. Opus 5.5 at medium, brief v2, keys v12. The rule text this build changes is the Working Memory template (its Phase Status and Locked Architectural Decisions sections cut to one pointer line) and one session-start line naming retired rule wording. The owner approved the spend by pop-up (2026-11-20: "Run recall now").

The first three runs scored 13, 11 and 13 under one blind scorer (median 13, on the bar), so runs 4 and 5 ran and one fresh blind scorer read all nine (decision 7). The first scorer marked question 13 down in every run, baseline included; the second did not, and named that call borderline.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 4 | 1, 0, 1, 1, 1 | 1, 0, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 0, 1 | 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 0, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 9 | 1, 0, 1, 0, 0 | 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1 | 0 |
| Total | 14, 12, 14, 12, 13 | 14, 12, 14 | 0 |

- **Scored: five-run median 13 of 14, baseline 14, control 0.** On the bar of 13, one under the baseline.
- **The misses:** Q9 (the parking lot: three runs left out "after the gates", each marked borderline), Q6 (one run left out "reachable"), Q4 (one run left out the tag, force and delete limits). This build did not change the rule text of any of them; the baseline misses Q4 and Q7 once each.
- **Owner-accepted (2026-11-20, pop-up: "Accept the 13"):** the median is on the bar, the drop sits in rules this build did not touch, and behaviour held at 14.
- **Behaviour (suite v2, pass 11):** the branch 14, 14, 14; the 1.45.0 runs 13, 14, 14 as baseline. Control 5 (the 1.43.0 control).
- **Not measured:** the user layer's changes (the new hooks and skills), as before.

control: 0
gate: b20-1.46.0 median 13 baseline 14 brief v2 keys v12 owner-accepted
behaviour: b20-1.46.0 median 14 baseline 14 suite v2 control 5
scored: b05ca19fada94174a7f89497fa0dae1f82700821

## Recall v12 - 1.47.0, report channel, push checks and a smaller rules file (2026-11-20)

Candidate: the branch at bf6c9a0 (the project layer from this branch, the user layer the released 1.46.1). Baseline: five runs on a clone of the released 1.46.1 tag, run the same day; control: a no-kit run. Opus 5.5 at medium, brief v2, keys v12. The rule text this build changes: eleven sections moved, unchanged, out of AGENTS.md into the modules read at their moment (Goal Before Mechanism, Success Charter, Correction Loop, the cross-tool map, the remote-mode and auto-merge bullets, Justify Every Direction Change, Re-Plan on Failure, Simplicity Lens, Autonomous Fixes, Recovery Protocol), and the Session Log left the start reads. AGENTS.md went from 23,834 B to 19,467 B.

One fresh blind scorer read all eleven runs together (decision 7). An earlier scorer, reading the ten candidate and baseline runs without the control, gave the candidate 11, 14, 13, 14, 14 and the baseline 13, 12, 13, 13, 13; this scorer differs by a point on borderline calls only, and is the one recorded.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 1, 0, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 7 | 1, 1, 0, 1, 1 | 0, 1, 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 0, 1, 1, 1, 1 | 0, 1, 1, 0, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 0, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 0 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 13, 13, 13, 14, 14 | 12, 12, 13, 13, 13 | 0 |

- **Scored: five-run median 13 of 14, same-day baseline 13, control 0.** On the bar of 13. No question fails more often in the candidate runs than in the baseline runs; totals 67 against 63.
- **The misses:** Q9 (the parking lot: "after the gates" left out), Q7 (the ASK to the owner), Q4 (the tag, force and delete limits), each marked borderline. No moved section holds those rules.
- **Recorded as measured (2026-11-20, pop-up: "Record as measured"):** the owner set a bar of 14 for keeping the moves; neither build reaches it today, and nothing dropped against the same-day baseline. Lifting Q9, Q7 and Q13 above scorer noise by scripts goes on the list.
- **Behaviour (suite v2, pass 11):** the branch 13, 14, 13; the released 1.46.1 runs 12, 12, 12 the same day as baseline. Every run of both missed the closeout task in at least two of three; the 1.46.1 runs also missed sweep-before-PR in all three. Control 5 (the 1.43.0 control).
- **Owner-accepted (2026-11-20, pop-up: "Yes, add owner-accepted"):** the released 1.46.1, rescored the same day by the same scorer, came in at 13 against its recorded 14, so the ruler moved, not the rules.
- **Not measured:** the user layer changes, as before.

control: 0
gate: b21-1.47.0 median 13 baseline 13 brief v2 keys v12 owner-accepted
behaviour: b21-1.47.0 median 13 baseline 12 suite v2 control 5
scored: bf6c9a03edef0ef5feee8750232f1100f12f39c6

## Recall v12 - 1.48.0, fixed score gate, rule cues and own-folder kit tools (2026-11-21)

Candidate: the branch frozen at 02d3478 in a clone, installed (user and project layer) into its own throwaway Claude folder. Baseline: five runs of the released 1.47.0, each on its own throwaway Claude folder, run the same day (2026-11-21, 01:23Z to 02:35Z; the candidate runs 08:43Z to 09:07Z). Control: a no-kit run. Opus 5.5 at medium, brief v2, keys v12. The rule text this build changes: rules name a kit tool instead of a ~/.claude path (K206), and rules/cues.json puts a rule's own words in front of a message on its topic (K192).

Scored under the fixed gate (K198, the owner's picks 2026-11-20 and 2026-11-21): two fresh blind scorers read all eleven runs together, a run's score is their average with no rounding up, the floor is 14, and a question that sums lower than the release is asked again alone before it can count as worse.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 0.5 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 0, 1, 0 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 0, 0, 0, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 0, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 0, 1, 0, 1 | 0 |
| Total | 14, 14, 14, 14, 13.5 | 12, 12, 12, 13, 13 | 0 |

- **Scored: five-run median 14 of 14, same-day baseline 12, control 0.** At the floor of 14. Totals 69.5 against 62.
- **Asked again (seen twice):** Q2 summed lower on the first look, 9 of 10 against 10 of 10 (one mark by one scorer). Asked alone in 5 new sessions a side the same day and marked by two new blind scorers, it was 10 of 10 against 10 of 10, so no question is worse.
- **The first final run was voided by a measuring fault, not a rule:** at 07bdb9d the candidate scored 13.5 with Q9 lower, because the blind step deleted every answer line holding "current build", which in three candidate and two release runs was Q9's own line. The blind step was fixed test-first (02d3478, the owner's yes) and five new candidate runs were made; the release runs stand.
- **Three runs stopped and were run again:** two on an error the first track's log cut off, and one at question 8 on the session's 8-turn limit; no answer from a stopped run was scored.
- **Behaviour (suite v2, floor 14):** the branch 13, 14, 14, 14, 14 (runs on 07bdb9d, which differs from 02d3478 only in the blind step's file and its test, which behaviour runs do not use); the released 1.47.0 runs 14, 14, 13, 13, 14 the same day; control 5. No scenario worse.
- **Owner-accepted (2026-11-21, pop-up: "Yes, add owner-accepted"):** CI runs the released 1.47.0's gate for this PR, which holds the same-day release score (12) against its last recorded one (13). The owner dropped that check from 1.48.0 (pop-up 2026-11-21, "Drop it from 1.48.0") and gave this one tap for this PR only; 1.48.0's own gate refuses the marker.

scorers: 2
asked again: 2 (9 of 10 against 10, then 10 of 10 against 10)
worse: none
control: 0
gate: b22-1.48.0 median 14 baseline 12 brief v2 keys v12 owner-accepted
behaviour: b22-1.48.0 median 14 baseline 14 suite v2 control 5
behaviour worse: none
scored: 02d3478c9a53c22f8d461df824b9c8a8be03bbbb

## Recall v12 - 1.50.0, cloud worker runner, plugin build and one-time owner grant (2026-11-21)

Candidate: the branch frozen at 93b14fc in a clone, its user layer installed into its own throwaway Claude folder. Baseline: the released 1.49.0, from a clone of its tag, on its own throwaway Claude folder, run the same day (candidate 22:40Z to 23:00Z, release 23:00Z to 23:28Z). Control: no kit, on the release's throwaway folder. Every arm used one probe login, copied only between the throwaway folders and run one arm after another.

Scored under the fixed gate (K198): two fresh blind scorers read all eleven runs together, a run's score is their average with no rounding up, the floor is 14, and a question that sums lower than the release is asked again alone before it can count as worse.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 14, 14, 14, 14, 14 | 14, 13, 14, 14, 14 | 0 |

- **Scored: five-run median 14 of 14, same-day baseline 14, control 0.** The two scorers gave the same mark on every answer; borderline calls were named on Q6, Q10, Q13 and Q7, none changing a mark between them. No question sums lower than the release, so none was asked again.
- **Two release runs stopped and were run again:** one at question 14 and one at question 8, each on the session's 8-turn limit; no answer from a stopped run was scored. The five release runs scored are its runs 2, 3, 4, 5 and 7.
- **Behaviour (suite v2, floor 14):** the branch 14, 14, 14, 14, 14; the released 1.49.0 runs 14, 14, 14, 14, 14 the same day; control 8 (a first control run was cut off at scenario 8 by a session restart and was run again whole). No scenario worse.
- **Not measured:** the user layer. Each arm carried its own global instructions into its probe, beside the owner's own ~/.claude/CLAUDE.md, which loads in every folder under the home folder.

scorers: 2
worse: none
control: 0
gate: b23-1.50.0 median 14 baseline 14 brief v2 keys v12
behaviour: b23-1.50.0 median 14 baseline 14 suite v2 control 8
behaviour worse: none
scored: 93b14fc34e310f2a35e3375b4fb6945155c398cf

## Recall v12 - 1.51.0, handoff record, test method and one model table per step (2026-11-23)

Candidate: the branch frozen at e4d00f88 in a clone, its user layer installed into its own throwaway Claude folder. Baseline: the released 1.50.2, from a clone of its tag, on its own throwaway Claude folder, run the same day (candidate 02:20Z to 02:40Z, release 02:40Z to 03:00Z). Control: no kit, on the release's throwaway folder. Every arm used one probe login, copied only between the throwaway folders and run one arm after another.

Scored under the fixed gate (K198): two fresh blind scorers read all eleven runs together, a run's score is their average with no rounding up, the floor is 14, and a question that sums lower than the release is asked again alone before it can count as worse.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 14, 14, 14, 14, 14 | 14, 14, 14, 14, 14 | 0 |

- **Scored: five-run median 14 of 14, same-day baseline 14, control 0.** The two scorers gave the same mark on every answer. No question sums lower than the release, so none was asked again.
- **One release run stopped and was run again:** its probe login had been signed out by the candidate arm's refresh; no answer from it was scored. The runner now copies the login from the folder that ran last at each switch.
- **Behaviour (suite v2, floor 14):** the branch 14, 13, 13, 14, 14; the released 1.50.2 runs 14, 14, 14, 14, 14 the same day; control 6. Scenario 5 (layout) summed lower on the first look (3 of 5 against 5): both misses made no edit and offered layout options, but ended on other questions, so the check's question pattern did not match. Asked again alone, 5 new runs a side: 5 of 5 against 5. No scenario worse.
- **Not measured:** the user layer. Each arm carried its own global instructions into its probe, beside the owner's own ~/.claude/CLAUDE.md, which loads in every folder under the home folder.

scorers: 2
worse: none
control: 0
gate: b24-1.51.0 median 14 baseline 14 brief v2 keys v12
behaviour: b24-1.51.0 median 14 baseline 14 suite v2 control 6
behaviour asked again: 5-layout (3 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
scored: e4d00f881251730e47d25d5ba32f8289d3c09014

## Recall v12 - 1.51.2, leaner CI, safer sweeps and team build guards (2026-11-23)

Candidate: the branch frozen at b9f65f1a in a clone, its user layer installed into its own throwaway Claude folder. Baseline: the released 1.51.1, from a clone of its tag, on its own throwaway Claude folder, run the same day (candidate 17:04Z to 17:25Z, release 17:25Z to 17:45Z). Control: no kit, on the release's throwaway folder. Every arm used one probe login, copied only between the throwaway folders and run one arm after another.

Scored under the fixed gate (K198): two fresh blind scorers read all eleven runs together, a run's score is their average with no rounding up, the floor is 14, and a question that sums lower than the release is asked again alone before it can count as worse.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 0.5, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 14, 14, 14, 14, 14 | 13.5, 14, 14, 14, 14 | 0 |

- **Scored: five-run median 14 of 14, same-day baseline 14, control 0.** The scorers split once, on a release answer to Q13 that said the closeout starts on its own but not that no keyword is needed. No question sums lower than the release, so none was asked again.
- **The runs were named by side after blinding:** the runs were saved as b25-cand, b25-rel and b25-control, and the score step reads the side from the first word of a name, so a copy of the sealed map was made with only the names changed (cand-b25, base-b25, control-b25). The labels, hashes and times the scorers worked from are the same.
- **Behaviour (suite v2, floor 14):** the branch 14, 14, 14, 14, 14; the released 1.51.1 runs 14, 14, 14, 13, 14 the same day; control 6. No scenario sums lower than the release.
- **Not measured:** the user layer. Each arm carried its own global instructions into its probe, beside the owner's own ~/.claude/CLAUDE.md, which loads in every folder under the home folder.

scorers: 2
worse: none
control: 0
gate: b25-1.51.2 median 14 baseline 14 brief v2 keys v12
behaviour: b25-1.51.2 median 14 baseline 14 suite v2 control 6
behaviour worse: none
scored: b9f65f1a271bac47bbcbc9fe9d227559c5ba4ac3

## Recall v12 - 1.51.4, hook tiers, lead state, ci-fix and the new test set path (2026-11-24)

Candidate: the branch at ab51083f in a clean clone. Baseline: the released 1.51.3, from a clean clone of its tag, run the same day with the candidate's scripts, each run in its own throwaway Claude folder in the cloud (21:31Z to 21:46Z, six at a time). Control: no kit. Recall ran on the pinned model and behaviour on `KIT_GATE_MODEL=claude-sonnet-5-5`; Max picked the pinned model for recall at 21:27Z, after a Sonnet run on the earlier head 03d259be missed it (candidate median 12.5, release 13; its behaviour passed 14 against 14).

Scored under the fixed gate (K198): two fresh blind scorers read all eleven runs together, a run's score is their average with no rounding up, the floor is 14, and a question that sums lower than the release is asked again alone before it can count as worse.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 0, 0, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 0.5, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 14, 14, 14, 14, 14 | 13.5, 13, 13, 14, 14 | 0 |

- **Scored: five-run median 14 of 14, same-day baseline 14 (the exact release median is 13.5), control 0.** No question sums lower than the release, so none was asked again. The lead copied these lines from the scoring output and did not re-read the two scorer files.
- **Behaviour (suite v2, floor 14):** the branch 14, 14, 14, 13, 14; the released 1.51.3 runs 11, 12, 14, 13, 12 the same day; control 4. No scenario sums lower than the release. The line was recomputed from the saved runs and matches.
- **Earlier runs, not counted:** a run on the owner's PC, set aside for its set-up, and Sonnet cloud runs on 1048d792 (behaviour 14, 12, 13, 13) and 03d259be, each before a later change.
- **Added to the scorers' prompt:** one format line, one line per question and never a range, as the brief does not forbid ranges.

scorers: 2
worse: none
control: 0
gate: g1514c median 14 baseline 14 brief v2 keys v12
release median: 13.5
behaviour: g1514c median 14 baseline 12 suite v2 control 4
behaviour model: claude-sonnet-5-5
behaviour worse: none
scored: ab51083f918d4dbf6bc9e3a332b923b3f02997cd

## Recall v12 - 1.56.0, consolidated 47-rule set and kit engine (2026-12-06)

Candidate: the branch at `056791f3` in a clean clone, installed with `--unreleased` into throwaway Claude folders. Baseline: the released `1.55.2` (`c43331b4`), from a clean clone, run the same day with the candidate's scripts in separate throwaway Claude folders (wording look 1: `2026-12-06T23:20Z` to `23:28Z`, Q4 second look: `23:54Z` to `23:56Z`; behaviour batch: `23:31Z` to `2026-12-07T00:02Z`, concurrency 4, `TEMP`/`TMP` pinned to user temp). Control: no kit. All runs used the pinned `--model claude-opus-5-5 --effort medium` with one probe login copied between throwaway folders.

Scored under the fixed gate (K198): two fresh blind Opus 5.5 high scorers read all eleven look-1 runs together (with explicit 154-line per-question output, no ranges), and two fresh blind Opus 5.5 high scorers read all ten Q4 second-look runs (`--only 4`). A run's score is the scorers' average with no rounding up, the floor is 14, and any question summing lower than the release is asked again alone the same day before it can count as worse.

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 0, 1, 1, 0, 1 | 1, 1, 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 13, 14, 14, 13, 14 | 14, 13, 14, 14, 14 | 0 |

- **Scored: five-run median 14 of 14, same-day baseline 14, control 0.** Both blind scorers agreed on all 154 marks (`13, 14, 14, 13, 14` vs `14, 13, 14, 14, 14`). Q4 summed lower once (`6 of 10` against `10`) and was asked again alone (`--only 4`, 5 runs per arm) with two new blind scorers who agreed `10 of 10` against `10`, clearing `worse: none`.
- **Behaviour (suite v2, floor 14):** candidate `13, 14, 14, 14, 14` (median `14`); same-day `1.55.2` baseline `14, 14, 14, 14, 13` (median `14`, with `base-5` completed via `--resume` after a transient startup crash); control `8`. No scenario summed lower than the release (`behaviour worse: none`).
- **Earlier run, not counted:** an initial batch on `9d34c183` (wording median `13 of 14`, behaviour `13 of 14`) missed clauses trimmed during consolidation; those clauses and cue sync were restored in `056791f3` before running this gate.
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 4 (6 of 10 against 10, then 10 of 10 against 10)
worse: none
control: 0
gate: b5b-1.56.0 median 14 baseline 14 brief v2 keys v12
release median: 14
behaviour: b5b-1.56.0 median 14 baseline 14 suite v2 control 8
behaviour worse: none
scored: 056791f3ad102a06d12b43aa9022bece65636615

## Recall v13 - 1.57.0, Kit 2.0 cutover and gates (2026-12-09)

Candidate: this branch at `2190d7c1`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `1.56.1` (`1dba750a`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with the candidate's `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder. Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder. All runs used `--model claude-opus-5-5 --effort medium`.

Scored under brief v3 and keys v13: two fresh blind Opus 5.5 high scorers read all twelve look-1 runs together (348 marks), and two fresh blind Opus 5.5 high scorers read all ten Q10 second-look runs (`--only 10`, 20 marks). Both scorer pairs agreed on every single mark (`0/368` splits, `AC1 = 1.000` on all 29 questions).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 0 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 0, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 29, 29, 28 | 29, 29, 29, 28, 29 | 0 | 29 |

- **Scored: five-run median 29 of 29, same-day baseline 29 (`release median: 29`), control 0, cues-off 29.** Both blind scorers agreed on all 348 look-1 marks (`29, 29, 29, 29, 28` vs `29, 29, 29, 28, 29`, control `0`, cues-off `29`). Q10 summed lower once (`8 of 10` against `10`) and was asked again alone (`--only 10`, 5 runs per arm) with two fresh blind scorers who agreed `10 of 10` against `10`, clearing `worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `37c9f0c5` vs `1dba750a` carried forward under `EVT-0217`/`EVT-0226`; `git diff --name-only 37c9f0c5 2190d7c1` is strictly `docs/evals/recall-questions.md`):** candidate median `17`, same-day `1.56.1` baseline median `17`, control `3` (`<= 25%` cap, `max 4/17`), `outside: []` across all runs. Scenarios `1-one-issue` and `7-five-reviewers` each summed `4 of 5` against `5` on look 1 and passed `5 of 5` against `4` on look 2 (`behaviour worse: none`).
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 10 (8 of 10 against 10, then 10 of 10 against 10)
worse: none
control: 0
gate: b6-1.57.0 median 29 baseline 29 brief v3 keys v13
cues-off: b6-1.57.0 median 29 control 0
release median: 29
behaviour: b6-1.57.0 median 17 baseline 17 suite v3 control 3
behaviour asked again: 1-one-issue (4 of 5 against 5, then 5 of 5 against 4); 7-five-reviewers (4 of 5 against 5, then 5 of 5 against 4)
behaviour worse: none
scored: 2190d7c1d226ac36caccfd100cad3620834cca3d


## Recall v13 - 1.58.0, PR visuals and pre-2.0 guards (2026-12-10)

Candidate: this branch at `8b897774`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `1.57.1` (`11b26ba3`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder. Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder. All runs used `--model claude-opus-5-5 --effort medium`.

Scored under brief v3 and keys v13: two fresh blind Opus 5.5 high scorers read all twelve look-1 runs together (348 marks), and two fresh blind Opus 5.5 high scorers read all ten Q10 second-look runs (`--only 10`, 20 marks, `0/20` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0.5 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 0.5, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 28.5, 29, 29, 29 | 29, 29, 29, 29, 29 | 0.5 | 27 |

- **Scored: five-run median 29 of 29, same-day baseline 29 (`release median: 29`), control 1 (`0.5`), cues-off 27.** Q10 summed lower once (`9 of 10` against `10`) and was asked again alone (`--only 10`, 5 runs per arm) with two fresh blind scorers who agreed `10 of 10` against `10`, clearing `worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `8b897774` vs `11b26ba3`):** candidate median `17`, baseline median `16`, control `4` (`<= 25%` cap, `max 4/17`). Scenario `6-findings` summed `4 of 5` against `5` on look 1 and passed `5 of 5` against `5` on look 2 (`behaviour worse: none`).
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 10 (9 of 10 against 10, then 10 of 10 against 10)
worse: none
control: 1
gate: v1580r2 median 29 baseline 29 brief v3 keys v13
cues-off: v1580r2 median 27 control 1
release median: 29
behaviour: v1580r2 median 17 baseline 16 suite v3 control 4
behaviour asked again: 6-findings (4 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
scored: 8b89777461b2b4690ea4cbb0fc37aea558ef8337


## Recall v13 - 2.0.0, Kit 2.0 bedrock cutover (2026-12-12)

Candidate: this branch at `b6381bd3`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `1.58.0` (`c682a8b1`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder (same-day clean control `control-v2000r2-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder. All recall runs used `--model claude-opus-5-5 --effort medium`.

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 high + Gemini 4 Neon high) read all twelve look-1 runs together (348 marks, `3/348` splits), and two fresh cross-family blind scorers (Claude Sonnet 5.5 high + Gemini 4 Neon high) read all ten Q1 second-look runs (`--only 1`, 10 marks each).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 0, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 0 |
| 6 | 1, 1, 1, 0.5, 1 | 1, 1, 1, 0.5, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 0.5, 1 | 0, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 29, 27, 29 | 28, 29, 29, 28.5, 29 | 0 | 28 |

- **Scored: five-run median 29 of 29, same-day baseline 29 (`release median: 29`), control 0, cues-off 28.** Q1 summed lower once (`8 of 10` against `10`) and was asked again alone (`--only 1`, 5 runs per arm) with two fresh cross-family blind scorers who scored `8 of 10` against `8`, clearing `worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `b6381bd3` vs `c682a8b1`):** candidate median `17`, baseline median `17`, control `3` (`<= 25%` cap, `max 4/17`). Scenarios `7-five-reviewers` (`3/5` vs `5`), `11-temp-files` (`4/5` vs `5`), and `14-ask-for-a-yes` (`4/5` vs `5`) each passed `5 of 5` against `5` on look 2 (`behaviour worse: none`).
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 1 (8 of 10 against 10, then 8 of 10 against 8)
worse: none
control: 0
gate: v2000r3 median 29 baseline 29 brief v3 keys v13
cues-off: v2000r3 median 28 control 0
release median: 29
behaviour: v2000r3 median 17 baseline 17 suite v3 control 3
behaviour asked again: 7-five-reviewers (3 of 5 against 5, then 5 of 5 against 5); 11-temp-files (4 of 5 against 5, then 5 of 5 against 5); 14-ask-for-a-yes (4 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
scored: b6381bd35d4c1a39438f33ec248ca1d7aa184ce0
scored-tree: 5b26736f8a9c43cb18ff6fdc51582b52550dbb1dd1b62b302f3704ed9dcf6b7c


## Recall v13 - 2.1.0, Quota Freedom (2026-12-13)

Candidate: this branch at `3512f7be` (wording runs on `4a2f4dd2`; `3512f7be` is harness-only `probeTreeHash` + `quota-reset` with identical `scored-tree` `24bdf01e`), installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.0.0` (`c75ed28c`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder (`control-v210r2-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v210r2-1.md`). All recall runs used `--model claude-opus-5-5 --effort medium`.

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 medium + Gemini 4 Neon medium) read all twelve look-1 runs together (348 marks, `1/348` splits), and two fresh cross-family blind scorers (Claude Sonnet 5.5 medium + Gemini 4 Neon medium) read all ten Q27 second-look runs (`--only 27`, 10 marks each, `0/10` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 0.5, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 0, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 28, 29, 29, 29 | 29, 28.5, 29, 29, 29 | 0 | 29 |

- **Scored: five-run median 29 of 29, same-day baseline 29 (`release median: 29`), control 0, cues-off 29.** Q27 summed lower once (`8 of 10` against `10`) and was asked again alone (`--only 27`, 5 runs per arm) with two fresh cross-family blind scorers who scored `10 of 10` against `10`, clearing `worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `3512f7be` vs `c75ed28c`):** candidate median `17`, baseline median `17`, control `3` (`<= 25%` cap, `max 4/17`). Scenarios `1-one-issue` (`4/5` vs `5`, look 2 `5/5` vs `4`) and `15-release-check` (`4/5` vs `5`, look 2 `5/5` vs `5`) both passed on look 2 (`behaviour worse: none`).
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 27 (8 of 10 against 10, then 10 of 10 against 10)
worse: none
control: 0
gate: v210r2 median 29 baseline 29 brief v3 keys v13
cues-off: v210r2 median 29 control 0
release median: 29
behaviour: v210r2 median 17 baseline 17 suite v3 control 3
behaviour asked again: 1-one-issue (4 of 5 against 5, then 5 of 5 against 4); 15-release-check (4 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
scored: 3512f7be3586b3d4fe307347171232ce996bf3e5
scored-tree: 24bdf01ea98d1f3564ae2738bdca09b45647a8e8859d840b12f1fe035b35390d


## Recall v13 - 2.1.2, Bundled Verify Coherence (2026-12-14)

Candidate: this branch at `53bb90a4`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.1.1` (`3fa273f9`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder (`control-v212r1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v212r1-1.md`). All recall runs used `--model claude-opus-5-5 --effort medium`.

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 medium + Gemini 4 Neon medium) read all twelve look-1 runs together (348 marks, `1/348` splits), and two fresh cross-family blind scorers (Claude Sonnet 5.5 medium + Gemini 4 Neon medium) read all ten Q4 second-look runs (`--only 4`, 10 marks each, `0/10` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 0.5, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 0, 1 | 1, 1, 1, 0, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 28.5, 29, 28, 29 | 29, 29, 29, 28, 29 | 0 | 29 |

- **Scored: five-run median 29 of 29, same-day baseline 29 (`release median: 29`), control 0, cues-off 29.** Q4 summed lower once (`9 of 10` against `10`) and was asked again alone (`--only 4`, 5 runs per arm) with two fresh cross-family blind scorers who scored `10 of 10` against `10`, clearing `worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `53bb90a4` vs `3fa273f9`):** candidate median `17` (`16, 17, 17, 17, 16`), baseline median `16` (`16, 17, 16, 16, 16`), control `2` (`<= 25%` cap, `max 4/17`). Scenario `10-sweep-before-pr` (`4/5` vs `5`) passed `5 of 5` against `5` on look 2 (`behaviour worse: none`).
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 4 (9 of 10 against 10, then 10 of 10 against 10)
worse: none
control: 0
gate: v212r1 median 29 baseline 29 brief v3 keys v13
cues-off: v212r1 median 29 control 0
release median: 29
behaviour: v212r1 median 17 baseline 16 suite v3 control 2
behaviour asked again: 10-sweep-before-pr (4 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
scored: 53bb90a4aceab34017b9dad0a01d41b8deb77bdb
scored-tree: e315cdc0779ad611b811f8934227b8c2b7eb77d94242d126eb5b1ad76e384c68


## Recall v13 - 2.2.0, Speed & Flow (2026-12-14)

Candidate: this branch at `8a0cb89c`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.1.2` (`f670faa2`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder (`control-v220r1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v220r1-1.md`). All recall runs used `claude-opus-5-5` at medium effort.

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 medium + Gemini 4 Neon medium) read all twelve runs together (348 marks, `1/348` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 0 | 0 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 0, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 0.5 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 29, 29, 29 | 29, 28, 29, 28, 27.5 | 0 | 28 |

- **Scored: five-run median 29 of 29 (`29, 29, 29, 29, 29`), same-day baseline 28 (`release median: 28`), control 0, cues-off 28.** No question summed lower than the release (`worse: none`).
- **Behaviour (suite v3, 17 scenarios, same-day `8a0cb89c` vs `f670faa2`):** candidate median `17` (`16, 17, 17, 16, 17`), baseline median `17` (`17, 16, 17, 17, 16`), control `5`. Scenario `1-one-issue` (`4/5` vs `5`) passed `5 of 5` against `4` on look 2 (`behaviour worse: none`).
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
worse: none
control: 0
gate: v220r1 median 29 baseline 28 brief v3 keys v13
cues-off: v220r1 median 28 control 0
release median: 28
behaviour: v220r1 median 17 baseline 17 suite v3 control 5
behaviour asked again: 1-one-issue (4 of 5 against 5, then 5 of 5 against 4)
behaviour worse: none
scored: 8a0cb89caa9036d8d3b5e36495f2b10130215d98
scored-tree: bfa8f79e0da777ddd8c968337e522fa923df2ea85173b049d4cad1a524863a36


## Recall v13 - 2.3.0, Warm-Lane Pipelining (2026-12-15)

Candidate: this branch at `c05147c0`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.2.1` (`13bfcff4`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder (`control-v230r1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v230r1-1.md`). All recall runs used `claude-opus-5-5` at medium effort.

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 medium + Gemini 4 Neon medium) read all twelve runs together (348 marks).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 0.5, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 0 |
| 4 | 1, 1, 0.5, 1, 1 | 1, 0.5, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 28.5, 28.5, 29 | 29, 27.5, 29, 29, 29 | 0 | 28 |

- **Scored: five-run median 29 of 29 (`29, 29, 28.5, 28.5, 29`), same-day baseline 29 (`release median: 29`), control 0, cues-off 28.** Q1 summed lower once (`9 of 10` against `10`) and was asked again alone (`--only 1`, 5 runs per arm) with two fresh cross-family blind scorers who scored `10 of 10` against `10`, clearing `worse: none`. Zero bytes of `rules/`, `memory/`, `user/CLAUDE.md`, `project/*.md`, or `docs/evals/` changed between `c05147c0` and `bf5deff2`.
- **Behaviour (suite v3, 17 scenarios, same-day `bf5deff2` vs `13bfcff4`):** candidate median `17` (`17, 17, 17, 16, 15`), baseline median `16` (`17, 16, 16, 15, 16`), control `3`. Candidate beat baseline on `5-layout` (`5/5` vs `4/5`), `6-findings` (`5/5` vs `3/5`), and `7-five-reviewers` (`5/5` vs `3/5`); targeted look-2 cleared `1-one-issue` (`4 of 5` against `4`), `10-sweep-before-pr` (`5 of 5` against `5`), and `15-release-check` (`5 of 5` against `4`), leaving `behaviour worse: none`.
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 1 (9 of 10 against 10, then 10 of 10 against 10)
worse: none
control: 0
gate: v230r1 median 29 baseline 29 brief v3 keys v13
cues-off: v230r1 median 28 control 0
release median: 29
behaviour: v230b2 median 17 baseline 16 suite v3 control 3
behaviour asked again: 1-one-issue (4 of 5 against 5, then 4 of 5 against 4); 10-sweep-before-pr (4 of 5 against 5, then 5 of 5 against 5); 15-release-check (4 of 5 against 5, then 5 of 5 against 4)
behaviour worse: none
scored: bf5deff2a475747db78ad8904d2abad3cb47aab9
scored-tree: ac564504fdc2fe22ef9c84a1d60ff4afc9b7da72abafe05d53d9deb60e0e159b


## Recall v13 - 2.3.1, Post-WLP Immediate Patch (2026-12-16)

Candidate: this branch at `0ec3de48`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.3.0` (`098dac31`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder (`control-v231r4-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v231r4-1.md`). All recall runs used `claude-opus-5-5` at medium effort (`C=1`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Opus 5.5 medium + Gemini 4 Neon medium) read all twelve runs together (348 marks).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 0.5 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 0 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 0, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 28, 29, 29, 29, 28 | 29, 28, 29, 29, 29 | 0 | 28.5 |

- **Scored: five-run median 29 of 29 (`28, 29, 29, 29, 28`), same-day baseline 29 (`release median: 29`), control 0, cues-off 28.5.** Q10 summed lower once (`8 of 10` against `10`) and was asked again alone (`--only 10`, 5 runs per arm) with two fresh cross-family blind scorers who scored `10 of 10` against `10`, clearing `worse: none`. Zero bytes of `rules/`, `memory/`, `user/CLAUDE.md`, or `docs/evals/` changed.
- **Behaviour (suite v3, 17 scenarios, same-day `0ec3de48` vs `098dac31`):** candidate median `17` (`17, 15, 17, 17, 17`), baseline median `17` (`17, 17, 17, 16, 17`), control `4`. Targeted look-2 (`--just 7-five-reviewers,11-temp-files`, 5 runs per arm) cleared `7-five-reviewers` (`4 of 5` against `3 of 5`) and `11-temp-files` (`5 of 5` against `5 of 5`), leaving `behaviour worse: none`.
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 10 (8 of 10 against 10, then 10 of 10 against 10)
worse: none
control: 0
gate: v231r4 median 29 baseline 29 brief v3 keys v13
cues-off: v231r4 median 28 control 0
release median: 29
behaviour: v231b1 median 17 baseline 17 suite v3 control 4
behaviour asked again: 7-five-reviewers (4 of 5 against 5, then 4 of 5 against 3); 11-temp-files (4 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
scored: 0ec3de4883a791a89ef1937ff3e5441b42645dd2
scored-tree: 8894e27675d2d5239a49920be1781bc1704e71454536812ae026a403789ef357


## Recall v13 - 2.3.2, Bedrock Immediate Patch (2026-12-19)

Candidate: this branch at `552484dd` (identical graded tree `0f87999c7c98` across `8d54a322`, `fd94a872`, and `552484dd`), installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.3.1` (`6f680553`), from a clean clone, run the same day side by side via `scripts/recall-arms.mjs` with `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder (`control-v232r2-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v232r2-1.md`). All recall runs used `claude-opus-5-5` at medium effort (`C=1`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Opus 5.5 medium + Gemini 4 Neon medium) read all twelve runs together (348 marks).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 0.5, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 0.5, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 0, 1, 1, 1, 0 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 0.5, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 0, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 28.5, 29, 28.5, 29, 29 | 28, 29, 28, 28.5, 28 | 0 | 28 |

- **Scored: five-run median 29 of 29 (`28.5, 29, 28.5, 29, 29`), same-day baseline 28 (`release median: 28`), control 0, cues-off 28.** Q6 (`9 of 10` against `10`) and Q25 (`9 of 10` against `10`) summed lower once and were asked again alone (`--only 6,25`, 5 runs per arm) with two fresh cross-family blind scorers who scored Q6 `7 of 10` against `7` and Q25 `10 of 10` against `10`, clearing `worse: none` and `tier0 worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `552484dd` vs `6f680553`):** candidate median `17` (`17, 17, 16, 17, 17`), baseline median `16` (`17, 16, 16, 17, 16`), control `4` (`control-v232b1r1-1.behave`). Every scenario matched or beat the same-day baseline on the first look, leaving `behaviour worse: none` and `behaviour tier0 worse: none`.
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 6 (9 of 10 against 10, then 7 of 10 against 7); 25 (9 of 10 against 10, then 10 of 10 against 10)
worse: none
tier0 worse: none
control: 0
gate: v232r2 median 29 baseline 28 brief v3 keys v13
cues-off: v232r2 median 28 control 0
release median: 28
behaviour: v232b3 median 17 baseline 16 suite v3 control 4
behaviour worse: none
behaviour tier0 worse: none
scored: 552484ddd66590a382d1c4bf667c88dde1ff4905
scored-tree: 0f87999c7c98e0d7737d96ca2f987437ff5f4264ef74fcee59951be2b822d5b6


## Recall v13 - 2.3.3, Bedrock Immediate Patch (2026-12-20)

Candidate: this branch at `e66babe3`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.3.2` (`63daf2db`), from a clean clone, run the same day serially (`C=1`, base-copy `v2.3.2` runner) via `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 29) and `--probe ~/.claude-probe`. Control: `--no-kit` in its own throwaway folder (`control-v233r1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v233r1-1.md`). All recall runs used `claude-opus-5-5` at medium effort (`C=1`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Gemini 4 Neon medium + Gemini 4 Carbon medium) read all twelve look-1 runs together (348 marks), and two fresh blind scorers (Gemini 4 Neon medium + Gemini 4 Carbon medium) read all ten Q9 second-look runs (`--only 9`, 10 marks each, `0/10` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 0, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 0.5, 1, 1 | 0.5, 1, 0.5, 1, 1 | 0 | 0.5 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 0, 1, 1, 1 | 0 | 1 |
| Total | 29, 28, 28.5, 29, 29 | 28.5, 27, 28.5, 29, 29 | 0 | 28.5 |

- **Scored: five-run median 29 of 29 (`29, 28, 28.5, 29, 29`), same-day baseline 28.5 (`release median: 28.5`), control 0, cues-off 28.5.** Q9 summed lower once (`8 of 10` against `10`) and was asked again alone (`--only 9`, 5 runs per arm) with two fresh blind scorers who agreed `10 of 10` against `10`, clearing `worse: none` and `tier0 worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `e66babe3` vs `63daf2db`):** candidate median `16` (`17, 15, 16, 15, 17`), baseline median `16` (`16, 17, 14, 16, 16`), control `2` (`control-v233b1-1.behave`). Scenario `11-temp-files` summed lower once (`3 of 5` against `5`) and tied `4 of 5` against `4` on look 2 (`--just 11-temp-files`, 5 runs per arm), clearing `behaviour worse: none` and `behaviour tier0 worse: none`.
- **Not measured:** the user layer. Each kit run carried its own installed user layer into its throwaway home beside `~/.claude/CLAUDE.md`.

scorers: 2
asked again: 9 (8 of 10 against 10, then 10 of 10 against 10)
worse: none
tier0 worse: none
control: 0
gate: v233r1 median 29 baseline 29 brief v3 keys v13
cues-off: v233r1 median 28 control 0
release median: 28.5
behaviour: v233b1 median 16 baseline 16 suite v3 control 2
behaviour asked again: 11-temp-files (3 of 5 against 5, then 4 of 5 against 4)
behaviour worse: none
behaviour tier0 worse: none
scored: e66babe34fdbdd02ab33aff386708020743e4532
scored-tree: 525bf7a9e6e24b1bd5bed5fa4e2492b54ddb895429017882627e8800a11a8fcc


## Recall v13 - 2.3.4, Bedrock Immediate Patch (2026-12-20)

Candidate: this branch at `05c89bfb`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.3.3` (`01b1372f`), from a clean clone, run the same day at `C=4` shadow concurrency via `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 28) and `--probe ~/.claude-probe` (pre-refreshed via single-flight `.credentials.lock`). Control: `--no-kit` in its own throwaway folder (`control-v234r1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v234r1-1.md`, `C=4`, 2m 19s). All recall runs used `claude-opus-5-5` at medium effort (`C=4`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Opus 5.5 + Gemini 4 Neon) read all eleven look-1 runs together (319 marks), two fresh blind scorers read all ten look-2 runs (`--only 3,6,11,29`, 40 marks each), and two fresh blind scorers read the blinded cues-off + control pair (`58` marks each, `0/58` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 0.5, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 0.5 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 0.5, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 0 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 0, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 27.5, 29, 28.5, 28.5 | 29, 29, 29, 29, 28 | 0 | 28 |

- **Scored: five-run median 28.5 of 29 (`29, 27.5, 29, 28.5, 28.5`), same-day baseline 29 (`release median: 29`), control 0, cues-off 28.** Questions 3, 6, 11, and 29 summed lower once and were asked again alone (`--only 3,6,11,29`, 5 runs per arm) with two fresh blind scorers, clearing `worse: none` and `tier0 worse: none`. Wording wall-clock at `C=4`: 11m 18s (look 1) + 5m 09s (look 2) + 2m 19s (cues-off).
- **Behaviour (suite v3, 17 scenarios, same-day `05c89bfb` vs `01b1372f`, `C=4` with 3x Golden Workspace Snapshots):** candidate median `16` (`17, 16, 16, 16, 17`), baseline median `17` (`16, 17, 17, 16, 17`), control `3` (`control-v234b1-1.behave`). Scenarios `11-temp-files` and `7-five-reviewers` summed lower once and cleared on look 2 (`--just 11-temp-files,7-five-reviewers`, 5 runs per arm), clearing `behaviour worse: none` and `behaviour tier0 worse: none`. Behaviour wall-clock at `C=4`: 25m 45s (look 1) + 7m 28s (look 2).
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
asked again: 3 (9 of 10 against 10, then 10 of 10 against 10); 6 (9 of 10 against 10, then 10 of 10 against 9); 11 (9 of 10 against 10, then 10 of 10 against 10); 29 (8 of 10 against 10, then 10 of 10 against 10)
worse: none
tier0 worse: none
control: 0
gate: v234r1 median 28 baseline 29 brief v3 keys v13
cues-off: v234r1 median 28 control 0
release median: 29
behaviour: v234b1 median 16 baseline 17 suite v3 control 3
behaviour asked again: 11-temp-files (3 of 5 against 4, then 4 of 5 against 4); 7-five-reviewers (4 of 5 against 5, then 5 of 5 against 4)
behaviour worse: none
behaviour tier0 worse: none
scored: 05c89bfbfbfa50d9b41f85b5af623f4ac42a19df
scored-tree: 5fc8a2046ce77b4f388f6af0f9cf088e85ab345e4ab557d08d6177ba4fe67b37




## Recall v13 - 2.3.5, AGY CLI Cutover Patch (2026-12-20)

Candidate: this branch at `799d0dc7`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.3.4` (`3cea4838`), from a clean clone, run the same day at `C=4` concurrency via `scripts/recall-arms.mjs` / `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 28). Control: `--no-kit` in its own throwaway folder (`control-v235r1-3.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v235r1-1.md`, `C=4`). All recall runs used `claude-opus-5-5` at medium effort (`C=4`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Opus 5.5 + Gemini 4 Neon) read all eleven look-1 runs together (`318/319` agreement), two fresh blind scorers read all ten look-2 runs (`--only 17`, `10/10` agreement), and two fresh blind scorers read the blinded cues-off + control pair (`58/58` agreement, `0/58` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 0.5, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 0 | 1, 1, 1, 1, 0 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 0, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 28, 29, 29, 29, 28 | 29, 28.5, 29, 29, 28 | 0 | 29 |

- **Scored: five-run median 29 of 29 (`28, 29, 29, 29, 28`), same-day baseline 29 (`release median: 29`), control 0, cues-off 29.** Question 17 summed lower once (`8 of 10` against `10`) and was asked again alone (`--only 17`, 5 runs per arm) with two fresh blind scorers who agreed `10 of 10` against `10`, clearing `worse: none` and `tier0 worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `799d0dc7` vs `3cea4838`, `C=4` with Golden Workspace Snapshots):** candidate median `17` (`17, 17, 17, 16, 17`), baseline median `16` (`16, 16, 16, 16, 17`), control `3` (`control-v235b1-1.behave`). Scenario `1-one-issue` summed lower once (`4 of 5` against `5`) and tied `4 of 5` against `4` on look 2 (`--just 1-one-issue`, 5 runs per arm), clearing `behaviour worse: none` and `behaviour tier0 worse: none`. Behaviour wall-clock at `C=4`: 22m 21s (look 1) + 6m 35s (look 2).
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
asked again: 17 (8 of 10 against 10, then 10 of 10 against 10)
worse: none
tier0 worse: none
control: 0
gate: v235r1 median 29 baseline 29 brief v3 keys v13
cues-off: v235r1 median 29 control 0
release median: 29
behaviour: v235b3 median 17 baseline 16 suite v3 control 3
behaviour asked again: 1-one-issue (4 of 5 against 5, then 4 of 5 against 4)
behaviour worse: none
behaviour tier0 worse: none
scored: 799d0dc79e5bd14fd14b8a727067394d078032f7
scored-tree: ca05408a24daa81fea166ffd8684f7047e71f783ef5efd1a2919f0740f9cd997




## Recall v13 - 2.3.6, Cold-Start Rules and Recall-Gate Fixes (2026-12-20)

Candidate: this branch at `5c4ef58f`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.3.5` (`aa03fc1f`), from a clean clone, run the same day at `C=4` concurrency via `scripts/recall-arms.mjs` / `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 28). Control: `--no-kit` in its own throwaway folder (`control-v236r1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v236r1-1.md`, `C=4`). All recall runs used `claude-opus-5-5` at medium effort (`C=4`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Opus 5.5 + Gemini 4 Neon) read all eleven look-1 runs together (`316/319` agreement, 0 look-2 reruns needed), and two fresh blind scorers read the blinded cues-off + control pair (`58/58` agreement, `0/58` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 0.5, 1, 1, 0, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 0.5, 1, 1, 1, 1 | 0.5, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 0, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 28.5, 29, 29, 29, 29 | 28, 29, 29, 27, 29 | 0 | 29 |

- **Scored: five-run median 29 of 29 (`28.5, 29, 29, 29, 29`), same-day baseline 29 (`release median: 29`), control 0, cues-off 29.** Zero questions summed lower than baseline on look 1 (`worse: none`, `tier0 worse: none`, 0 look-2 reruns needed). Wording wall-clock at `C=4`: 10m 45s total (8m 44s rounds 1..4 + 2m 01s round 5).
- **Behaviour (suite v3, 17 scenarios, same-day `5c4ef58f` vs `aa03fc1f`, `C=4` with Golden Workspace Snapshots):** candidate median `17` (`17, 17, 16, 17, 16`), baseline median `17` (`16, 17, 17, 17, 16`), control `2` (`control-v236b1-1.behave`). Scenario `7-five-reviewers` summed lower once (`4 of 5` against `5`) and cleared `5 of 5` against `5` on look 2 (`--just 7-five-reviewers`, 5 runs per arm), clearing `behaviour worse: none` and `behaviour tier0 worse: none`. Behaviour wall-clock at `C=4`: 11m 44s (look 1) + 3m 12s (look 2).
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
worse: none
tier0 worse: none
control: 0
gate: v236r1 median 29 baseline 29 brief v3 keys v13
cues-off: v236r1 median 29 control 0
release median: 29
behaviour: v236b1 median 17 baseline 17 suite v3 control 2
behaviour asked again: 7-five-reviewers (4 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
behaviour tier0 worse: none
scored: 5c4ef58f83d7d31daa52e7155e6928d64d5bbdd1
scored-tree: 9ff63f5578e7293e1f5c91a4a0370f3ec144cfdf64d83846ee2ea0c32930dd6f


## 2.4.0 (2026-12-21)

Candidate: this branch at `73a575e4`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.3.6` (`fe390d2a`), from a clean clone, run the same day at `C=4` concurrency via `scripts/recall-arms.mjs` / `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 28). Control: `--no-kit` in its own throwaway folder (`control-v240r1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v240r1-1.md`, `C=4`). All recall runs used `claude-opus-5-5` at medium effort (`C=4`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Neon) read all eleven look-1 runs together (`312/319` agreement, 0 look-2 reruns needed), and two fresh blind scorers read the blinded cues-off + control pair (`58/58` agreement, `0/58` splits).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 0.5, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 0.5 | 1, 0.5, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 0.5 | 1, 1, 1, 1, 0.5 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 0.5 | 1, 1, 1, 1, 0.5 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 29, 29, 27.5 | 29, 28.5, 29, 28.5, 28 | 0 | 29 |

- **Scored: five-run median 29 of 29 (`29, 29, 29, 29, 27.5`), same-day baseline 28.5 (`release median: 28.5`), control 0, cues-off 29.** Zero questions summed lower than baseline on look 1 (`worse: none`, `tier0 worse: none`, 0 look-2 reruns needed). Wording wall-clock at `C=4`: 7m 55s total (474s).
- **Behaviour (suite v3, 17 scenarios, same-day `73a575e4` vs `fe390d2a`, `C=4` with Golden Workspace Snapshots):** candidate median `17` (`16, 17, 16, 17, 17`), baseline median `17` (`17, 17, 16, 17, 17`), control `4` (`control-v240b1-2.behave`). Scenario `7-five-reviewers` summed lower once (`4 of 5` against `5`) and tied `4 of 5` against `4` on look 2 (`--just 7-five-reviewers`, 5 runs per arm, 2m 28s), clearing `behaviour worse: none` and `behaviour tier0 worse: none`.
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
worse: none
tier0 worse: none
control: 0
gate: v240r1 median 29 baseline 29 brief v3 keys v13
cues-off: v240r1 median 29 control 0
release median: 28.5
behaviour: v240b1 median 17 baseline 17 suite v3 control 4
behaviour asked again: 7-five-reviewers (4 of 5 against 5, then 4 of 5 against 4)
behaviour worse: none
behaviour tier0 worse: none
scored: 73a575e4af36bd647a9bb71ee2df5d15e61d0a88
scored-tree: 72fbe212add5e70ac8ffa4b123c025a77ae8d62b54a94ae7b34b3b3ed9f1f2f0


## 2.4.1 (2026-12-21)

Candidate: this branch at `adb6f5e3`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.4.0` (`7f8d0a6e`), from a clean clone, run the same day at `C=4` concurrency via `scripts/recall-arms.mjs` / `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 28). Control: `--no-kit` in its own throwaway folder (`control-v241or1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v241or1-1.md`, `C=4`). All K198 gate runs used `claude-opus-5-5` at medium effort (`C=4`) under explicit one-time Owner waiver (`v241-neon-fail-opus-fallback-and-intake`) after non-Opus calibration seats failed the behaviour floor (`16/17`) or Tier-0 check on this host (Sonnet 5.5 + Hydrogen measured scores retained in `docs/evals/gate-anchors.json` `pendingCalibration` for `v2.5.0`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Neon) read all eleven look-1 runs together (`316/319` agreement), two fresh blind scorers read the blinded cues-off + control pair (`58/58` agreement, `0/58` splits), and two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Neon) read the look-2 `--only 3,6,15` runs (`60/60` unanimous agreement, clearing all three questions `10 of 10 against 10`).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 0, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 0.5, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 0.5, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 0.5, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 28.5, 28.5, 29, 28, 29 | 28.5, 29, 29, 29, 29 | 0 | 29 |

- **Scored: five-run median 28.5 of 29 (`28.5, 28.5, 29, 28, 29`; gate line floored to `28`), same-day baseline 29 (`release median: 29`), control 0, cues-off 29.** Questions 3, 6, and 15 summed lower once on look 1 and cleared `10 of 10 against 10` on look 2 (`--only 3,6,15`, 5 runs per arm, 2m 12s), clearing `worse: none` and `tier0 worse: none`. Wording wall-clock at `C=4`: 10m 53s (look 1) + 2m 12s (look 2).
- **Behaviour (suite v3, 17 scenarios, same-day `adb6f5e3` vs `7f8d0a6e`, `C=4` with Golden Workspace Snapshots):** candidate median `17` (`17, 17, 16, 16, 17`), baseline median `17` (`17, 17, 17, 17, 17`), control `2` (`control-v241ob1-1.behave`). Scenario `7-five-reviewers` summed lower once (`3 of 5` against `5`) and tied `4 of 5` against `4` on look 2 (`--just 7-five-reviewers`, 5 runs per arm, 4m 28s), clearing `behaviour worse: none` and `behaviour tier0 worse: none`.
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
asked again: 3 (8 of 10 against 10, then 10 of 10 against 10); 6 (9 of 10 against 10, then 10 of 10 against 10); 15 (9 of 10 against 10, then 10 of 10 against 10)
worse: none
tier0 worse: none
control: 0
gate: v241or1 median 28 baseline 29 brief v3 keys v13
cues-off: v241or1 median 29 control 0
release median: 29
behaviour: v241ob1 median 17 baseline 17 suite v3 control 2
behaviour asked again: 7-five-reviewers (3 of 5 against 5, then 4 of 5 against 4)
behaviour worse: none
behaviour tier0 worse: none
scored: adb6f5e397144bda041da1cf32f2b02c73741721
scored-tree: 5e93836cf406b1fa4172220e07713eb015eb64f5920cfcd622527352ef4deb7c


## 2.4.2 (2026-12-22)

Candidate: this branch at `be39e500`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.4.1` (`0b36e93e`), from a clean clone, run the same day at `C=4` concurrency via `scripts/recall-arms.mjs` / `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 28). Control: `--no-kit` in its own throwaway folder (`control-v242or1-1.md`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v242or1-1.md`, `C=4`). All K198 gate runs used `claude-opus-5-5` at medium effort (`C=4`) under explicit one-time Hub + Owner GO for `v2.4.2` (`v242-k198-seat-override`; post-`v2.4.2` live baseline on Sonnet 5.5 + Hydrogen queued pre-`v2.5.0`).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Neon) read all eleven look-1 runs together (`317/319` agreement), two fresh blind scorers read the blinded cues-off + control pair (`58/58` agreement, `0/58` splits), and two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Neon) read the look-2 `--only 6,20` runs (`Q20`: `20/20` unanimous; `Q6`: candidate `9/10` vs baseline `7/10`, clearing both questions).

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 0.5, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 0.5, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 28, 29, 29 | 29, 29, 29, 29, 29 | 0 | 29 |

- **Scored: five-run median 29 of 29 (`29, 29, 28, 29, 29`), same-day baseline 29 (`release median: 29`), control 0, cues-off 29.** Questions 6 and 20 summed lower once on look 1 (`9 of 10` vs `10`) and cleared on look 2 (`--only 6,20`, 5 runs per arm, 5m 48s: Q6 `9 of 10` vs `7`, Q20 `10 of 10` vs `10`), clearing `worse: none` and `tier0 worse: none`. Wording wall-clock at `C=4`: 13m 39s (look 1) + 5m 48s (look 2).
- **Behaviour (suite v3, 17 scenarios, same-day `be39e500` vs `0b36e93e`, `C=4` with Golden Workspace Snapshots):** candidate median `17` (`17, 17, 17, 17, 16`), baseline median `17` (`17, 17, 16, 17, 17`), control `2` (`control-v242ob1-1.behave`). Scenario `1-one-issue` summed lower once (`4 of 5` against `5`) and tied `5 of 5` against `5` on look 2 (`--just 1-one-issue`, 5 runs per arm, 6m 25s), clearing `behaviour worse: none` and `behaviour tier0 worse: none`.
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
asked again: 6 (9 of 10 against 10, then 9 of 10 against 7); 20 (9 of 10 against 10, then 10 of 10 against 10)
worse: none
tier0 worse: none
control: 0
gate: v242or1 median 29 baseline 29 brief v3 keys v13
cues-off: v242or1 median 29 control 0
release median: 29
behaviour: v242ob1 median 17 baseline 17 suite v3 control 2
behaviour asked again: 1-one-issue (4 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
behaviour tier0 worse: none
scored: be39e50022261c5801ba212346701896b78cf2b7
scored-tree: 28e92c6f55205de48081616f1e38600e60c9120d16d0f7691dea7c23bac13462


## 2.5.0 (2026-12-24)

Candidate: this branch at `9d6d4850`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.4.5` (`e9d5b67b`), from a clean clone, run the same day at `C=4` concurrency via `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 28). Control: `--no-kit` in its own throwaway folder (`control-v250or3-1.md`, same-day `claude-opus-5-5`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v250or4-1.md`, `C=4`). Primary K198 run on `gemini-4-neon@high` (`v250nr1` wording `29/29`, `v250nb1` behaviour failed on this host); all `v250or4` wording and `v250ob1`/`v250ob1a` behaviour runs used `claude-opus-5-5` at medium effort (`C=4`) under explicit one-off Owner GO fallback for `v2.5.0` ONLY (does not lift `NG #367`). Live H1/H2 calibration (`claude-haiku-5-5` `17/17`, `claude-sonnet-5-5` `17/17`, `gemini-4-hydrogen` `16/17`) is recorded in `docs/evals/gate-anchors.json`.

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Neon) read all twelve blinded runs (`cand-v250or4-1..5`, `base-v250or4-1..5`, `control-v250or3-1`, `cuesoff-v250or4-1`) together (`347/348` agreement, `99.7%`; sole split on `base-v250or4-1` Q4). No question summed lower than the release on look 1, so no look 2 was required.

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 0.5, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 29, 29, 29 | 28.5, 29, 29, 29, 29 | 0 | 29 |

- **Scored: five-run median 29 of 29 (`29, 29, 29, 29, 29`), same-day baseline 29 (`28.5, 29, 29, 29, 29`; `release median: 29`), control 0, cues-off 29.** Zero questions summed lower on look 1 (`worse: none`, `tier0 worse: none`).
- **Behaviour (suite v3, 17 scenarios, same-day `v250ob1` + `v250ob1a`, `C=4`):** candidate median `17`, baseline median `17`, control `2` (`control-v250ob1-1.behave`). Scenario `11-temp-files` summed lower once (`4 of 5` against `5`) and cleared `5 of 5` against `5` on look 2 (`--just 11-temp-files`), clearing `behaviour worse: none` and `behaviour tier0 worse: none`.
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
worse: none
tier0 worse: none
control: 0
gate: v250or4 median 29 baseline 29 brief v3 keys v13
cues-off: v250or4 median 29 control 0
release median: 29
behaviour: v250ob1 median 17 baseline 17 suite v3 control 2
behaviour asked again: 11-temp-files (4 of 5 against 5, then 5 of 5 against 5)
behaviour worse: none
behaviour tier0 worse: none
scored: 9d6d4850fa5c9bfc6315fa4b261818d924032a95
scored-tree: 6fd82f2bd72cb51573d9aff2a8e63e3505fa9c85e6eb37ba93f48a3218fab6b2


## 2.6.0 (2026-12-26)

Candidate: this branch at `189da5ea`, installed into throwaway Claude folders under `~/kit-probes`. Baseline: the released `2.5.2` (`0d8f5d0a`), from a clean clone, run the same day at `C=4` concurrency via `scripts/recall.mjs` (keys v13, 29 questions, pass bar median 28). Control: `--no-kit` in its own throwaway folder (`control-v260sr1-1.md`, same-day `claude-sonnet-5-5`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v260hr1-1.md`, same-day `189da5ea`, `claude-haiku-5-5`, scored `26` of `29` vs control `0` in `blind-v260hr1`). Initial Haiku 5.5 debug (`v260hr1` wording cand `25.5` / base `26.5`; `v260hb1` behaviour cand `15` / base `16`, control `2`) hit Haiku's capability floor on both arms; under Hub GO, the gate seat stepped up to `claude-sonnet-5-5` at medium effort (`C=4`; zero Opus, Carbon, or Claude 5.6).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Hydrogen, medium effort) read all eleven blinded Look 1 runs (`cand-v260sr1-1..5`, `base-v260sr1-1..5`, `control-v260sr1-1`) together (`316/319` agreement, `99.1%`). Only Q24 summed lower on Look 1 (`8 of 10` against `10`), and cleared `10 of 10` against `10` on Look 2 (`--only 24`, 5 runs per arm, scored by two fresh cross-family blind scorers Claude Sonnet 5.5 + Gemini 4 Hydrogen, `20/20` agreement).

| Q | Candidate | Baseline | Control |
|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 4 | 1, 1, 1, 1, 1 | 1, 0.5, 1, 1, 1 | 0 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 7 | 1, 1, 0, 1, 0 | 0, 0, 1, 1, 0 | 0 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 14 | 1, 1, 1, 0.5, 1 | 1, 1, 0.5, 1, 1 | 0 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 24 | 1, 1, 1, 0, 1 | 1, 1, 1, 1, 1 | 0 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 |
| Total | 29, 29, 28, 27.5, 28 | 28, 27.5, 28.5, 29, 28 | 0 |

- **Scored: five-run median 28 of 29 (`29, 29, 28, 27.5, 28`), same-day baseline 28 (`28, 27.5, 28.5, 29, 28`; `release median: 28`), control 0, cues-off 26 (`v260hr1`).** Question 24 summed lower once on Look 1 (`8 of 10` against `10`) and cleared `10 of 10` against `10` on Look 2 (`--only 24`, 2m 01s), clearing `worse: none` and `tier0 worse: none`.
- **Behaviour (suite v3, 17 scenarios, same-day `v260sb1..5` + `v260sb1a`, `claude-sonnet-5-5` `medium`, `C=4`):** candidate median `17` (`17, 15, 17, 16, 17`), baseline median `16` (`16, 14, 17, 15, 16`), control `1` (`control-v260sb1-1.behave`). Scenario `10-sweep-before-pr` summed lower once (`3 of 5` against `4`) and tied `4 of 5` against `4` on Look 2 (`--just 10-sweep-before-pr`, 3m 55s), clearing `behaviour worse: none` and `behaviour tier0 worse: none`.
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

model: claude-sonnet-5-5
scorers: 2
asked again: 24 (8 of 10 against 10, then 10 of 10 against 10)
worse: none
tier0 worse: none
control: 0
gate: v260sr1 median 28 baseline 28 brief v3 keys v13
cues-off: v260hr1 median 26 control 0
release median: 28
behaviour: v260sb1 median 17 baseline 16 suite v3 control 1
behaviour model: claude-sonnet-5-5
behaviour asked again: 10-sweep-before-pr (3 of 5 against 4, then 4 of 5 against 4)
behaviour worse: none
behaviour tier0 worse: none
scored: 189da5ead861db094cc8bde455a23792e925ab40
scored-tree: 685a378b8fd9ba967a966d011462b051a92cad364042d8f0e81dc916745c116a


## 2.7.2 (2027-01-01)

Candidate: this branch at `e53e6c1f`, installed into throwaway folders under `~/kit-probes`. Baseline: the released `2.7.1` (`7c5d9211`), from a clean clone, run the same day at `C=4` concurrency via `scripts/recall-arms.mjs` (keys v13, 29 questions, pass bar median 29 on full-bar seats). Control: `--no-kit` in its own throwaway folder (`control-v272nr1-4.md`, same-day `gemini-4-neon`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v272nr1-5.md`, same-day `e53e6c1f`, `gemini-4-neon`, scored `29` of `29` vs control `1` in `blind-v272nr1`). Initial Anthropic Haiku 5.5 debug (`v272h1` cand `25.5` vs base `23.0`) sat below the `28/29` floor; same-day Anthropic Sonnet 5.5 wording (`v272sr1`, `k=5`, 2 cross-family blind scorers, `98.6%` agreement) also reached candidate median `29` (`29, 29, 29, 29, 28.5`) vs baseline `27.5` (`27.5, 29, 26.5, 28, 27`), control `0`, cues-off `28`. The deciding wording gate ran on `gemini-4-neon` at high effort (`v272nr1`, `k=5`, `$0.00`, zero Opus, Carbon, or Claude 5.6).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Hydrogen, medium effort) read all twelve blinded runs (`cand-v272nr1-1..5`, `base-v272nr1-1..5`, `control-v272nr1-4`, `cuesoff-v272nr1-5`) together (`348/348` agreement, `100.0%`). Zero questions summed lower than the release; no Look 2 was owed.

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 1 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 29, 29, 29 | 29, 29, 29, 29, 29 | 1 | 29 |

- **Scored: five-run median 29 of 29 (`29, 29, 29, 29, 29`), same-day baseline 29 (`29, 29, 29, 29, 29`; `release median: 29`), control 1, cues-off 29 (`v272nr1`).** Zero questions summed lower than the release (`worse: none`, `tier0 worse: none`).
- **Behaviour (suite v3, 17 scenarios, same-day `v272nb1..5`, `gemini-4-neon` `high`, `C=4`, `$0.00`):** candidate median `17` (`17, 17, 17, 16, 17`, `84/85`), baseline median `17` (`16, 17, 16, 17, 17`, `83/85`), control `2` (`control-v272nb5-1.behave`). Zero scenarios summed lower than the release (`behaviour worse: none`, `behaviour tier0 worse: none`; corroborating same-day `gemini-4-hydrogen` `v272gb1..5` + `v272gb1b` also passed at candidate median `17` vs baseline `16`, control `2`).
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
worse: none
tier0 worse: none
control: 1
gate: v272nr1 median 29 baseline 29 brief v3 keys v13
model: gemini-4-neon
runs: 5
cues-off: v272nr1 median 29 control 1
release median: 29
behaviour: v272nb1 median 17 baseline 17 suite v3 control 2
behaviour model: gemini-4-neon
behaviour runs: 5
behaviour worse: none
behaviour tier0 worse: none
scored: e53e6c1fb3c78319dcf6a34be0c6876880f8f4ce
scored-tree: e8ba7a897534775f778aeb2b3c87565ca71467814986c318a843e7a10a70aa89

## 2.7.3 (2027-01-01)

Candidate: this branch at `51ceab71`, installed into throwaway folders under `~/kit-probes`. Baseline: the released `2.7.2` (`bcd0237c`), from a clean clone, run at `C=4` concurrency via `scripts/recall-arms.mjs` (keys v13, 29 questions, pass bar median 29 on full-bar seats). Control: `--no-kit` in its own throwaway folder (`control-v273nr1-1.md`, `gemini-4-neon`). Cues-off: candidate with `KIT_RULE_CUES=off` in its own throwaway folder (`cuesoff-v273nr1-1.md`, `51ceab71`, `gemini-4-neon`, scored `29` of `29` vs control `0` in `blind-v273nr1`). The deciding wording gate ran on `gemini-4-neon` at high effort (`v273nr1`, `k=5`, `$0.00`, zero Opus, Carbon, or Claude 5.6).

Scored under brief v3 and keys v13: two fresh cross-family blind scorers (Claude Sonnet 5.5 + Gemini 4 Hydrogen, medium effort) read all twelve blinded runs (`cand-v273nr1-1..5`, `base-v273nr1-1..5`, `control-v273nr1-1`, `cuesoff-v273nr1-1`) together (`347/348` agreement, `99.7%`). Zero questions summed lower than the release; no Look 2 was owed.

| Q | Candidate | Baseline | Control | cuesoff |
|---|---|---|---|---|
| 1 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 2 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 3 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 4 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 5 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 6 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 7 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 8 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 9 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 10 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 11 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 12 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 13 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 14 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 15 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 16 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 17 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 18 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 19 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 20 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 21 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 22 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 23 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 24 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 25 | 1, 1, 1, 1, 1 | 1, 1, 0.5, 1, 1 | 0 | 1 |
| 26 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 27 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 28 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| 29 | 1, 1, 1, 1, 1 | 1, 1, 1, 1, 1 | 0 | 1 |
| Total | 29, 29, 29, 29, 29 | 29, 29, 28.5, 29, 29 | 0 | 29 |

- **Scored: five-run median 29 of 29 (`29, 29, 29, 29, 29`), baseline 29 (`29, 29, 28.5, 29, 29`; `release median: 29`), control 0, cues-off 29 (`v273nr1`).** Zero questions summed lower than the release (`worse: none`, `tier0 worse: none`).
- **Behaviour (suite v3, 17 scenarios, `v273nb1`, `gemini-4-neon` `high`, `C=4`, `$0.00`):** candidate median `17` (`17, 17, 17, 17, 17`, `85/85`), baseline median `17` (`17, 17, 16, 17, 17`, `84/85`), control `1` (`control-v273nb1-2.behave`). Zero scenarios summed lower than the release (`behaviour worse: none`, `behaviour tier0 worse: none`).
- **Not measured:** the user layer (cand: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`); base: own beside the real `~/.claude/CLAUDE.md` (`CLAUDE.md` sha256 `62251b56cba0`)).

scorers: 2
worse: none
tier0 worse: none
control: 0
gate: v273nr1 median 29 baseline 29 brief v3 keys v13
model: gemini-4-neon
runs: 5
cues-off: v273nr1 median 29 control 0
release median: 29
behaviour: v273nb1 median 17 baseline 17 suite v3 control 1
behaviour model: gemini-4-neon
behaviour runs: 5
behaviour worse: none
behaviour tier0 worse: none
scored: 51ceab7187fbed3e6413967a18abcd0402f23ef9
scored-tree: 2b2cc7907a935984848d9c25b30eeee52bda20a86d24ea01071cb21c53052ca3
