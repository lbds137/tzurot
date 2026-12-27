## Now

_The hot surface — loaded at session start alongside `active-epic.md` and the tracker digest. Keep it small. Caps: Current Focus ≤ 3, Quick Wins ≤ 5, Untriaged ≤ 10._

---

### 🚨 Production Issues

_Active bugs observed in production. Fix before new features. Cleared issues are removed once released — see git history + the GitHub release notes._

_Recently resolved items move to the GitHub release notes at ship time — this section stays empty between incidents (history: git + releases)._

- **Runtime-unverified fixes and parked incidents live as `Deferred` tracker tasks** — each carries its watch signal plus a minted review date (`after:2027-03-15` per TASK-1780; close on the observation, re-look on the date): TASK-937 (#2399 vision refusal advance, shipped beta.223; closes on a qwen call after an auto-router `content_policy` advance) · TASK-952 (#2253 single-job restart recovery) · TASK-953 (#2155 guest floor hop-1 promotion) · TASK-954 (PARKED reply-ping toggle; branch `fix/reply-ping-gate` stays, never merge on the code read) · TASK-955 (#2220 GLM catalog-veto rescue) · TASK-956 (the 2026-07-12 Postgres lock-timeout window; probe DURING the next one). (TASK-1522 closed + archived 12-14 on the owner ruling.)

---

### 🚢 Next Release — 3.4.0 (theme: the reliability queue — preset-change notice, forgotten-memory erase, BullMQ 6)

_3.3.0 merged to `main` 2026-12-25 19:20 UTC (PR 3104; 24 PRs, 23 runtime + the bump; one additive migration, applied to prod before the merge; the FF fallback path again — GitHub could not rebase ~110 commits). Queue order is Lila's (2026-12-25, via Deck): TASK-1922 → TASK-1916 → TASK-410. New features bump the middle number, fixes the last, and the first changes only when something people use breaks, with Lila's yes._

- **In already** (merged 2026-12-25, post-3.3.0 cut): live Discord MESSAGE_DELETE handling — deleted messages leave stored history, plus the privacy-policy line for it (`TASK-1800` slice B, PR 3105, Done; `TASK-1800` fully shipped). Shipped early as 3.3.1 on 2026-12-26 (PR 3109, patch from `main`): PRs 3107 and 3108 and the GLM host pin fix; develop was rebased onto it, so 3.4.0 notes start after `v3.3.1`. The one-time preset-change notice (`TASK-1922`, PR 3110, merged 2026-12-26; migration `20261225142233_add_preset_change_notice`).
- **Waiting on**: nothing. In since: the failed-reply footer (`TASK-1678`, PR 3117), the BullMQ 6 + ioredis 6 migration (`TASK-410`, PR 3116, merged 2026-12-26; dev replaced the 13 old schedule entries and the first four jobs due ran once each), the erase policy text (`TASK-1916`, PR 3113; its code ships switched OFF until the step in Deploy notes) and `TASK-1839` (PR 3112; removing the old commands moved to `TASK-1962`, one release later).
- **Rides if ready**: `TASK-1949`, `TASK-1939`, the `TASK-1925` edit half (delete half shipped in PR 3090; survivors under 60s still answer — partial), the sticker-description limit (`TASK-1926` — gated on a few days of prod counts from the PR 3086 log line; measure before building, per the hedge rule).
- **Explicitly NOT in**: dropping the shapes.inc tables (a later release, needs Lila's direct yes with fresh row counts) · `TASK-1356` (BYOK rotation redesign: design first, security-critical) · `TASK-1347`/`1174` (design- or ops-sized) · recap on for everyone, which waits for the voice test (`TASK-1848`; Lila, 2026-12-22) · `TASK-1760` release 2, until its thresholds are read · `TASK-1956` (cron-parser bump — ruled out 2026-12-25; see Handoff 07:58).
- **Own `main`-cut PR, not this train**: `TASK-1862` (review-workflow port; its hand merge needs Lila's yes).
- **Owner decisions**: `TASK-1782`, `TASK-1788`.
- **Deploy notes**: leave `FORGOTTEN_MEMORY_ERASE_ENABLED` unset in dev. In prod, switch it on right AFTER 3.4.0 is live (Lila, 2026-12-26: yes): the policy text ships in this release, count again first (862 on 12-26) and ask her again if it is far off (`TASK-1916`). REQUIRED release step, not optional: either the switch goes on or the policy text comes back out, because the public policy promises the erase. The 3.4.0 notes must name the erase, and the policy's "Last updated" date moves if it goes public after 12-26. BullMQ 6 (`TASK-410`): merge the release away from 09:10-09:48 UTC, when the daily cleanups run, so none is skipped by the restart; if a maintenance window is used, end it with `ops maintenance off` from a checkout that has v6, because v5 resuming can lose jobs v6 added; before any rollback to v5, remove the job schedulers on `scheduled-jobs`, or every scheduled job runs twice. The merge or push to `main`, any prod migration and any force-push each need their own yes. Expect the fast-forward fallback again past about 100 commits (the procedure now lives in `seyag:pr-monitoring`; the local skill section points there once TASK-1959 lands). Deploy order api-gateway BEFORE bot-client: PR 3105 adds `POST /api/internal/conversation/messages-deleted` (fails safe to sync if reversed, per B, but keep the order). One additive migration from PR 3110: apply it with `release:premigrate` before the merge, on its own yes. Same order rule for its new route `POST /api/internal/preset-change-notices/ack`: api-gateway before bot-client.
- **Cut when**: the three queue tasks are in (or consciously re-ordered by Lila), or a backstop fires (`pnpm ops release:range`; 0 runtime PRs at cut, 2026-12-25).
- **Still owed from 3.3.0**: the fact catch-up for 8,499 older episodes (`TASK-1901`; Lila said yes 2026-12-23, small batch first), then the recount in `TASK-1914` · one green weekly export smoke in dev and the prod recount (`TASK-1870`; smoke evidence deadline 2026-12-31 15:43 UTC) · `TASK-1903` closes when its alerts do · the duplicate-`memory_facts` watch query once the first real message edits land (3.3.0 section in CURRENT.md).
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

