---
name: agent-teams
description: Read before dispatching builder, checker, scanner or orchestrator agents, or deciding whether to delegate at all - pointers into the standards.
metadata:
  type: feedback
---

The team rules live in the standards; this file points to them.

- Team roles, adapter fields, scoreboard -> rule:swarm-contract
- Briefs, worktrees, cherry-pick, FIX rounds -> rule:swarm-contract
- Briefs read the rules block, never paste -> rule:kit-standards
- Batch or orchestrated mode by size (agent-team-build's patterns-and-dispatch) -> rule:swarm-contract
- Model tiers, pinned versions, scanner re-checks -> rule:swarm-contract
- Effort default medium; security high, xhigh with a 24+ char Effort-Justification:; routine medium -> high after 2 measured failures -> rule:agent-role-table
- When to delegate, honest split economics -> rule:swarm-contract
- Team sweeps still reach the owner -> rule:swarm-contract
- No agent ever acts on the remote -> rule:outward-acts
- One session per prong; agents only when they pay off; the plan states why -> rule:swarm-contract

Related: [[review-and-sweeps]], [[autonomous-loop-mode]], [[remote-and-outward-actions]].
