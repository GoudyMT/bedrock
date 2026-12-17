# PR Body Template

> Two standard PR-description formats. **Pick by stakes** (the SAME split as the Pre-PR Deep Sweep): **Standard** for a feature / sub-project / arc or any PR carrying design decisions or new behaviour; **Lean** for a chore / docs / config / dependency bump / one-line non-behavioural change. When unsure -> Standard. Never inflate a small PR to the large shape.
>
> **Always** (the PR body is outward-facing): ASCII only (`->`, straight quotes, ` - `; no unicode arrows or em dashes); **NO** AI / agent / tool references (describe any review BY DIMENSION, never by mechanism); **NO** links to gitignored vault docs (summarize the review inline; never link sweep reports, specs, ADRs or plans that are not in the public repo); reference only shipped public paths. Title: `type: subject`, at most 72 characters with the " (#n)" GitHub adds (the squash commit's subject on main); the H1 is `<Area>: <line>` ending in that subject. Audit the body before the PR command (no yes needed inside the push bound, rule:outward-acts). Full rule: the pr-body skill.
>
> Before drafting, read this template and the two latest merged PR bodies of the same size.

---

## Standard (large: a feature, sub-project or arc)

> **Detailed, not a wall.** For engineers, in plain speak: short active sentences, one idea per bullet. Never cut a detail to make the body shorter; move evidence into a fold (`<details>`). Changes read as a **before / after table**; the **Value Card** (from 1.58.0) keeps the BLUF, at most 3 rows, the `Proof:` line and the Lead Visual on screen, while `Design decisions`, `Verification` and `Review` go in `<details>` folds (`foldDetails: false` in the build record keeps them unfolded; the audit takes both); the file list and every gate result are left to GitHub's Files and Checks tabs. State the end result, not per-step tallies: keep a number only when it is the result or the reader acts on it (the pr-body skill). Ceilings: <!-- PROJECT ADAPTER A16: e.g. at most 1,550 words in all, 850 on screen, 240 characters per bullet --> `<total>` words, `<on screen>` on screen, `<chars>` per bullet. Audit: `<audit command> <body> "<title>"`.

```md
## <Area>: <one line of what this builds>

<1-2 lines: who gets what. Releases as vX.Y.Z.>

### Summary

| Where | Before | After |
|---|---|---|
| <screen or part> | <what a person met before> | <what they meet now> |

### Design decisions

- **<decision>:** <the why, one or two short sentences>.
- **Size budgets:** <old -> new for each raised limit, and what the raise rests on>.
- **Follow-ups recorded:** <one line>.

### Verification

- <the gate in one line: what ran and that it passed; the Checks tab shows each one>.
- <the production build used and attacked: engines and checks held>.
- <tests failed first; break-check result>.
- <the honest limit, e.g. a device class not verified>.

### Review

<Tier> review of `<commit the sweep covered>`.

| Dimension | Result |
|---|---|
| <each dimension the project lists in .kit/pr-body.json> | <clean, or what was found and how it was handled> |

- **High and critical findings:** <none, or one line each: what, and how it was handled - fixed here or
  accepted by the owner>. An unfixed security finding gets its severity and where it is tracked, never its detail.
- **Deferred:** <none, or each item and where it is tracked: a public issue, or "tracked privately" - never a
  link to a private file>.
- **Accepted risks:** <none, or each risk and why it is accepted>.
- **Secrets:** no secrets or account information in the diff.

Version alignment: YES. <one line>.
```

A row, fold or line that would say "not touched" or "not applicable" is left out: the project lists its review
dimensions in `.kit/pr-body.json` (adapter A16), and GitHub already shows the files and every check.

**Visuals (the Lead Visual):** in the default Value Card body it sits right under Summary, before the `Design decisions`,
`Verification` and `Review` folds (the audit reads Summary, Visuals, then those three); in an unfolded (`foldDetails: false`)
body it is an optional fifth section, after Review. Never metrics-only. A change a person can see
carries a standalone commit-pinned screenshot, `![Screenshot: <id>: alt](.../raw/<40-hex sha>/docs/visuals/<name>.png)`,
with no fake Before image and no metrics table; 2 or more images go in one gallery fold bound by `visuals.itemIds`
(at most 6). Fail-closed: 40-hex SHA, the repo's own origin, `.png` only, no `<img>` tag, no private data. A measured
change (tokens, the file sizes behind them, or a measured wait) uses the chart form: `node .claude/visuals.mjs <base> <head> --body <body.md>` writes it from `.kit/visuals.json`
(`--fold` writes it as a `Visuals:` fold after the review instead): the outcome sentence (dollars at the uncached
price, time waited, or window share), a chart, the table `| Metric | Before | After | Change | Limit | Source |`,
and one why line per row for you to fill. The audit recomputes every change and derived row, checks the outcome's
numbers against the rows, and refuses an open `<why>`. Other moved numbers stay in the Summary. A Lean body never
carries one.


---

## Lean v4 (chore / docs / small / non-behavioural)

> **A small body for every small PR.** Line 2 is the marker. Then a short brief, numbered sections, safety, the boundary, and a catch-up record. Ceilings: <!-- PROJECT ADAPTER A16: e.g. at most 350 words and 110 characters a line --> `<words>` words, `<chars>` a line. Audit: `<lean audit command> <body> "<title>"`.

```md
## <Area>: <one line of what changed>
<!-- pr-body:lean-v4 -->

<1-2 sentence brief.>

### 1. <section>
What: <what changed>.
Why: <why>.
Before: <what a person met before>.
After: <what a person meets now>.

### Safety checks and rollback
<No user-facing change, or the one-step revert.>

**End Human Review**
---
**Start Agent Review**

<details>
<summary>Catch-up record</summary>

- <Fix tier or Sweep exempt>: privacy, supply chain, legal, code security, and secrets or account information are clean.

</details>
```
