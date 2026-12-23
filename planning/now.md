## Now

_The hot surface — loaded at session start alongside `active-epic.md` and the tracker digest. Keep it small. Caps: Current Focus ≤ 3, Quick Wins ≤ 5, Untriaged ≤ 10._

---

### 🚨 Production Issues

_Active bugs observed in production. Fix before new features. Cleared issues are removed once released — see git history + the GitHub release notes._

_Recently resolved items move to the GitHub release notes at ship time — this section stays empty between incidents (history: git + releases)._

- **Runtime-unverified fixes and parked incidents live as `Deferred` tracker tasks** — each carries its watch signal plus a minted review date (`after:2027-03-15` per TASK-1780; close on the observation, re-look on the date): TASK-937 (#2399 vision refusal advance, shipped beta.223; closes on a qwen call after an auto-router `content_policy` advance) · TASK-952 (#2253 single-job restart recovery) · TASK-953 (#2155 guest floor hop-1 promotion) · TASK-954 (PARKED reply-ping toggle; branch `fix/reply-ping-gate` stays, never merge on the code read) · TASK-955 (#2220 GLM catalog-veto rescue) · TASK-956 (the 2026-07-12 Postgres lock-timeout window; probe DURING the next one). (TASK-1522 closed + archived 12-14 on the owner ruling.)

---

### 🚢 Next Release — 3.1.0 (theme: one switch per character, one older-replies setting)

_3.0.0 shipped 2026-12-22 18:27 UTC (PR 3023, `72decbe0e`; one additive migration, applied before the merge). 3.0.0 is the first stable release: new features bump the middle number, fixes the last, and the first changes only when something people use breaks, with Lila's yes._

- **In (18 PRs, #3026 to #3043; `pnpm ops release:range`)**: `TASK-1849`, one older-replies setting (PR 3026) · `TASK-1763` slice 4, the per-character memory switches page and the bot-wide recap switch, off by default (PRs 3027, 3029, 3030, 3041) · privacy mode: decided when the message arrives, stored on every row, kept by rerolls, strictest one for shared replies (`TASK-1835` slices A to B2b, PRs 3035, 3038, 3040, 3042), and one rule for every store (`TASK-1836` first part, PR 3043) · `TASK-1800` slice A, a reply deleted in Discord is forgotten (PR 3028) · `TASK-1158` first slice, member joins (PR 3037) · reroll billing, ElevenLabs duplicates, failure ids (PRs 3031, 3032, 3036) · `TASK-1467`, the card store moved to `backlog/` (PRs 3033, 3034; it puts the release diff over GitHub's 300-file limit) · smaller rules at session start (PR 3039).
- **Waiting on**: nothing. Lila approved preparing the cut on 2026-12-23; `develop` is frozen until it ships. The merge into `main` needs her separate yes.
- **Moved to the next train**: `TASK-1861` (reroll order for pending memories) · `TASK-1863` · `TASK-1760` release 2.
- **Explicitly NOT in**: `TASK-1356` (BYOK rotation redesign: design first, security-critical) · `TASK-1347`/`1174` (design- or ops-sized) · recap on for everyone, which waits for the voice test (`TASK-1848`; Lila, 2026-12-22).
- **Own `main`-cut PR, not this train**: `TASK-1862` (review-workflow port; its hand merge needs Lila's yes).
- **Owner decisions**: `TASK-1782`, `TASK-1788`.
- **Deploy notes**: The admin `sameChannelRenderMode` is `summarized` in dev and prod (re-read 2026-12-23), as the release needs: 18 characters and 2 per-user overrides that drop their own cross-channel replies today start following it (`TASK-1849`). After the deploy, read one of those characters' cross-channel block in a prod trace, and check in the same trace whether one stored summary shows up in several prompt blocks (PR 3026 review, last low). While services swap, an old bot-client may fail to parse one memory-promotion report from the new gateway; it only affects the owner-channel message and the next six-hourly run repeats it. No migration in this release. A job queued by an old gateway during the swap carries no privacy mode, so that one reply gets no recap and no cross-channel history (PR 3043, intended). When `main` holds commits `develop` lacks (a `main`-cut workflow change), GitHub may refuse the release merge ("can't be rebased"). For 3.0.0 it still refused after `develop` was rebased onto `main` (cause not established); `git push origin develop:main` as a fast-forward worked and marked the PR merged. The prod migration, the merge or push to `main`, and any force-push each need their own yes.
- **Cut when**: now; both backstops fired (17 runtime PRs, over 2,400 files). The merge needs Lila's explicit yes.
- **After (`vNext+1` sketch)**: `TASK-1870`, remove shapes.inc import and export (Lila asked 2026-12-23; built alongside the open highs, ships after 3.1.0) · privacy-mode updates · 12-06 triage queue (`TASK-1694..1696`, `1698..1700`, owner tasks `1704`/`1705`) · `TASK-1644` Fable waves PR-7..10 (`2026-12-20 → 2027-01-03`) · `TASK-880` watch on the next z.ai timeout.

### 🎯 Current Focus (max 3)

**🧹 `[LIFT]` Platform-Portable UX enforcement — `doc-14` reopened (owner 12-03, via Deck)** — "a thorn in my side… little inconsistencies in random places": enforcement FIRST alongside stability (her AUQ pick). NOW: the ESLint/ratchet extension runs as the **Tzurot B theme** (**TASK-1643**; `commands:audit` already covers the command-grammar slice — extend, don't duplicate). The waves PR-7/8/9-10 land **2026-12-20 → 2027-01-03** on the two banked Fable resets (**TASK-1644**; PR-6a/6b shipped 09-24, so it starts at PR-7). Detail: `active-epic.md` § ACTIVE THEME.

**🛰️ `[FEAT]` Transport Parity — Tzurot outside Discord (`doc-109`, the local design lane since 2026-09-30)** — Tzurot-side units: TASK-1137 joint boot (boot-b up; the interactive TR exercise is pending) → the conformance surface (TASK-1145 shipped). **Machloket e2e (`doc-114`, promoted 2026-11-01): next up after TASK-1331 and TASK-1332..1335.** First unit: send/receive, gateway events and slash commands against a throwaway server from the Machloket server's own e2e harness, run locally; mismatches route as findings. The fork itself (`doc-83`, Machloket Server) is another session's board. Detail: `active-epic.md` § ACTIVE THEME.

**🛰️ `[FEAT]` Agentic Scaffolding — Next-Gen AI Capabilities (`doc-11`, SLOTTED 2026-12-03 by owner call via Deck management)** — the main feature slot's pick (empty since doc-14's 10-12 demotion). **Starts now — the beta.256 cut happened 2026-12-05; drain stays background.** (The seyag 0.3.266 hook port, the original first condition, was ruled out 12-03 — plugin at 0.3.267 already covers the Deck, repo copies inert on the cloud VM; disposition in #2880's body.) **December goal (owner, goals session 12-03): STABILITY FIRST** — production-affecting bugs and reliability work outrank doc-11 phase-1 when they compete; the epic need not ship anything in December. First step when it starts: re-read `doc-11` + the accepted artifact (`docs/proposals/backlog/agentic-scaffolding.md`, boulder #4) against TODAY's code — the design predates the current ai-worker pipeline, so verify premises against the code, not the doc — then write the phase-1 plan (artifact §5). v1 tools: recall_memories → web_search → generate_image; agentic features block image/video/web tools until the loop exists.

**🐛 `[FIX]` Character voice drift — `doc-97` / `doc-8` rollout (owner-run since 2026-09-24)** — every build slice is on main behind switches; the owner runs the flips per character in `CURRENT.md`. Agent-side remainder: none (TASK-1039 closed 2026-11-24: N reset to 10 at the user level, slice 2 ruled out). Evidence and the measured drift curve: `doc-97`.

**🧹 `[LIFT]` Follow-Up Pool Drain — standing background** — tracker `doc-7`: the outflow campaign over the open task pool. Opening surfaces: `pnpm tracker task list -s "To Do" -l size:S --priority high --plain` (then medium), the digest's oldest-20, and doc-7's Phase-1 domain batches (~13 clusters + scattered singletons, counts in the doc). Boundary reminder: **rule-outs are owner-gated, fail-closed** — the agent ships work and verifies-obsolete by grep; merit-removals surface to the owner (06-backlog § Ruling an item out). Substrate migration COMPLETE (#1822 import · #1823 flip · labeling pass · #1825 themes/ideas→docs); design record: [`docs/proposals/backlog/backlog-substrate.md`](../docs/proposals/backlog/backlog-substrate.md).
### ⚡ Quick Wins (max 5)

_Small tasks that can be done between major features. Good for momentum._

### 📥 Untriaged (max 10)

_New items land here for same-session capture. Route each to its home — a tracker task (`pnpm tracker task create`, terse one-liner), a tracker idea doc (`pnpm tracker doc create`, speculative feature), a theme doc + `cold/queue.md` bullet (multi-phase epic), or Current Focus / Quick Wins — when you get to it. An empty Untriaged is the goal._

### 📌 Standing notes

_Permanent facts a session needs to recognise, not work items._

- **Permanent bot branch `usage-meter`** (#2820): the plan usage reading that `.claude/hooks/cloud-gate.sh` reads on cloud VMs. The owner's machine publishes it (deck-platform `bin/usage-publish`), appending a commit per changed reading plus a heartbeat (about 72 a day). The owner's ruling also calls for weekly pruning; that isn't built yet and is tracked in deck-platform TASK-383. It is public by the owner's ruling (2026-11-25): usage %, reset times and the verdict only. Never merge, rebase or delete it: without it, every cloud session refuses work.
- **Every cloud session refuses work?** Read its `cloud-guard:` line: a `deny:` one quotes the gate's `cloud-gate:` verdict, and any other names the guard's own failure (a timeout, the state dir, a missing guard). "no usage reading (git fetch … failed)" means the VM could not fetch `usage-meter`. A cloud VM did fetch it on 2026-11-26 (git 2.43.0, `cloud-gate: go`), so a failure means the proxy or the branch changed. A stale or stop reading means the owner's publisher or plan, not this repo. No setting turns the gate off: recover by reverting the cloud-guard entries (SessionStart, UserPromptSubmit and the `"*"` PreToolUse block) in `.claude/settings.json` from the owner's machine, since a refused cloud session will not do it.

