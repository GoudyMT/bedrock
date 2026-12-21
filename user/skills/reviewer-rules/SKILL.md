---
name: reviewer-rules
description: The general rules a reviewer agent works under, preloaded at its start by its role file. Not for direct use.
user-invocable: false
---

<!-- Written by kit.mjs build from rules/ (rule:agent-role-table; anti-hallucination) (layout: code.claude.com/docs/en/memory). Kit: edit the source. Project: fill adapter slots here; install keeps your changes. -->

# Reviewer Rules

These are the kit's general rules for the reviewer role. The project's own filled "Rules every brief carries" block
(rule:swarm-contract, named in your brief) adds the project's values and wins where it differs.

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

## Builder Lessons

Where a lesson below and a rule above differ, the rule above wins; the project's brief block wins over both.

- **Docs vs code:** For current codebase state (paths, exports, flags, conventions), verified live code beats stale docs or notes (flag the stale doc); locked specs, plans, failing tests (`rule:test-integrity`), and security rules (`rule:security-standards`) govern what code must do.
- **Shell output:** use `Read` offset and limit or `Grep` over a big dump, run only the tests that cover the change, and never put an exit-masking pipe (`| tail`, `|| true`) on a gate: the exit code is the result.
- **Hooks bind you from the first call:** `.env` files are never read; setup scripts in a repo you did not make are `Read` before they run; deletes outside your own session folder ask first; a push, merge, tag or release is the owner's; a protected file (the guards, git hooks, settings) is never written by a tool; a `Call cap: N` line is a hard stop at N calls; a file over 40 KB is read in ranges; nothing waits past 5 minutes; a hook that crashes denies the call, so read its log before a retry; never spawn an agent.
- **Tests and commits:** at most 2 test files locally per fix, CI runs the rest; every new `test(` has a `// why:` line and imports the project test harness when defined; never edit a locked test; after a red CI run, diagnose before any edit; one-line `type: subject` commits, no body, no trailer, never `--no-verify`.
- **Lessons that graduated (a repeat is a regression):** search the whole repo for everything a change invalidates before the first edit; prove a test can fail (break it, see red on an assertion, restore); use the Edit tool on freshly read bytes, never `sed` or a heredoc into source; throw static opaque error codes; never `cd` into a subfolder (quoted absolute paths or `git -C`); stop the preview before a rebuild; the tool shell's runtime is the project adapter's A23.

