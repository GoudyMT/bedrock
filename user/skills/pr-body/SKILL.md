---
name: pr-body
description: Write a pull request body in the project's Standard or Lean format, audit it before the PR command, and give it to the owner after. Use whenever a pull request is about to be opened or its body edited, or the owner asks for a PR body or PR description. Serves rule:post-merge-check.
---

# PR Body

Serves rule:post-merge-check. The project's adapter row A16 sets the ceilings and the audit commands; the project's
template and audit scripts win over anything here.

## Steps

1. **Read the sources first** (rule:post-merge-check, "Every outward piece starts from its format"): the project's
   `_Templates/_PR Body Template.md` and the examples below. Never copy a legacy Value Card from prior merged PRs:
   generate Dual Card v4 via `node scripts/build-record.mjs pr` (or Lean v4 for chores and docs).
2. **Pick the format by stakes:** Standard for a feature, sub-project or any PR with design decisions or new
   behaviour; Lean for a chore, docs, config, a bump or a one-line change that does not change behaviour. When
   unsure, Standard.
3. **Draft** from the template, following the rule below. The Review section carries the sweep's summary from
   its report: the commit it covered, the result per dimension, each high or critical finding and how it was
   handled, deferred items with where they are tracked, accepted risks, and the verdict. Never link the report
   or any private file; an unfixed security finding gets its severity and tracker, never its detail.
   **Measured tokens, the file sizes behind them, or a measured wait moved:** run
   `node .claude/visuals.mjs <base> <head> --body <body.md>` (`--fold` while the audits in force predate the
   section). It reads `.kit/visuals.json` (its shape is in the script's header: each metric names its impact, cost,
   time or room, and a typed number the two commits it was measured at), keeps what moved, writes the section with
   the outcome first, and leaves one `<why>` per row: replace each with what moved it and why. Commit the chart it
   draws and run it again to link the image. Nothing moved: no section. Never tallies; a Lean body puts its number
   in the gate line.
4. **Audit:** `node .claude/pr-body-audit.mjs <body.md> "<title>" [<PR number>]` (Lean: `.claude/pr-body-audit-lean.mjs`); with no number it keeps 8 characters for the " (#n)" suffix.
   Fix every failure; then reread for flow.
5. **Open and hand off:** a PR from a feature branch opens with no yes (rule:outward-acts); then give the owner the
   PR link, the audit result and the sources you read. Editing a merged PR's body or a release is still the owner's.
6. **Report CI unasked:** after each push to the PR, start `node .claude/ci-wait.mjs <pushed commit>` in the
   background and pass each line it prints on to the owner as it comes: one line as each run ends, green or red,
   one once a run passes ten minutes, and the result.
   CI batch fixes: on red, wait for the full matrix, root-cause failures one by one, verify locally, push once.

## The rule

Formats in `_Templates/_PR Body Template.md`: **Standard** for features, design decisions and new behaviour; **Lean** for chores, docs, config, bumps and one-line non-behavioural changes.

**How: the pr-body skill** (steps, two examples, the audit run).

- **Single-source card (Choice C, rule:post-merge-check):** the PR card is the source the release notes and CHANGELOG reuse word for word, adding no claim. It is a BLUF (the framing lines before the Summary), at most 3 before / after rows, one line starting `Proof:` that names what a reader can check, and everything else in `<details>` folds. The project's template and audit still set the sections.
- **Hard rules (outward-facing):** ASCII; no AI / agent / tool references (reviews described BY DIMENSION + verdict); no links to gitignored vault docs; title `type: subject` (squash subject + " (#n)" <= 72, CI checks), H1 `<Area>: <line>` ending in it.
- **Lean v4 (from 2.3.2):** line 2 is exactly `<!-- pr-body:lean-v4 -->`, then a short brief, `### 1.` to `### N.` each with `What:`, `Why:`, `Before:` and `After:`, `### Safety checks and rollback`, the End/Start boundary, and a Catch-up record that names the tier and the five review dimensions (`privacy`, `supply chain`, `legal`, `code security`, `secrets or account information`). No `### Summary`, `### Visuals`, `**Changes**`, `**Gates**` or `**Notes** - `. ASCII, 110 characters a line, 350 words. A body with `### Summary` or `### Visuals` is Standard.
- **Summary, not tallies:** outward summaries state the end result, and each thing once. No per-step tallies (size raises, finding, test or mutant counts); keep a number only if it is the result or the reader acts on it. Test each line: who reads it, and why care? Detail stays in the sweep report and plan. Why: tallies bury the result.
- **Standard:** before / after table; decisions and review result on screen; review rows are the project's (A16), files and gates left to GitHub; word and bullet ceilings; plain speak.
- **Value Card (default from 1.58.0):** on screen: the BLUF, at most 3 before / after rows, the `Proof:` line and the Lead Visual under the Summary. `Design decisions`, `Verification` and `Review` sit in `<details>` folds (a record sets `foldDetails: false` to opt out and keep them unfolded); the audit accepts both shapes. A record item may add `rollback` and `humanCheck` for the Ops ledger (risk / rollback row, human-check scorecard).
- **Dual card, PR Body v4 (default from 2.1.0):** a record with `buildTitle` and `card` writes the H1 `## <Title> (v<ver>)`, then the card's two-sentence brief (no "Why it matters:" label), then `### Visuals`: each commit-pinned picture under its own `What to look at:` line, and optional barless metric lines. A `measured` metric with finite numbers shows `<before> to <after>` with its signed delta, direction (`up`/`down`), and receipt; a modeled or code number states its basis; no ASCII bars, no flat (`before === after`) rows, no recall pass scores inside `card.metrics`, and no Mermaid. Then `### 1.` to `### N.`, one per card area, each with `What:`, `Why:`, `Before:` and `After:`, and `### Safety checks and rollback` (findings, tests, upgrade and the one-step revert, known limits).
  - **The boundary**, exactly three lines: `**End Human Review**`, `---`, `**Start Agent Review**`. The word audit exempts only that last exact line.
  - **After it,** the Standard sections whole in one `<details>` fold, `<summary>Catch-up record</summary>`, for the next reader who picks the work up. `cardFormat: "value"` in the record rolls back to the Value Card.
