## Now

_The hot surface — loaded at session start alongside `active-epic.md` and the tracker digest. Keep it small. Caps: Current Focus ≤ 3, Quick Wins ≤ 5, Untriaged ≤ 10._

---

### 🚨 Production Issues

_Active bugs observed in production. Fix before new features. Cleared issues are removed once released — see git history + the GitHub release notes._

_Recently resolved items move to the GitHub release notes at ship time — this section stays empty between incidents (history: git + releases)._

- **Runtime-unverified fixes and parked incidents live as `Deferred` tracker tasks** — each carries its watch signal plus a minted review date (`after:2027-03-15` per TASK-1780; close on the observation, re-look on the date): TASK-937 (#2399 vision refusal advance, shipped beta.223; closes on a qwen call after an auto-router `content_policy` advance) · TASK-952 (#2253 single-job restart recovery) · TASK-953 (#2155 guest floor hop-1 promotion) · TASK-954 (PARKED reply-ping toggle; branch `fix/reply-ping-gate` stays, never merge on the code read) · TASK-955 (#2220 GLM catalog-veto rescue) · TASK-956 (the 2026-07-12 Postgres lock-timeout window; probe DURING the next one). (TASK-1522 closed + archived 12-14 on the owner ruling.)

---

### 🚢 Next Release — after 3.6.0 (theme: privacy and limits, plus the data repairs)

_3.6.0 merged to `main` 2026-12-28 01:48 UTC (PR 3150; no migration). New features bump the middle number, fixes the last, and the first changes only when something people use breaks, with Lila's yes._

- **In already**: `TASK-2002`, a dropped provider connection delays a fact extraction instead of skipping it (PR 3151) · `TASK-1976`, deleting a message also clears quotes of it when the bot never stored the message itself (PR 3152) · `TASK-1975`, quotes from other channels stay out of stored memory (PR 3155) · `TASK-1987`, no account for people who are only nearby (PR 3157) · `TASK-1977`, characters get only the name and pronouns of people who are nearby (PR 3159) · `TASK-1823`, a replaced or removed voice sample takes effect on the next reply (PR 3163) · `TASK-2010` part B, stored voice copies are deleted with the voice or character (PR 3167); part D, the bot-made provider voices are deleted with the account (PR 3169) · `TASK-1969`, the privacy policy covers people nearby, forgotten memories and blocks (PR 3168) · `TASK-2016`, production ai-worker alerts the owner when `FORGOTTEN_MEMORY_ERASE_ENABLED` is off (PR 3181) · `TASK-1980`, live Discord message edits update history, memories, facts, and recaps when they happen (PR 3182).
- **Waiting on**: nothing named; the next cut is a proposal away once `TASK-2010` has had its dev run.
- **Data repairs, in order (each prod read or change needs Lila's yes)**: the full `TASK-1901` run over about 8,400 older episodes: `TASK-1985` shipped in 3.6.0, and fact extraction has completed on 3.6.0 in production (2026-12-28 03:58 UTC); ask her again once she has seen a link reply arrive cleanly · the recount in `TASK-1914` · `TASK-1788` duplicate facts, once the dry-run list and undo plan are written.
- **Next units, in order**: `TASK-2010` (the rest of `TASK-1823`), `TASK-1981`, `TASK-1983` · `TASK-1971` (README) · deletion and export: `TASK-1988`, `TASK-1989`, `TASK-1990`, `TASK-1991`, `TASK-1992`, `TASK-1993` · channels, names and limits: `TASK-1994` (notice and off switch in activated channels), `TASK-1995`, `TASK-1996`, `TASK-1998`, `TASK-1999`, `TASK-2000` (numbers approved 2026-12-27, on the card), `TASK-1552` (check Discord's copy of old pictures first), `TASK-1997`.
- **Rides if ready**: `TASK-1968`, edits during the group hold · the sticker-description limit (`TASK-1926` — gated on a few days of prod counts from the PR 3086 log line; measure before building, per the hedge rule).
- **Explicitly NOT in**: removing the old `/memory fresh` and `/memory incognito` commands (`TASK-1962`, Deferred to 2027-01-15) · dropping the shapes.inc tables (a later release, needs Lila's direct yes with fresh row counts) · `TASK-1356` (BYOK rotation redesign: design first, security-critical) · `TASK-1347`/`1174` (design- or ops-sized) · recap on for everyone, which waits for the rest of the voice test (`TASK-1967`, split from `TASK-1848`; Lila, 2026-12-22) · `TASK-1760` release 2, until its thresholds are read · `TASK-1956` (cron-parser bump — ruled out 2026-12-25; see Handoff 07:58).
- **Own `main`-cut PR, not this train**: `TASK-1862` (review-workflow port; its hand merge needs Lila's yes).
- **Owner decisions**: `TASK-1782`, `TASK-1788`.
- **Deploy notes**: no migration waiting. Voice copies (PR 3163): the first voice reply for each character after the deploy deletes and re-clones the copy in that user's ElevenLabs or Mistral account, which uses ElevenLabs' monthly voice-add allowance; approved by Lila 2026-12-28, with one line in the release notes ("The first voice reply for each character after this update makes a fresh copy of its voice, which uses one of your ElevenLabs voice adds."). Until the paying user's own key has re-cloned a character, regenerating its voice on that key for someone else misses and falls back. Keep `FORGOTTEN_MEMORY_ERASE_ENABLED` unset in dev (a dev erase reaches prod at the next sync); it is on in prod since 2026-12-27 01:05 UTC. Avoid restarting the prod ai-worker 09:10-09:48 UTC, when the daily cleanups run. Before any rollback to a release older than 3.4.0 (BullMQ 5), remove the job schedulers on `scheduled-jobs`, or every scheduled job runs twice; a maintenance window started on v6 ends with `ops maintenance off` from a v6 checkout. Railway starts services in parallel, so a "gateway before bot" order cannot be relied on: at 3.4.0 the bot was up 28 seconds earlier, with no errors, so new routes must fail safe. The merge or push to `main`, any prod migration and any force-push each need their own yes.
- **Cut when**: the waiting-on list is empty, or a backstop fires (`pnpm ops release:range`; 0 runtime PRs at the 3.6.0 cut, 2026-12-27).
- **Still owed from 3.3.0**: `TASK-1903` closes when its alerts do · the duplicate-`memory_facts` watch query once the first real message edits land (3.3.0 section in CURRENT.md).
- **After (`vNext+1` sketch)**: shapes.inc table drops · 12-06 triage queue (`TASK-1694..1696`, `1698..1700`, owner tasks `1704`/`1705`) · `TASK-1644` Fable waves PR-7..10 (`2026-12-20 → 2027-01-03`) · `TASK-880` watch on the next z.ai timeout.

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

