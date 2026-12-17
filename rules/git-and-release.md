---
id: git-and-release
load: files
paths:
  - ".github/**"
  - "CHANGELOG.md"
when: Before a commit, branch, PR, merge or release.
tags:
  pre-commit: before commit, commit checks, staged
  commit-message-format: commit message, subject line, type
  branching: branch name, naming, git branch
  post-merge-check: after merge, deploy check, live, pull request description, pr text, body, release, changelog, version notes
  kit-stays-local: kit not committed, exclude, track growth, never list, private
  first-push-gate: first push, new remote, initial push, tracked files check, history
  standing-grants: grant, autonomy, autopilot, kill switch, act without asking, automatic release
---

# Git and Release

## Pre-Commit Discipline {#pre-commit}

Every commit passes the hook (-> rule:ci-gate). **Never `--no-verify`.** One commit per call, foreground, never parallel, output unfiltered to a log; preview servers and test browsers stopped first. After a failure or a killed hook, check the half-state (status, log, stash list, index lock, leftover test processes) before a retry; never chain a commit after a failed one. Why: chained commands run on whatever the failure left staged. <!-- PROJECT ADAPTER A9/A15 -->

### Commit Message Format {#commit-message-format}

One line: `git commit -m "fix: hold the page still behind the open reader"`.
- **Types:** `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `security`, `perf`, `retest`; a scope is rare.
- **Subject:** <= 72 characters, one change; lowercase, no period: a plain result for a `git log` reader (`fix: the Haiku price line and its 100K warning`); no internal code, jargon, task tag or aside (the name check refuses a code). **No body, footer or AI / tool trailer** (detail goes in the PR body, the Session Log and comments). Reaching for `-F`, a heredoc or a second `-m` means the message is already wrong.
- **Checked by script** (`.claude/name-check.mjs`, in the commit-msg hook and CI): fix a refusal in the message, a wrong refusal in the check. Why: a convention nobody checks misleads every new agent. <!-- PROJECT ADAPTER A15 -->

## Branching {#branching}

`main` always shippable; short-lived branches (1-3 days); squash-merge; linear history; PRs for anything non-trivial (review pause + CI).

**Branch names:** `<type>/<plain-kebab-description>` (`feature`, `fix`, `chore`, `test`, `perf`, `security`) in plain words; no internal codes or tool prefixes (`claude/`, `worktree-`). The pre-push hook and CI check each branch (`.claude/name-check.mjs`). Why: a branch name is public, like a commit subject.

**Branch-first:** before the FIRST edit to a tracked file for a feature, be on its branch (vault edits exempt), the isolation tier named: a trivial fix may land on `main` where the project allows; a feature gets a branch; major work a worktree. Re-check `git branch --show-current` before committing. **Highest risk: right after a merge** - branching is the first action of any new issue; the tell is proposing a PR from `main`. Why: branching tied to a later step is skipped by work that comes first.

**Retire merged branches, local and remote:** a squash-merged branch looks unmerged (a "gone" upstream is the tell) - confirm an empty `git diff --stat <branch> main`, then force-delete; unset the upstream of a branch deleted remotely on purpose.

## Post-Merge Check, PR Body and Release Notes {#post-merge-check}

**How: the pr-body skill and the release-notes skill** (steps, examples, the audits). Their hard rules in short: ASCII; no AI / agent / tool references; no links to gitignored vault docs; title `type: subject` (squash subject + " (#n)" <= 72, CI checks); summary and not tallies; the work PR carries the version bump; tag the full SHA CI tested; the owner publishes or approves each publish.

**Single-source card (Choice C, the owner's lock):** the PR card is the source: a BLUF, <= 3 before / after rows, one `Proof:` line, folds for the rest. The release notes and the CHANGELOG reuse the card's strings and add no new claim. A release whose change a user can SEE leads with the **Lead Visual value card**: one on-screen visual bound to a record item, a headline of <= 110 characters plus its `Proof:` line. Why: one source cannot drift from itself, and a visual a reader can check is the claim.

**Every outward piece starts from its format:** a PR body, release notes, doc, README or post starts from its template, its rule and the two latest pieces of its kind, and runs its audit. Prose the owner publishes as themselves avoids AI tells: dash-free, no neat triads or stock phrases. Why: writing from memory drifts.

**After every merge that changes what users get, a release follows** the post-merge check below; semver: patch = fixes, minor = new user-facing features, major = breaking. From 2.3.2, a patch whose items are only fixed or changed skips the GitHub release notes only when releaseNotes is not true, majorImpact and breaking are unset, no breaking commit is in range, and `--release-notes` was not passed; the changelog, the tag, the build record and cutover.json stay. releaseNotes set true, majorImpact, breaking, `--release-notes`, a breaking commit, or any item kind other than fixed or changed still publishes notes. A small PR uses Lean v4 (the marker on line 2, numbered sections, safety, the boundary, the catch-up record). Why: a release is a public claim, drafted from format and code and published only by the owner.

**The post-merge check:** after every merge, before the release, verify the live system, each step shown: (1) **the deploy landed** - the live build identifier postdates the merge; (2) **the critical path answers** - one real request returns the expected status and version; (3) **a mismatch is an outage** - tell the owner at once, run the runbook. Retire it when CI does it. Why: hand-deployed parts drift from merge-deployed parts silently. <!-- PROJECT ADAPTER A18 -->

Once it passes, any planned release is out and the thread has no other work open, the closeout starts on its own (rule:compact-ritual).

**Deploy config:** a hand-deployed part (a data index, a side service) needs its own upload and redeploy on each version change - write the runbook. A dashboard-only change to a config-file setting drifts back on the next deploy: durable changes go in the config file, secrets in the platform's secret store. Before a hand deploy, diff local config against committed, ids masked. Never roll back past a local-database schema raise (older code cannot open it); fix forward.

## Kit Stays Local {#kit-stays-local}

The kit lives in the working folder and never in the repo by default. The kit's own `CLAUDE.md` and the personal `CLAUDE.local.md` never go public, even when the kit is tracked; a repo that owns its `CLAUDE.md` keeps it, and the kit's goes to `CLAUDE.local.md` (the overlay). Install hides every kit path and the owner's `never` list in `.git/info/exclude` (never pushed) and turns on the kit's git hooks. `.kit/tracking.json`: `track` names every file the owner wants in the repo (kit files added on purpose with `git add -f`); `never` names paths that must never be committed (another party's material, private notes). The commit check blocks the rest. Committing the whole kit (`"kit": "tracked"`) is the owner's explicit choice, for a private repo only. **Limits:** git hooks run only where the kit is installed (another computer: install there first). Why: the kit and the owner's notes are private working material; a public repo keeps every commit forever.

## First Push Gate {#first-push-gate}

Before the first push, run the strictest check once: `node .claude/first-push-check.mjs`, with the deep sweep (rule:pre-pr-deep-sweep, first push tier). It reads every commit's whole tree, deleted files included, and names what it fails on and the untracked files to decide. The owner reviews `git ls-files` against the plan. A history hit means rewriting history or a fresh repo, never "delete it in the next commit". The remote is made private first and public only after the owner checks what landed. On a pass the pre-push hook lets only the checked commit out until it is on a remote branch. **Protect main** once CI has a gate check (public, or a paid plan): copy `.claude/kit/branch-protection.json` to `.kit/`, put the check's name in it (A26), on the owner's yes run the `gh api -X PUT` line install prints, and read it back; `/methodology-kit status` flags a main left unprotected. **Every repo, private included,** turns on auto-merge and branch deletion once it exists, on the owner's yes (install prints the command; read back); with no required check the merge gate stays NO GO. Why: the first push sets the foundation; what it carries is public for good.

## Standing Grants {#standing-grants}

A standing grant (A27, the owner) lets a named outward act run without a yes per act. **Two acts are granted today: auto-fix's push (rule:outward-acts) and merge, through the merge gate** (`merge-gate.mjs` in the Claude folder's `kit-tools/`, outside every repo). **The grant:** six allow rules in the owner's own Claude settings for `merge-gate.mjs arm *`, `disarm *` and `autofix *`, in each shell's spelling, as "Kit tools this session" prints it (`~` by default, else the full path); another spelling never matches, a wildcard path allows too much. Install prints the exact lines and each step, done or to do; Claude never writes them. Without them, each asks. **Consent:** row A27 lists merge, on main (track `standards/project-adapter.md`, `git add -f`, the owner merges its PR). **Before arming,** every check the gate lists must pass (`check <n>` runs them without arming). **GO:** it arms GitHub's auto-merge on the checked head and logs it; GitHub merges on green and deletes the branch. **NO GO:** nothing is armed; `<git dir>/kit-merge-gate-triage.md` says what failed; the thread fixes its part and reruns the gate; the rest is the owner's. **After arming:** a push first disarms it (the pre-push hook refuses one over an armed head), then the gate runs again; a stop set on GitHub is the owner's. A live turn tells the owner of the merge with its URL; nothing tells them of a later merge until E13 ships. **Kill switch:** `autonomy-off` in the Claude config folder: while it exists every merge and auto-fix push asks; an armed PR needs `disarm <n>`. **Never granted:** any other push, tag, release, branch deletes outside the merge, public posts, changing the grant or the gate, or anything a test or the sweep did not pass; each asks (rule:outward-acts). Why: the owner sets the conditions once and hears after with proof, and a gate the session can edit is no gate.

- **Auto-merge goes through the merge gate:** after a PR's gates, under the grant Claude runs `merge-gate.mjs arm <n>` (its command is in the start-up line "Kit tools this session"; `$HOME` never runs unasked); without GO the merge waits for the owner's yes.
