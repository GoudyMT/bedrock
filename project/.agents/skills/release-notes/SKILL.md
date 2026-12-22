---
name: release-notes
description: Draft the release notes that follow a merge that changes what users get, sized by semver, audited claim by claim, and published only on the owner's yes. Use after a user-facing merge, when the owner asks for a release, a changelog entry or release notes, or before creating a git tag for a release. Serves rule:post-merge-check.
---

# Release Notes

Serves rule:post-merge-check. The project's adapter row A17 names its release kinds and audit; the project's own
release format wins over anything here.

## Steps

1. **Run the Post-Merge Check first** (rule:post-merge-check); a release follows a live system that answers.
2. **Read the sources** (rule:post-merge-check, "Every outward piece starts from its format"): the latest release of the
   same kind (`gh release list --limit 6`, then `gh release view <tag>`), the merged PR bodies it covers, and
   the examples below.
3. **Size the version** by semver against the version plan, and say why.
4. **Draft** from the rule below, then audit: `node <this skill's folder>/audit.mjs <notes.md> <version>`,
   and audit each claim to the file, test or measurement that proves it. The changelog entry follows
   `_Templates/_Changelog Entry Template.md`: grouped one-line changes, the detail left in the PR body.
   A merged PR with a Visuals section gives the notes the same one, after the known limits: run
   `node .claude/visuals.mjs <base tag> <tag> --body <notes.md> --level ##` (the section goes last; add
   `--before "<heading line>"` only when a later heading must stay below it), or copy the PR's section under
   `## Visuals`; keep its why lines, and the audit checks it.
5. **Hand off** the draft, its audit result and the sources to the owner. Create the tag and publish only on
   the owner's explicit go (rule:outward-acts); after publishing, read the live body back and diff it.
6. **Check every step:** `node .claude/release-check.mjs <tag> --pr <n>` until it prints RELEASE COMPLETE (the
   closeout skill gives the kit's own form). It reads the merge, main CI, the tag, the published notes (and runs this
   audit on them) and the state check. A qualifying patch logs `SKIP (minor-patch-policy)` and that step passes
   without published notes or the notes audit. A release is not called done in this session or any other while a
   step is MISSING. The kit drafts its own notes from its build record with `node scripts/build-record.mjs notes` first.

## The rule