- **Visuals:** `### Visuals` holds the Lead Visual and is never metrics-only. Two kinds, both commit-pinned under `docs/visuals/`:
  - **Standalone UI screenshot:** `![Screenshot: <id>: alt](https://github.com/<owner>/<repo>/raw/<40-hex sha>/docs/visuals/<name>.png)`. It needs no fake Before image and no metrics table. Use it when a person can see the change.
  - **Measured chart:** when measured tokens, the file sizes behind them, or a measured wait moved, `.claude/visuals.mjs` writes the outcome first (dollars at the uncached price, time waited or window share), the chart, the before / after table, one why line per row, from `.kit/visuals.json` (`--fold` while the audits in force predate it). A typed number names the two commits it was measured at; other moved numbers stay in the Summary; never tallies.
  - **Gallery (Value Card only):** in a legacy Value Card, 2 or more images sit in a fold and `visuals.itemIds` binds each to a record item; in a Dual Card body, `### Visuals` always stays open, never folded.
  - **Bespoke visuals (from 2.4.1):** a release PR shows 2 to 6 pictures drawn for that change (for example a walkthrough of how the change works and a three-way comparison of before, after and an ordinary setup). A re-worded copy of an earlier picture, two pictures of one layout, and a row of equal boxes with no connectors are refused (the audit compares shapes, not words; KPI tiles over a drawn chart pass). Releases up to 2.4.0 keep their older rule.
  - **Flowers First / Dirt & Grass Below (from 2.4.1):** lead the main visual and top metrics with what a person gets (faster, cheaper, safer, easier); never drop supporting plumbing (test counts, allowlists, caps, files changed), keeping them below the headline metrics under `**Supporting metrics:**` (`card.supportingMetrics`) or `### Supporting changes`. A build whose title names the plumbing (or that sets `plumbingIsHeadline: true`) may lead with it. Warn-only while it soaks (10 runs, no agent-writable rollback latch); releases up to 2.4.0 are not read.
  - **Fail-closed bans:** a 40-hex commit SHA, the repo's own origin, `.png` only for a UI screenshot (Screenshot, Before, After) and `.png` or `.svg` for a chart or an optical-lens figure, no `<img>` tag, no private data, at most 6 images.
  Why: a visual a reader can check is the claim; a number with no effect named cannot be weighed.
- **PR Optical Lens (standard for recall, wall-clock, model-downshift, and concurrency PRs):** triggered by compound terms (`recall gate`, `recall wall-clock`, `model downshift`, `shadow concurrency`, `optical lens`) or `<!-- optical-lens: required -->` for novel phrasing. Use a commit-pinned `.svg` or `.png` (a pure-ASCII `.svg` is preferred) + Markdown tables on GitHub (never Mermaid, in a backtick or tilde fence, or HTML/JS); use `html_render` only in T3 chat. Tag every tier and metric with `[CP]` (measured) or `[A]` (modeled/projected; unverified `C>=8` tiers must carry `[A]`, never `[CP]`). Keep internal IDs below `**End Human Review**` and use tier labels on GitHub. The lens checks run in shadow mode by default (they report and write a shadow row; `--optical-lens-enforce` makes them fail the audit). The owner rolls the lens back locally with `{"rollback": true}` in `optical-lens-rollback.json` inside the git common folder (`git rev-parse --git-common-dir`); a body, a pull request and CI can never switch it off, and a linked, oversize or corrupt latch keeps the lens on and fails the audit.
- **Never inflate a small PR.** The audit runs with every body and cannot see content drift: a budget raise states the final old -> new and its basis; a proof gate claims only what ran. After a trim, reread for flow. <!-- PROJECT ADAPTER A16 -->

**Every outward piece starts from its format:** a PR body, release notes, doc, README or post starts from its template, its rule and the two latest pieces of its kind, and runs its audit; the hand-off names the sources. Prose the owner publishes as themselves avoids AI tells: dash-free (no em dash, no double hyphen), no neat triads or stock phrases. Probes too. Where the guard is installed and enforcing, it holds PR text that fails the audit or name check; a gate in shadow mode reports and holds nothing. Why: writing from memory drifts.

## Examples

- [examples/standard.md](examples/standard.md) - a Standard body for a feature PR.
- [examples/lean.md](examples/lean.md) - a Lean body for a small PR.

Both are adapted from real PRs, with the product, names and numbers replaced. Match their conventions, not
their content.
