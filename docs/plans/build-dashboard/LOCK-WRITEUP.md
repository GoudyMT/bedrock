# Build Dashboard: locked pages and write-up (11-29, v96)

Canvas: https://claude.ai/artifact/3r2M3XFRmfGS9Lt7cf1aTM (page "final"). Reference screenshots (`v95`): [`screenshots/`](screenshots/). Measure-by-measure breakdown (`v96`): [`measures/`](measures/) and [`GAPS.md`](GAPS.md). Launch UX: [`LAUNCH-AND-UX-SPEC.md`](LAUNCH-AND-UX-SPEC.md). Builder trap guide: [`BUILDER-CONFUSION-GUIDE.md`](BUILDER-CONFUSION-GUIDE.md).

## What is locked

| # | Page | Reference Image (`v95`) | Canvas `v96` Patch | State |
|---|---|---|---|---|
| 1 | Build (home) | [`Final2-1-Home.png`](screenshots/Final2-1-Home.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-1-homedchtml) | Approved; header renamed to `Build Dashboard` |
| 1b | Build, nothing waiting on you | [`Final2-1b-Home-empty.png`](screenshots/Final2-1b-Home-empty.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-1b-home-emptydchtml) | Keep-size picked by the owner; `reviewer-1` subtitle synced in `v96` |
| 2 | Sweep | [`Final2-2-Sweep.png`](screenshots/Final2-2-Sweep.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-2-sweepdchtml) | Approved; `s2-tester` idle time & agent standing-by count synced in `v96` |
| 3 | CI and gate | [`Final2-3-CI.png`](screenshots/Final2-3-CI.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-3-cidchtml) | Approved; `v13` gate & dual envelopes live; CI log filter chips updated in `v96` |
| 4 | Release | [`Final2-4-Release.png`](screenshots/Final2-4-Release.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-4-releasedchtml) | Approved; step 6 parts kit-only; Release log filter chips updated in `v96` |
| 5 | Drift | [`Final2-7-Drift.png`](screenshots/Final2-7-Drift.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-7-driftdchtml) | Locked by the owner; `v96` reconciles mid-build rates, `19 events`, and `v2.1` boundaries |
| 6 | Scorecard | [`Final2-8-Scorecard.png`](screenshots/Final2-8-Scorecard.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-8-scorecarddchtml) | Approved; `v96` reconciles `2 + 2 = 4`, Sonnet roles, rates, and live log rows |
| - | The four cards, clicked open | [`Final2-5-Cards.png`](screenshots/Final2-5-Cards.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-5-cardsdchtml) | Approved; `Time` math fixed (`v95`), footers normalized to `from kit-events.jsonl` (`v96`) |
| - | The four health pills, clicked open | [`Final2-6-Pills.png`](screenshots/Final2-6-Pills.png) | [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md#final2-6-pillsdchtml) | Approved (`2 of 5` Build slots, unified times, `Asks the rules required: 2 of 3`) |

## How Build Dashboard opens

See [`LAUNCH-AND-UX-SPEC.md`](LAUNCH-AND-UX-SPEC.md) for the full contract:
- **User-facing name:** **`Build Dashboard`** everywhere in UI, preview titles, and notifications (`DASHBOARD_TITLE` constant in `user/kit-tools/board.mjs`), while keeping internal filenames and config keys (`board.mjs`, `kit.config.json` -> `board.*`, `tests/board.test.mjs`) unchanged.
- **Zero-search auto-start (`board.mjs ensure`):** Starts/reuses a single `127.0.0.1` server automatically on build kickoff (default port `4718`, falling back to a free port), tracked in `<git common>/kit-dashboard.json` and suppressed in CI/headless/test runs.
- **Automatic surfacing:** Inside T3 Code, lead opens it directly in the Preview pane (`preview_open`) + pins a 1-click **`Build Dashboard`** Project Script button. Outside T3 Code, opens the local browser safely via argument-list `execFileSync`. `/dashboard` (and `/dashboard lan` for explicit opt-in phone mode) re-focuses it anytime from chat.

## The format, page by page

- **Top half, the same on every page:** the header (`Build Dashboard`), then Needs you, then the four cards, the four health pills and the tabs.
  - **Header:** title (`Build Dashboard`), build name, freshness, PC load (local `127.0.0.1` desktop only; hidden on cloud/headless & `:4719` LAN), running state and sound.
  - **Needs you:** one numbered row per ask. Each row is either `"Answer here"` (asks the rules let the board answer, `cls: "RG"`) or `"Go to the PC"` (owner-proof asks, `cls: "O"`, pointing neutrally to `window "<name>"`). The box has a fixed `160 px` height: it fits 2 rows and scrolls if there are more, and when nothing is waiting it shows a grey check.
  - **Cards, in order:** Accuracy (`clean first pass`), Time (`elapsed vs plan`), Cost (`dollars first, tokens and cache % second`), Drift (`off-plan events, open`).
    - Each card shows its name, its change vs last build rate or vs plan, the big value and an 8-build sparkline.
    - All detail lives in the click card (click, or a 2 s pointer rest). Light blue marks the selected card, one card is open at a time, and a link appears only where a tab exists.
    - Footers cite **`from kit-events.jsonl`** (never a bare filename without `kit-`).
  - **Pills:** `Unplanned stops`, `Idle re-read waste`, `Busy shared slots` (`2 of 5` in Build; `E40` `0 of 1` sweep-only inside the click drawer), and `Asks the rules required` (`v2.0.0`; swaps to `Hands-off stretch` in `v2.1`).
  - **Tabs:** `Build`, `Sweep`, `CI and gate`, `Release`, then `Drift` and `Scorecard`.
    - Tabs carry stage state: a check when done, a dot while running, and unified time (`3h 07m`, `26m`, `1m 12s`).
    - The viewed tab is underlined.
- **Below the tabs:** one stage status bar (`50 px`), then three columns at fixed widths and heights. The left column is `270 px` of agent-style cards. The middle column is the stage's main panel. The right column is `330 px`: a `560 px` panel with the `408 px` event log below it. Panel headers stay put and only the list inside scrolls. Every page is `1508 px` tall and ends at the columns.
- **Model names:** shown exactly as the logs record them (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `gemini-4-argon`, `grok-4.7`), on every agent card and on the Scorecard model cards. `Claude`, `Gemini` and `Grok` appear only as group headers on Scorecard and as the spend split on the Cost card. `claude-fable-5-2` (`tier-4` advisory-only) shows `$0.00 - 0 calls` when uninvoked or its actual priced spend on invocations.
- **Context caps (`calibrated: false`):** workers `88K / 110K`, warm seats `120K / 150K`, lead `200K / 250K`, closeout reviewer `315K` ONLY (never drawn on lead, diagnoser, or step 6 window). All builders and searchers carry context meters.
- **Colours:** dark always. Gold means watch or over plan, red means needs you or stop, green means good or under plan, and blue means running. A status colour shows state, not outcome.
- **Early warning:** a gold `"Early warning"` pill naming an existing ruled warning rule (`file outside the plan`) and about `30 s` of glow on the card concerned, then a steady gold edge.
- **Kit-only parts & consumer view modes:** Consumer repos default to plain-English **`Simple` mode** (`board.viewMode: "auto"` -> `"simple"`; non-tech `Quality / Time / Spent / On Track` and `Building | Helpers | Updates`) with a pure client-side 1-click switch (**`Simple | Dev`** on Desktop top bar, **`View: Simple | Developer`** in Phone `gear` Settings) to **`Developer` mode** - the owner's full `v96` / `K390b` engineering dashboard minus ONLY Kit-only `Score gate` & `Step 6 / Release`. `PC load` (`CPU/GPU`) shows on local `127.0.0.1` desktop runs (Developer view only) and hides in `Simple` mode, on cloud/headless runs, and on `:4719` LAN. On a project's first build (`hasBaseline === false`), `Accuracy`/`Quality` & `Drift`/`On Track` deltas and sparklines (ONLY - never `Time` or `Cost`/`Spent`) show `"First build - no baseline history yet"` (`Developer`) / `"First build - no history yet"` (`Simple`). From [`UNIFIED-LOCK-SPEC.md`](UNIFIED-LOCK-SPEC.md), [`CONSUMER-AND-DAY1-SPEC.md`](CONSUMER-AND-DAY1-SPEC.md), and Build 6 `U4`.

## Final Pass Errata (v95 -> v96, all 9 nits resolved)

Because [`screenshots/`](screenshots/) holds the `v95` canvas PNGs before the final micro-pass, builders MUST apply these 9 errata from [`CLAUDE-CANVAS-PATCH.md`](CLAUDE-CANVAS-PATCH.md) directly into `user/kit-tools/board.mjs` (`v96`):

1. **Product rename (`Build Dashboard`):** Render **`Build Dashboard`** in the top header and `<title>` everywhere (`DASHBOARD_TITLE = 'Build Dashboard'`).
2. **Mid-build `vs last` normalization (`Drift` & `Scorecard`):** Mid-build columns on `Drift` (`Off plan`, `Plan changed`, `Put back on plan`) and `Scorecard` (`Repeats`) show per-unit rates (or `-`), NEVER raw counts against last build's finished totals; raw `vs last` unlocks only at closeout (`H3`).
3. **Stage-matched Event log filter chips (`CI` & `Release`):** `CI` uses `All | CI | Gate | Push | You`; `Release` uses `All | Release | Step 6 | Check | You` (not Sweep filter chips).
4. **`Drift cost` status bar metric (`Final2-7-Drift.png`):** No pipe exists unless the coordinator ratifies the `evRef` cost join in Build 6 `U4`; keep hidden or marked `"not wired"` until placed.
5. **Sweep agents & idle format (`Final2-2-Sweep.png`):** `s2-tester` idle timer renders **`1m 36s`**, and `Agents` header counts **`1 working, 1 standing by, 7 off`** (matching removal of the `v2.1` shared test reviewer).
6. **Card footers (`Final2-5-Cards.png`):** Cite **`from kit-events.jsonl`** on all event-backed cards (Time, Drift, Cost/Accuracy/Pills).
7. **`Drift` log count & `v2.1` copy cleanup (`Final2-7-Drift.png`):** Event log header shows **`19 events`** (matching `19 total`), `3h 05m Spin down` says `"e-builder drifted again after a nudge; spun down"`, and `On the list 6` reads `"in list"` instead of `v2.1` verification text.
8. **`Scorecard` Sweep catch math, Sonnet roles & live-only log rows (`Final2-8-Scorecard.png`):** `Where findings were caught -> Sweep` reads `Caught 4 | In the right place 2 | 2 should have been at review or check` (`2 + 2 = 4`); `claude-sonnet-5-5` role tag reads **`reviewers, CI fix, step 6`** (not `analyst`); and `Guards` / `Event log` emit only live facts mid-build (deferring FP/should-catch judgments to closeout).
9. **Empty Home `reviewer-1` subtitle (`Final2-1b-Home-empty.png`):** Once `I6 - U14` closes and Lane D resumes, `reviewer-1` updates to **`U8 tests; U14 test review running`**.

## Rules behind the choices (owner, 11-23 to 11-29)

- Priority is **Accuracy, then Time, then Cost**.
- Every number needs a script source. If a number is `"only nice to look at"`, it is cut.
- No number is shown twice on a page.
- Time tracks critical-chain speed: `Moving + Real build wait = Elapsed` (`2h 35m + 32m = 3h 07m`), with `Harmless lane wait` (`14m`) displayed outside wall-clock time. Over plan is gold, under plan is green.
- Human merge hold NEVER lifts automatically: `Clean-run streak 0 of 10` (`K392`) and `Sweep proven 4 of 5` (`K377`) are plain counts with zero auto-lift wording.
- High and security holds (`kit-gate`, `spawn-list`, `record-counts`, `clean-tree`) NEVER show `"Retire?"`.
- Drift shows bad, neutral and good side by side (`Off plan`, `Plan changed`, `Put back on plan`).
- No explanatory prose banners on the dashboard; concise reasons live in the click card's `"Why it matters"` line and these files.
- The Build Dashboard stays strictly on the Kit 2.0 packet: `v2.1` panels show `"not measured until v2.1"` or stay hidden until `v2.1`.

## How Build Dashboard stays live

- **Event log:** `board.mjs` (`Build 6`, `K389`) tails `<git common>/kit-events.jsonl` every `1 s` via incremental `lastByteOffset` bookmark (`< 0.5 ms`/tick).
- **Between events:** Time counters (stage clocks, CI bars, idle meters, `"waiting 4m 12s"`) tick in the browser every second from start timestamps and snap cleanly on the next event. Counts and dollars hold still until an event lands.
- **Closeout numbers:** Raw `vs last`, sparklines, streaks, `Guards` `False`/`Miss`, `shouldCatch`, and `shouldAsk` settle at closeout (`build-totals.mjs` / `hold-check --calibrate`).
- **GitHub (CI runs, checks, job steps, PR state):** Polled by `board.mjs` every `30 s` with `ETag` (Build 6 `U4`), reading `jobs[].started_at / completed_at` and `jobs[].steps[]` directly within that same poll for live CI/Tests envelopes.

## Pre-Build-6 Sign-Off Status (All Visual & Spec Items Locked)

1. **Coordinator placement on [`GAPS.md`](GAPS.md):** Ratified in [`COORDINATOR-PLACEMENT-PACKET.md`](COORDINATOR-PLACEMENT-PACKET.md) (closes all `85` `2.0` gaps across `B4 U2/U4/U5`, `B5 U2/U3`, `B6 U2/U3a/U4`, plus `K390b` `ask-answer` & `scrubBoardLan` contracts).
2. **Phone Watch Companion (`K390b`, Galaxy S26 `360 x 700 px` Stripe Pulse -> `<= 1023 px`):** **LOCKED BY THE OWNER (`2026-11-29`).** Pass 1 + Pass 2 cross-provider confirmed (`Claude Opus` + `Grok 4.7`), Stripe Pulse single-screen layout & security contract locked in [`PHONE-WATCH-SPEC.md`](PHONE-WATCH-SPEC.md) (`70 px` zero-jump Needs you, `gear` header gear, re-paired 8-metric vitals with focus-only charts, 3-way Clickable / PC-Locked / Read-Only cues, 4-stage pipeline, `Stage | Agents | Feed` bottom thumb dock), with locked interactive wireframe in [`wireframes/k390b-phone-watch.html`](wireframes/k390b-phone-watch.html).
3. **Consumer-Project, Two-Audience (`Simple` / `Developer`) & Day-1 Spec (Item #2):** **LOCKED BY THE OWNER (`2026-11-29`).** Pass 1-4 cross-provider confirmed (`Claude Opus 5.5` + `Grok 4.7`), full contract locked in [`CONSUMER-AND-DAY1-SPEC.md`](CONSUMER-AND-DAY1-SPEC.md) and [`wireframes/consumer-day1-states.html`](wireframes/consumer-day1-states.html) defining consumer plain-English **`Simple`** default (`board.viewMode: "auto"` -> `"simple"`) alongside client-side **`Developer`** toggle (the owner's full `v96`/`K390b` dashboard minus ONLY Kit-specific `Score Gate`, `Step 6`, and `Release`), `9 -> 7` Clean-run check (`#20-#26`), orthogonal `mergeState` vs `hasBaseline`, unspoofable `isKitRepo` + containment, and pre-auth DOM unmount before Build 6 `U4` sets `kit.config.json` `board.visualLockApproved = true` + `visualSpecRef = "docs/plans/build-dashboard/LOCK-WRITEUP.md"`.
