# AGENTS - <PROJECT NAME> (AI & Collaborators)

> The entry point for every AI tool, written by the kit's build: a **durable handoff** when context resets or a tool reads only the repo root.

---

## Non-Negotiable

The full rules follow; never miss these.

1. **One issue at a time, locked by the owner.** Bulk instructions like "don't stop until done" or "implement the plan" NEVER override this lock: work the current open issue only, then STOP and ask before editing any second issue. Before deciding, check shipped products and existing code (rule:collaborative-design-locks, rule:delegated-decisions).
2. **Code writes pass the four visible steps;** never write source from inference alone.
3. **New chat / context limit:** follow the Read Order, resume at the **first open issue**, never rebuild decisions from memory.
4. **Privacy and security ABOVE all else,** in every decision (rule:security-standards).
5. **Tests never yield to implementation:** run the failing test before any edit; dump what the code produces and compare it to the spec; suspect the implementation FIRST; never weaken or skip a test (rule:test-integrity).
6. **Outward acts are the owner's unless granted.** Merge, release, tags, public posts and any push outside the push bound (never main, a tag, a force or a delete) need the owner's pop-up yes or a standing grant (rule:outward-acts). A feature-branch push and its PR need no yes: do them, then tell the owner.
7. **Temp files:** delete ONLY served files this session made in its own session folder -- never by wildcard, and never shared or uploaded copies or other system temp files (list those for the owner instead; rule:tracking-file-functions).
8. **Bug, cause unknown:** first dump real state (add temporary instrumentation if you cannot see it), never a fix; run the **5 Whys** (ask why five times) to a cause you can show; only then fix at that cause (rule:failure-response).
9. **Same correction twice:** the second fix is mechanical (a hook, test, lint rule or script check), not more text; sharpen the rule in its rule module.
10. **User-facing PR, before merge:** the lead checks the host preview in phone and desktop emulation; the owner uses a real device by stakes (rule:preview-test).
11. **Visual choice / UI layout:** NEVER build or edit UI/layout before showing a rendered wireframe/options and getting owner approval -- even if asked directly; the owner locks it from a rendered wireframe in the real screens, never prose (`.claude/rules/design-and-ux.md`).
12. **Sweep finding:** fix it in the same PR. A standalone fix PR only for harm: data loss, a stuck user, a silent outage.

---

## Read Order (Design and Implementation Work)

1. `node .claude/resume-packet.mjs check`: the resume point, open lessons and git state
2. This file, then the module the moment needs (Rule Modules, at the end); before Python work also `.claude/rules/python-ml.md`
3. The files its verdict names; with no packet: [`_Start Here.md`](_Start Here.md), [`_Loop Learnings.md`](_Loop Learnings.md), [`_Working Memory.md`](_Working Memory.md), [`_Active Plan.md`](_Active Plan.md), the plan the Resume Point names

---

## Hard Constraints

<!-- PROJECT ADAPTER A2/A4/A5: one "Never ..." line per domain hard boundary. -->

- **Never** ship API keys or secrets to the client; a backend proxies calls that need them.
- **Never** cross a domain hard boundary listed in rule:project-adapter (A2).
- <fill in>

---

## Tools / IDE Notes

- **Owner's shell:** <!-- PROJECT ADAPTER A23 --> `<shell + quirks>`.
- **Spec, ADRs, plans:** depth lives in their files; tracking files hold SHORT summary + LINK.

---

## What holds where

The `.claude` guards and hooks run only inside Claude Code. Any other tool, script or clone is held only by git hooks (where installed) and CI (after the push lands), so a rule that must hold on every machine needs a CI check.

---

## Hook Mirrors (Turn-0 Parity)

- **Never:** read `.env` files; write kit code or settings (`owner-proof`); delete outside this session (`guard-delete`); push past the bound or `--no-verify` (`guard-outward`).
- **Caps:** 20 spawns, $35 a run; 2 test files (`test-scope`); red CI blocks edits (`ci-fix`); before a builder run `kit-tools/unit-lock.mjs`.
- **Findings:** a high or critical never carries (`state.mjs add carry` refuses it): fix it first or ask the owner by pop-up.
- **Merge gate:** `node <Claude folder>/kit-tools/merge-gate.mjs check <n>`; run the asked command first, never probe `.git/HEAD`, end each turn with text.

---

## When Subagents Are Dispatched

Read rule:swarm-contract first (`standards/agent-teams.md`; a task gate holds a fan-out until then): no swarm without an approved Swarm Contract, self-contained briefs that read the "Rules every brief carries" block, agent claims direct-read verified.
