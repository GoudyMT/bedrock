# Bedrock

Rules your AI coding agents cannot talk their way around: enforced outside the repo, proven test-first, and
carried from one session and one project to the next.

**v2.2.1** | **Zero-dep, Node 20.19+ / 22.12+** | **Local-only** | **Apache-2.0**

[Why Bedrock](#why-bedrock) - [How it works](#how-it-works) - [Quickstart](#quickstart) - [Safety](#safety) - [Agent and contributor reference](#agent-and-contributor-reference)

## Why Bedrock

A prompt asks an agent to behave. Bedrock holds it there, in Claude Code, Codex, Gemini and Antigravity alike, from
one `AGENTS.md` and one copy of the skills in `.agents/skills/`.

| Enforced outside the repo | Proof before code | Work that survives the session |
|---|---|---|
| `PreToolUse` hooks and `holds.json` live in the owner's Claude folder, so no branch can edit them away. Outward acts wait for the owner's yes, by pop-up or passkey tap (`kit-approve.cjs`). | A test goes red before the code that turns it green, in any language: `why-rule.cjs` and the test contract skip nothing silently, and `edit-fence.cjs` keeps a build inside the files its plan names. | `resume-packet.mjs` hands the next session the state, the decisions and the open work. A slip that repeats becomes a guard, and earns the right to act alone only after 10 clean runs. |

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/visuals/readme-system-loop-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/visuals/readme-system-loop-light.svg">
  <img src="docs/visuals/readme-system-loop-light.svg" alt="The Bedrock system loop: rules, kit.mjs build, local install, guarded run, and fold-back into the rules" width="704">
</picture>

Every rule is edited in one place, `rules/`. `kit.mjs build` renders it for each harness, install copies it into
your machine and your project, and what a guarded run teaches folds back into `rules/`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/visuals/readme-enforcement-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/visuals/readme-enforcement-light.svg">
  <img src="docs/visuals/readme-enforcement-light.svg" alt="Four layers of enforcement: AGENTS.md is read, PreToolUse hooks block the call, git hooks and audits block the commit, the owner's yes and CI decide" width="704">
</picture>

Words come first, but words are not the guard. A call the rules forbid is stopped before it runs, a commit that
breaks them is stopped before it lands, and anything that leaves the machine waits for the owner.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/visuals/readme-boundary-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/visuals/readme-boundary-light.svg">
  <img src="docs/visuals/readme-boundary-light.svg" alt="Human and agent boundary: the human locks intent and outward acts, the agent builds on a branch, and holds.json, PreToolUse and kit-approve.cjs guard the seam" width="704">
</picture>

The human decides what and why; the agent does the branch work. The seam between them is code, not trust.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/visuals/readme-graduation-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/visuals/readme-graduation-light.svg">
  <img src="docs/visuals/readme-graduation-light.svg" alt="The 10-run graduation loop: slip repeats, shadow trial, 10 clean runs, watched auto, and any fault returns to the shadow trial" width="704">
</picture>

A new guard starts as a shadow trial beside the work. Ten clean runs in a row graduate it; one fault sends it back.

The Build Dashboard (`board.mjs`) shows each build's units, gates and holds as they move:

![The Build Dashboard: a build's units, gates and holds](docs/visuals/v200-build-dashboard.png)

## Quickstart

Needs git and Node 20.19+ on 20, or 22.12+. Check out the newest release tag (`git tag --sort=-v:refname` lists it
first), never `git pull`: install runs only from a release.

| New project (`NEW-PROJECT.md`) | Existing project (`EXISTING-PROJECT.md`) |
|---|---|
| 1. `git fetch --tags; git checkout <newest v tag>` | 1. `git fetch --tags; git checkout <newest v tag>` |
| 2. `node scripts/kit.mjs install user` | 2. `node scripts/kit.mjs install user` |
| 3. In a session: `/methodology-kit new` | 3. In a session: `/methodology-kit existing` |

The skill installs the project for you; by hand it is `node scripts/kit.mjs install project "<project folder>"`.

## Safety

- **Local-only.** The kit lives in each project's working folder, never in its repo: install keeps every kit path
  out of git in `.git/info/exclude`, and a strict check runs before the first push to a remote
  (rule:kit-stays-local, rule:first-push-gate).
- **Scrubbed.** The repository is public. `scripts/kit.mjs scrub` checks every kit file for home-folder paths,
  non-ASCII characters and the words in `scrub.local.json` (kept out of git, so the list itself never leaks).
- **Tamper-evident.** Install records a hash of every file it writes (`kit-install.json`). A passkey tap counts
  only through `kit-approve.cjs`, and only while its hash matches that record; any fault is a no.

<a id="agent-and-contributor-reference"></a>
<details>
<summary>Agent and contributor reference</summary>

## Agent and contributor reference

| Start here | For |
|---|---|
| `AGENTS.md` (in `project/`) | The core rules every agent reads on turn 0 |
| `standards/INDEX.md` | Every rule ID, its file and the other words people use for it |
| `kit.config.json` | The owner's name, the size caps, the step table of models, retired files |
| `docs/rule-map.json` | Which rule each guard, test and check enforces |
| `NEW-PROJECT.md`, `EXISTING-PROJECT.md` | The two entry points |

## What is in it

| Folder / file | Installs to | What it is |
|---|---|---|
| `user/CLAUDE.md` | `~/.claude/CLAUDE.md` | Global rules for every project. The owner's name is filled from `kit.config.json` and the owner's profile from `~/.claude/kit-owner-profile.md` at install. |
| `user/agents/` | `~/.claude/agents/` | Agent roles: builder, checker, drafter, orchestrator, researcher, reviewer, scanner, test-reviewer, tester, writer. |
| `user/kit-tools/`, `user/kit-hooks/` | `~/.claude/kit-tools/`, `~/.claude/kit-hooks/` | The merge gate and its audit copies, the readers of the owner's yes (`owner-yes.cjs`, and `kit-approve.cjs` for the passkey tap), the launchers, the Antigravity adapter (`agy-adapter.cjs`), the holds (`holds.json`, `edit-on-main.cjs`, `edit-fence.cjs`) and the sweep, call-cap and spend hooks: outside every repo, so no branch can edit them. |
| `user/skills/` | `~/.claude/skills/` | The skills: adr, agent-team-build, brainstorm, closeout, debugging, human-factor, methodology-kit, plan-feature, pr-body, pre-pr-sweep, preview-test, release-notes, tdd, teacher, teacher-sync, ui-craft, ui-review; each with its steps, examples and audit. The rules each agent role preloads sit beside them: builder-rules, checker-rules, researcher-rules, reviewer-rules, test-reviewer-rules, tester-rules. |
| `rules/` | - | The rules themselves: a core and one module per kind of work, tool-neutral Markdown. The only place a rule is edited. |
| `standards/` | - | The kit repo's own filled adapter for the agent-team build (`standards/agent-team-adapter.md`) and the index of every rule ID (`standards/INDEX.md`). |
| `project/` | the project folder | `AGENTS.md`, `standards/` and `.claude/rules/` (written by `kit.mjs build` from `rules/`), `_Start Here.md`, `_Loop Learnings.md`, `CLAUDE.md`, the four tracking files, the state and list data files (`_State.json`, `_Decisions.jsonl`, `_List.jsonl`), `_Templates/`, `.claude/` tools, hooks and settings, the skills-by-case map (`.claude/kit/skill-cases.json`), and `.agents/skills/`, the copies of the skills that tools reading `.agents` use (byte-identical to `user/skills/`, held by tests). |
| `memory/` | `~/.claude/projects/<project>/memory/` | The owner's working style as subject files, with `MEMORY.md` as the index. |
| `NEW-PROJECT.md` | - | Entry point for a project that starts from nothing. |
| `EXISTING-PROJECT.md` | - | Entry point for a project that already exists: orient, map, find gaps, then adopt. |
| `THIRD-PARTY.md` | - | The plugins and skills the kit uses, their makers and licenses, and how to restore them. |
| `LICENSE`, `NOTICE` | - | The kit's own license, Apache-2.0, and its notice. |
| `vendor-index.json` | - | What the credited backup of each third-party plugin and skill holds; the copies live in a private repo the config's `vendor.dir` names. |
| `scripts/kit.mjs` | - | The kit's main tool: install, fold-back, bump, snapshot, restore, scrub, build, measure, find, status, forget and the hook reports. |
| `scripts/` | - | The checks around it: `test-run.mjs` (the test runner), `word-check.mjs` (one name for each thing), `coherence-audit.mjs` (14 offline checks that hold text, code and gates to one another), `verify.mjs` (the quick repo check), `recall.mjs` (the recall test), `build-readme-visuals.mjs` (this page's diagrams) and the CI helpers. |
| `tests/` | - | The kit's tests: every guard, format and script. CI runs the full suite. |
| `docs/` | - | The recall and behaviour tests (`docs/evals/`), the build and closeout records (`docs/builds/`), the ledger, the plans, the rule map, the rule-flow page and this page's visuals (`docs/visuals/`). |
| `TRIALS.md` | - | New rules on trial, until a second project uses them cleanly. |
| `CHANGELOG.md`, `VERSION` | - | What each release changed, and the version the next install records. |
| `kit.config.json` | - | The owner's name (the one settings line), the size caps, retired files and the third-party backup list. |
| `owner-profile.example.md` | - | The shape of the owner's profile. The real one is `~/.claude/kit-owner-profile.md`, outside the repo, placed into the global rules at install. |

Every rule says "the owner". The name lives only in `kit.config.json`. The repository is `GoudyMT/bedrock`; the
install command, the skill and the install record keep their names (`/methodology-kit`, `kit-install.json`,
`kit-plugin`).

## Install, CLI, passkeys and the watcher

Install runs only from a release: the kit folder's HEAD must be exactly at tag `v<VERSION>`, with nothing
changed or new in what install copies or reads (`user/`, `project/`, `memory/`, `scripts/`, `VERSION` and the
config); otherwise it is refused, `--dry-run` too, and names why.

Upgrading from 1.43.x or older: the profile left the kit folder in 1.44.0, so move it before the checkout, which
deletes it. Install user refuses rather than blank the Owner Context lines it finds with no profile:

```bash
cp owner-profile.md ~/.claude/kit-owner-profile.md
```

Already checked out? `git show v1.43.1:owner-profile.md > ~/.claude/kit-owner-profile.md` prints the last copy.

```bash
node scripts/kit.mjs install user
node scripts/kit.mjs install project "<project folder>"
```

Add `--unreleased` to install a branch build on purpose, into a throwaway folder only: its record says
unreleased, and status and session start show it as a gap until it is reinstalled from a release, which also
removes the files only that build had.

Add `--dry-run` to see what would change first. Add `--force` to replace files that differ from the kit; the
old copies are kept in a dated `kit-backups` folder next to the install record. Use it once, when a machine or
project adopts the kit for the first time, after reading the dry run.

`node scripts/kit.mjs status "<project folder>"` says whether a project is on the newest release and names each
file it changed or is missing. `install user` also records where the kit checkout is, for the board and the plugin.

To build the Claude Code plugin (the `kit-plugin` repository publishes it), run the build from a clean release
tag, or add `--unreleased` for a trial build:

```bash
node scripts/kit.mjs build plugin --out "<folder>"
```

To retire a kit project, delete its folder yourself, then clear its guard record (`install user` names each one
whose folder is gone). Until then, a command that names the folder is held, the forget alone excepted; the record
goes once its drive answers:

```bash
node scripts/kit.mjs forget "<deleted project folder>"
```

A held act waits for the owner's yes. In a Claude Code session that is a choice pop-up quoting the act, read from
the session's own transcript. A script run can also be answered by a passkey tap, with no model and no transcript
in the loop, so the Antigravity, Codex and Gemini lanes can hold the owner's yes too. The tap is for one `node`
script run (or one `node --test` run) on the repo state and the bytes shown, and lasts 30 minutes. It counts only
through `kit-approve.cjs`, and only when `kit-install.json` records that file's hash; any fault is a no, and the
transcript yes stays the fallback. Only the owner's own terminal starts the ceremony:

```bash
node ~/.claude/kit-tools/kit-approve.cjs status
node ~/.claude/kit-tools/kit-approve.cjs enroll [--port N]
node ~/.claude/kit-tools/kit-approve.cjs approve --kind run-script|test-scope [--cwd DIR] [--port N] -- <command words>
```

To hear when a pull request turns green, fails, conflicts or merges without watching it, add it to the watcher and
register the watcher once with the Task Scheduler line it prints (Windows; it only reads, and runs while you are
logged on). Each entry expires after 48 hours unless you give `--hours`; `schtasks /Delete` in the same printout
stops it (the same lines run in PowerShell and Bash):

```bash
node "$HOME/.claude/kit-tools/watch.mjs" add owner/repo 12
node "$HOME/.claude/kit-tools/watch.mjs" schedule
```

## How the rules are organized

The core rules load in every session through `AGENTS.md`, which any AI coding tool reads and `CLAUDE.md`
imports. Everything else sits in a module that loads when the work needs it: Claude Code loads a file module
(`.claude/rules/`) by itself when a matching file is opened, and any session reads an on-demand module
(`standards/`) at the moment the core's Rule Modules table names. Every rule has a fixed ID after its heading;
a pointer is written `rule:<id>`, and `standards/INDEX.md` lists each ID, its file and the other words people
use for it.

| Task | Steps | What catches a missed step |
|---|---|---|
| Add a rule | `node scripts/kit.mjs find <words>` to pick its module; add the heading with an `{#id}`, a why, and tags in the module's frontmatter; run `node scripts/kit.mjs build` | ID, why, tags and link tests; the build-freshness test |
| Add a module | A new `rules/<id>.md` with `id`, `load` (always, files or on-demand), `paths` for a file module, `when` and `tags`; run build | Module size cap; build-freshness test |
| Grow past a cap | Merge and retire inside that one module | The size test names the module |
| Add a tool | One more output in `build` that writes that tool's files, naming the docs it follows | Build-freshness test; the release re-check (rule:kit-standards #11) |
| Release | `node scripts/kit.mjs measure`, then note the session-start bytes in the CHANGELOG | The session-start cap test |

## What runs on its own

Every project the kit installs gets these, wired in `.claude/settings.json`, so none of them depends on anyone
remembering (rule:kit-standards):

- **At session start:** fetches the kit's GitHub repo and says if it is ahead of the kit folder, says when the kit
  has newer rules and how many, lists kit files this project changed (update leaves them alone), and lists the
  skills for this project's cases. Claude and the owner both see it.
- **On each message:** if another project released a kit update while this session runs, says so once per new
  version, so a project running in parallel never works for hours on old rules. It adds about 0.15 s.
- **Before each compact:** counts the rule changes waiting for the kit, backs up the private vault to its own git
  repository (a local commit; the push waits for the owner), and flags third-party plugins that moved past their
  backup.
- **Before a push outside the push bound** (main, a tag, a force or a delete): the push guard asks the owner first.
  A feature-branch push and the pull request for it need no yes.
- **Before any delete outside the session's own folder and the project:** the delete guard asks the owner first.
- **On agent spawns and calls:** the spend breaker caps spawns per HEAD and dollars per run, and the call cap stops
  a reviewer at its limit.

The kit's tests also hold the kit itself to its rules: every backup credited, every skill in the case map real,
briefs pointing to one rules block, memory pointing instead of repeating, a why in every rule section, every
pointer resolving to a real rule ID, the written-out files matching a fresh build, and the size caps. The
coherence audit (`node scripts/coherence-audit.mjs`) holds the kit's text to its code: every script, path and flag a
guide names is there, this file names every role and skill, and every visual on this page is what its generator
writes today.

## Fold-back, visuals and release

Methods change. The kit is the single source, and changes move both ways:

**Kit -> projects.** Each install records the kit version and a hash of every file it wrote
(`~/.claude/kit-install.json`, `<project>/.kit/kit-version.json`). Running `install` again updates every file
the project left alone and skips, with a reason, every file it changed. A new project always starts from the
latest kit; an existing one catches up with one command.

**Project -> kit (fold-back).** When a project improves a rule, a skill or a memory:

1. `node scripts/kit.mjs fold-back project "<project folder>"` (or `fold-back user` for `~/.claude`). It sorts
   each file into fold back (changed in the project), update (changed in the kit), conflict (both), new (a file
   the kit has never seen, such as a fresh memory or skill) and missing, and writes a report with the diffs to
   `reports/`.
2. The owner picks what is general enough for the kit. Claude writes it in `rules/`, generalized, then runs
   `node scripts/kit.mjs build`. A project still on one standards file is compared section by section; the report
   names the kit rule ID for each changed section.
3. `node scripts/test-run.mjs` and `node scripts/kit.mjs scrub` must both pass, with `node scripts/word-check.mjs` and
   `node scripts/coherence-audit.mjs` clean. The runner refuses to start above
   80% of the temp disk's inodes used, clears the folders of killed runs, and fails if a run leaves anything in temp.
   In the Cowork VM, run the full suite only through it: the VM's shell time limit kills long runs, and a killed
   run's folder stays until the next run sweeps it. A full or `--changed` run is CI's job:
   off CI, `test-run.mjs` refuses one unless the run passes `--owner-yes`; `--map` and `--changed --pick` are exempt.
4. Merge and retire before the bump. A new rule goes in as a trial (`TRIALS.md`) unless the owner promotes it.
   `node scripts/kit.mjs bump minor "<what changed>"` raises `VERSION` and adds a `CHANGELOG.md` entry.
5. Commit, then push on the owner's yes. Other projects pull it with `install project`.

Run a fold-back at the end of any session that changed the standards, and at the end of every project.

The diagrams on this page are generated, never hand-edited. After changing `scripts/build-readme-visuals.mjs`, run
`node scripts/build-readme-visuals.mjs --out docs/visuals` and commit the SVGs with
`docs/visuals/readme-visuals-manifest.json`; the coherence audit faults any copy or hash that drifts.

The full map of how a rule travels, with the three places a rule can live and the skills by situation:
[docs/rule-flow.html](docs/rule-flow.html).

## Privacy

The owner's profile is not in the repository: install reads `~/.claude/kit-owner-profile.md` from the owner's own
Claude folder. `kit.config.json` holds the kit settings; the only personal detail in it is the owner's first name.
Git history before 1.44.0 still holds the old profile file.

</details>
