## Now

_The hot surface — loaded at session start alongside `active-epic.md` and the tracker digest. Keep it small. Caps: Current Focus ≤ 3, Quick Wins ≤ 5, Untriaged ≤ 10._

---

### 🚨 Production Issues

_Active bugs observed in production. Fix before new features. Cleared issues are removed once released — see git history + the GitHub release notes._

_Recently resolved items move to the GitHub release notes at ship time — this section stays empty between incidents (history: git + releases)._

- **Runtime-unverified fixes and parked incidents live as `Deferred` tracker tasks** — each carries its watch signal plus a minted review date (`after:2027-03-15` per TASK-1780; close on the observation, re-look on the date): TASK-937 (#2399 vision refusal advance, shipped beta.223; closes on a qwen call after an auto-router `content_policy` advance) · TASK-952 (#2253 single-job restart recovery) · TASK-953 (#2155 guest floor hop-1 promotion) · TASK-954 (PARKED reply-ping toggle; branch `fix/reply-ping-gate` stays, never merge on the code read) · TASK-955 (#2220 GLM catalog-veto rescue) · TASK-956 (the 2026-07-12 Postgres lock-timeout window; probe DURING the next one). (TASK-1522 closed + archived 12-14 on the owner ruling.)

---

### 🚢 Next Release — 3.2.0 (theme: shapes.inc import and export removed)

_3.1.0 merged to `main` 2026-12-23 14:07 UTC (PR 3046, `b0baac54f`; no migration). New features bump the middle number, fixes the last, and the first changes only when something people use breaks, with Lila's yes._

- **In already**: the privacy mode a turn ran under, shown in `/inspect` (PR 3044, closes `TASK-1836` with PR 3043) · the worker takes the privacy mode from the job and never reads the live switch, so changing it mid-reply no longer affects that reply; a job without a mode uses no past and leaves no trace (`TASK-1835` slice C, PR 3068) · the newest evidence wins when two remembered facts disagree (`TASK-1910`, PR 3055) · an owner alert when a scheduled job keeps failing or stops (`TASK-1917`, PR 3064) · avatar files of deleted characters are removed at gateway startup (`TASK-1918`, PR 3065) · account exports leave out forgotten memories and facts, deleted messages and rerolled replies (`TASK-1913`, PR 3059); the release notes must say so, and that the privacy policy now describes retroactive forget as it works · a daily job that can erase forgotten memories after 30 days, switched off (`TASK-1916`, PR 3067): it only counts the due rows, so the notes must not promise an erase · a reply the bot rejected (leaked thinking, a repeat, an echo) is no longer saved as a memory, and leaked thinking is never sent (`TASK-1806`, PR 3071) · owner tooling: rerunning a memory import or backfill no longer brings deleted memories back (`TASK-1931`, PR 3069).
- **Waiting on**: nothing to build. `TASK-1870` (shapes.inc import and export removed; PRs 3051 and 3053) is merged and checked in dev: all 10,491 imported memories and 6 id mappings are still there. Left on it: one green weekly export smoke in dev, and the prod counts below.
- **Rides if ready**: in-bot fresh mode text · `TASK-1869` (the list of stores is merged, PR 3047; the shared path is next) · `TASK-1861` (reroll order for pending memories) · `TASK-1863` · `TASK-1903` (`domutils`, website build only).
- **Explicitly NOT in**: dropping the shapes.inc tables (a later release, needs Lila's direct yes) · `TASK-1356` (BYOK rotation redesign: design first, security-critical) · `TASK-1347`/`1174` (design- or ops-sized) · recap on for everyone, which waits for the voice test (`TASK-1848`; Lila, 2026-12-22) · `TASK-1760` release 2, until its thresholds are read.
- **Own `main`-cut PR, not this train**: `TASK-1862` (review-workflow port; its hand merge needs Lila's yes).
- **Version**: 3.2.0, not 4.0.0 (Lila, 2026-12-23: nobody uses the shapes.inc commands).
- **Owner decisions**: `TASK-1782`, `TASK-1788`.
- **Deploy notes**: one migration rides if `TASK-1904` is in (`add_job_results_user_id`: a new nullable column, index and foreign key). It must reach prod BEFORE the merge to `main`: a new worker on the old table cannot store a reply, and then does not send it. The first hourly cleanup after the deploy also deletes every reply row older than 7 days, delivered or not (Lila's 7-day ruling, 2026-12-23); count those rows for the release ask. Before the cut, count memories by `source_system`, `import_jobs`, `user_credentials` and `shapes_persona_mappings` in prod, check that no `import_jobs` row is pending or in progress (nothing marks a stuck one failed any more), and count again after the deploy. If an old worker starts after the new one during the rollout, it re-adds `cleanup-stuck-imports` and the log says "Scheduled job has no handler" every 15 minutes until the next worker restart; that is harmless. Job alarm (PR 3064): deploy bot-client and ai-worker together, since a bot-client running an hour ahead sends one false overdue alert for each short-interval job; with memory disabled at boot, two memory jobs alert about once a day although `/health` says healthy. Avatar cleanup (`TASK-1918`, PR 3065): count the orphan files on the prod volume, read-only, and tell Lila the number before the cut. Memory erase (`TASK-1916`, PR 3067): leave `FORGOTTEN_MEMORY_ERASE_ENABLED` unset in dev and prod. After the deploy, ai-worker logs the count once a day ("Forgotten memories due for erase"); report that number to Lila. The steps before switching it on are listed in the card; `TASK-1931`, the first one, is merged. The merge or push to `main`, any prod migration and any force-push each need their own yes. The 3.1.0 release PR rebase-merged normally; the fast-forward fallback was not needed.
- **Cut when**: the `TASK-1870` checks above are read and Lila says yes, or a backstop fires (`pnpm ops release:range`; 0 PRs at the 3.1.0 cut).
- **After the deploy**: the fact catch-up for 8,499 older episodes (`TASK-1901`; Lila said yes 2026-12-23, small batch first), then the recount in `TASK-1914`.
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

