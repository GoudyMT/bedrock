<!-- Written by kit.mjs build from rules/ (every module) and standards/agent-team-adapter.md (layout: code.claude.com/docs/en/memory). Kit: edit the source. Project: fill adapter slots here; install keeps your changes. -->

# Rule Index

Every rule by its fixed ID. A pointer `rule:<id>` anywhere in this project means: find the ID here, then read
that rule in the file named. To search, look for your words in the Rule and Also called columns.

| ID | Rule | File | Also called |
|---|---|---|---|
| agent-team-adapter | Agent-Team Build: Project Adapter | `standards/agent-team-adapter.md` | agent team, builders, checkers, brief rules |
| swarm-contract | The Swarm Contract (NO swarm without one) | `standards/agent-teams.md` | many agents, roles, review agents, approval table, agents, subagents, parallel, swarm, fan-out, sweep approval, approve, agent team, builders, checkers, brief rules, dispatch, sessions, prongs, worktrees |
| where-work-runs | Where Work Runs | `standards/agent-teams.md` | cloud, worker, PC, remote, offload |
| agent-role-table | Agent Role Table | `standards/agent-teams.md` | agent roles, access, tools, permissions, preloaded rules |
| agent-canary | Agent Canary | `standards/agent-teams.md` | confirmation phrase, canary, drift check, close out, hand-off, respawn |
| code-standards | Code Standards | `.claude/rules/code.md` | code style, naming, comments, conventions |
| size-budgets | Size Budgets: Trim Before You Ask | `.claude/rules/code.md` | bundle, bytes, bloat, over budget, trim |
| instruction-priority | Instruction Priority | `AGENTS.md` | conflict, which instruction wins, override, priorities, most important, which rule wins, stale docs |
| owners-rules | The Owner's Rules | `AGENTS.md` | owner, preferences, standing orders |
| collaborative-design-locks | Collaborative Design Locks (Non-Negotiable) | `AGENTS.md` | decide, lock, options, approval, one issue, bulk instructions, edit, write code, change files, approval before writing, lost context, new chat, recover |
| delegated-decisions | Delegated Decisions (amends rule 1) | `AGENTS.md` | decide alone, records answer, impact test |
| outward-acts | Git: Local Work vs Outward Acts | `AGENTS.md` | push, pull request, merge, release, tag, publish, remote, permission prompt, permission block, owner away, phone, show then run |
| session-workflow | Session Workflow | `AGENTS.md` | session, start, end, workflow |
| visual-design-collaboration | Visual Design Collaboration | `.claude/rules/design-and-ux.md` | visual, layout, wireframe, mockup, screen, color, contrast, states, empty state, design review, diagram |
| failure-response | Failure Response Discipline (Triage Before Fixing) | `standards/evidence-and-failures.md` | failure, error, broken, triage, debug, kit status, stale kit, troubleshooting, stuck, blocker, workaround, snag, five whys |
| fix-round-limit | Fix Round Limit | `standards/evidence-and-failures.md` | fix round, two rounds, retry limit, ci fix limit, triage card, loop halts |
| instruments-and-evals | Instruments and Evals | `standards/evidence-and-failures.md` | eval, benchmark, measurement, harness, results, probe, experiment, investigation scope |
| anti-hallucination | Anti-Hallucination Discipline (Standing) | `standards/evidence-and-failures.md` | guess, verify, invented, made up, re-read claims, numbers, counts, metrics, surprising results, fact check, verify a document, report, explainer, diagram accuracy |
| dual-horizon | Dual-Horizon Recommendations | `standards/evidence-and-failures.md` | short term, long term, rework cost, simple, simpler, over-engineering, goal, purpose, mechanism, success criteria, define done, measurable, design, fit, current-version, end-state, judge, recommend |
| re-plan-on-failure | Re-Plan on Failure | `standards/evidence-and-failures.md` | plan failed, replan, pivot, change direction, justify |
| pre-commit | Pre-Commit Discipline | `.claude/rules/git-and-release.md` | before commit, commit checks, staged |
| commit-message-format | Commit Message Format | `.claude/rules/git-and-release.md` | commit message, subject line, type |
| branching | Branching | `.claude/rules/git-and-release.md` | branch name, naming, git branch |
| post-merge-check | Post-Merge Check, PR Body and Release Notes | `.claude/rules/git-and-release.md` | after merge, deploy check, live, pull request description, pr text, body, release, changelog, version notes |
| kit-stays-local | Kit Stays Local | `.claude/rules/git-and-release.md` | kit not committed, exclude, track growth, never list, private |
| first-push-gate | First Push Gate | `.claude/rules/git-and-release.md` | first push, new remote, initial push, tracked files check, history |
| standing-grants | Standing Grants | `.claude/rules/git-and-release.md` | grant, autonomy, autopilot, kill switch, act without asking, automatic release |
| correction-loop | Correction & Learning Loop | `standards/kit-standards.md` | owner correction, corrected, capture a rule, memory file, lost context, new chat, recover |
| kit-standards | Kit Standards (How the Methodology Improves) | `standards/kit-standards.md` | kit, methodology, change a rule, briefs, one home, improvement report, process gap, kit gap, missing kit, kit gate, context window, tokens, load, size, tool loadout, exact wording, word pins, fix without asking, small fixes |
| loop-workflow-mode | Loop Workflow Mode (Keyword-Gated TDD Loop) | `standards/loop-mode.md` | loop, autonomous, keyword, lessons, learned, regression |
| loop-driver | The Loop Driver | `standards/loop-mode.md` | loop, bounds, stop, counter, triage |
| project-adapter | Project Adapter (FILL-IN TEMPLATE) | `standards/project-adapter.md` | project values, stack, adapter, fill in, cloud push, memory bank, other AI tool, cline, roo, active context |
| finding-pipeline | The Finding Pipeline (Sweep Finding -> Fix) | `standards/reviews-and-findings.md` | findings, review results, fix findings, triage |
| features-first | Features First; Findings Ride Inside the PR | `standards/reviews-and-findings.md` | fix-only pr, findings in the pr |
| pre-pr-deep-sweep | Pre-PR Deep Sweep (Tiers, Dimensions, Approval) | `standards/reviews-and-findings.md` | before pr, deep review, security agents, audit, sweep, milestone, review dimensions, sweep size, light sweep, fix sweep, triage sweep, feature sweep, launch gate, first push, approve sweep, sweep approval, use the app, break it, manual test, before push |
| preview-test | Preview Test Before Merge | `standards/reviews-and-findings.md` | preview link, staging, version url |
| parking-lot | Parking Lot + Pre-PR Idea Triage | `standards/reviews-and-findings.md` | ideas, later, out of scope, parking lot |
| security-standards | Security Standards | `standards/security.md` | security, secrets, privacy, owasp, keys, install from a repo, third-party plugin, prompt injection |
| mid-design-red-team | Mid-Design Red-Team (Security Before Lock) | `standards/security.md` | red team, threat, attack, design review |
| tdd | Test-Driven Development (TDD) | `.claude/rules/testing.md` | test first, test-driven, red green, write tests |
| ci-gate | CI Gate | `.claude/rules/testing.md` | ci, pipeline, checks, green, when to run tests, hook, full gate, verification gate, exit code |
| test-lanes | Test Lanes | `.claude/rules/testing.md` | slow tests, fast lane, test size, ci budget, large test |
| test-integrity | Test Integrity (Tests Never Yield to Implementation) | `.claude/rules/testing.md` | failing test, weaken, skip, assertion |
| test-value | Test Value (Practical Tests, Not Test Counts) | `.claude/rules/testing.md` | useful tests, fluff, test count, coverage |
| sdd-triangle | Spec-Driven Development (SDD) Triangle | `.claude/rules/testing.md` | spec, drift, adr, superseded |
| tracking-file-functions | Tracking Files: One Job Each, Caps, Batching | `.claude/rules/tracking-and-handoff.md` | tracking files, duplicate, restate, pointer, one job, size limit, too long, line limit, log length, stale, out of date, status, batch updates, milestone |
| compact-ritual | Pre-Compact and Post-Compact Hygiene Ritual | `.claude/rules/tracking-and-handoff.md` | compact, compaction, closeout, end of session, pr merged, release out, before compact, scan, closeout checks, handoff, continuation, summary, next session |
| post-compact-orientation | Post-Compact Orientation Protocol (MANDATORY first action) | `.claude/rules/tracking-and-handoff.md` | after compact, resume, re-read, orientation |