**After every merge that changes what users get, a release follows** the Post-Merge Check.
**How: the release-notes skill** (steps, two examples, the audit).
- **Single-source card (Choice C, rule:post-merge-check):** reuse the merged PR card's strings (its BLUF, before / after rows and `Proof:` line) and add no new claim. A release whose change a user can SEE leads with the **Lead Visual value card**: one on-screen visual bound to a record item, a headline of <= 110 characters and its `Proof:` line.
- **Match the latest release of the same kind** (feature vs quality) - read it first. <!-- PROJECT ADAPTER A17 -->
- **Visuals:** a release whose PR carried a Visuals section carries it too, as `## Visuals` after the known limits; the audit checks it. A standalone UI screenshot passes with no fake Before image and no metrics table: `![Screenshot: <id>: alt](.../raw/<40-hex sha>/docs/visuals/<name>.png)`, with at most 6 images. In a Dual Card PR body, `### Visuals` always stays open, never folded; in a legacy Value Card PR body, 2 or more images sit in one gallery `<details>` fold whose summary starts `Visuals:`; in a release, `## Visuals` stays open. Fail-closed: 40-hex SHA, the repo's own origin, `.png` only for a UI screenshot (Screenshot, Before, After) and `.png` or `.svg` for a chart, no `<img>` tag, no private data.
- **Bespoke visuals (from 2.4.1):** a release carries 2 to 6 pictures drawn for that release, for example a walkthrough of how the change works and a three-way view of before, after and what an ordinary setup gets. A copy of the last picture with new words, two pictures of one layout, and a row of equal boxes with no arrows are refused (the audit compares each picture's shapes, not its words; a strip of figure tiles over a drawn chart is fine). Releases up to 2.4.0 keep their older rule.
- **Flowers First / Dirt & Grass Below (from 2.4.1):** the headline, the first change and the Visuals caption name what a person gets (faster, cheaper, safer, easier); counters and plumbing (test counts, allowlists, caps, files changed) are kept, not dropped, as plain lines under `### Supporting changes` inside `## What's new`, below the changes people notice. A build whose title is about the plumbing may lead with it. The audit warns on a plumbing lead while it soaks (10 runs, then the owner decides); it fails nothing yet. Releases up to 2.4.0 are not read.
- **Default card (from 1.58.0):** the build record renders the Value Card by default (BLUF, <= 3 before / after rows, `Proof:` line, Lead Visual on screen; `Design decisions`, `Verification` and `Review` in `<details>` folds); `foldDetails: false` opts out. Items may carry `rollback` and `humanCheck`; `visuals.itemIds` binds the gallery to items.
- **Release Notes v2 (from 2.1.0):** a record's `buildTitle` heads the notes `# <Brand>: <Title> (v<ver>)` and the CHANGELOG entry `## <ver> - <Title> (<date>)`. A `buildTitle` is 2 to 4 ASCII words within 32 characters, never `B<N>` or `Build <N>`; its slug (`&` -> `and`) names the work. The `brand` comes from `release.brand`, then the record's `brand`, then `brand` in `kit.config.json`, then the kit's own repos; never from the PR title, and none found stops the draft. The body: the headline, an unfolded `## Visuals` whose caption comes before its picture, `## What's new`, `## Upgrading & safety`, and a footer of one link; 120 to 170 words. The audit checks each.
- **Lead with this release's value**, not the last post's pattern; describe the change from the last release, not unshipped mid-branch states; check every date.
- **Semver:** patch = fixes; minor = new user-facing features; major = breaking; state the reasoning against the version plan (roadmap labels are names, not tags); ask when a run's mix is unclear. One release may cover two same-day merges. From 2.3.2, a patch of only fixed and changed items skips the GitHub notes (`SKIP (minor-patch-policy)`) only when `releaseNotes` is not true, `majorImpact` and `breaking` are unset, no breaking commit is in range, and `--release-notes` was not passed; the changelog, tag, build record and cutover.json stay. `releaseNotes: true`, `majorImpact`, `breaking`, `--release-notes`, a breaking commit, or any item kind other than fixed or changed still publishes notes.
- **Public prose:** plain words - what a user gets, honest limits beside the claims they limit; no tests, tooling, bumps, AI references or vault links (summary, not tallies); each claim audited to the file, test or measurement proving it (a "used to" claim names only states a person could reach; a third-party app claim needs a measurement per app).
- **The owner publishes or approves each publish;** Claude drafts and publishes only on an explicit go. A post accompanies a feature release only, when the owner says so.
- **The work PR carries the version bump** - never a bump-only PR; with several PRs the last to merge carries it; the bump is on the branch before the PR opens; the PR-body audits check it (shipped paths in `.kit/version-bump.json`).
- **Tag the full SHA CI tested,** never a branch or short SHA. An existing tag: compare its body with the audited draft. After publishing, audit the live body: `merge-gate.mjs live release <tag>` (its command is in the start-up line "Kit tools this session"; a PR body: `live pr <n>`).

Why: a release is a public claim, drafted from format and code and published only by the owner.

## The audit

`audit.mjs` checks what a script can see: ASCII only, dash-free (no em dash, no double hyphen outside code), no AI or tool
words, no links into gitignored notes, no tooling or test tallies, and that the version given matches the
`version` in `package.json` when one exists. It cannot check that a claim is true; that audit is yours.

## Examples

- [examples/feature.md](examples/feature.md) - a feature release (minor).
- [examples/quality.md](examples/quality.md) - a quality release (patch).

Both are adapted from real releases, with the product, names and numbers replaced.
