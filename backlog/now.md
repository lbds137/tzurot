## Now

_The hot surface — loaded at session start alongside `active-epic.md` and the tracker digest. Keep it small. Caps: Current Focus ≤ 3, Quick Wins ≤ 5, Untriaged ≤ 10._

---

### 🚨 Production Issues

_Active bugs observed in production. Fix before new features. Cleared issues are removed once released — see git history + the GitHub release notes._

_Recently resolved items move to the GitHub release notes at ship time — this section stays empty between incidents (history: git + releases)._

- **Runtime-unverified fixes and parked incidents live as `state:observable` tracker tasks**: TASK-937 (#2399 vision refusal advance, shipped beta.223; closes on a prod log of a qwen call after an auto-router `content_policy` advance) · TASK-952 (#2253 single-job restart recovery) · TASK-953 (#2155 guest floor hop-1 promotion) · TASK-954 (PARKED reply-ping toggle; branch `fix/reply-ping-gate` stays, never merge on the code read) · TASK-955 (#2220 GLM catalog-veto rescue) · TASK-956 (the 2026-07-12 Postgres lock-timeout window; probe DURING the next one) · TASK-1522 (#2809 vision paid floor past the tier cap, ships beta.251; closes on a prod image walk reaching the floor instead of a placeholder). Each carries its watch signal; close the task on the observation.

---

### 🚢 Next Release — beta.257 (theme: resource profiles + drain)

_beta.256 ("footer redesign + stability drain", 24 PRs / 18 runtime / 304 files) shipped 2026-12-05 ~02:50Z — PR 2886 landed via the git-workflow § 5 fast-forward (GitHub's rebase-merge refused at 132 commits; owner paused ruleset 5788828 → push → re-enabled, both verified active; TASK-1665 owns the skill rewrite + ceiling reconciliation, TASK-1664 the slow pre-push sweep this exposed). Smoke: CURRENT.md § beta.256 (folds the beta.255 leftovers — one pass). claude-review's holistic pass found nothing blocking; its file-count finding (304 as merged vs 288 pre-bump) is TASK-1663._

- **Merged so far**: B's #2885 (resource profiles), #2888 (TASK-1668+1662 zai classifier unwrap), #2889 (TASK-1680 floor retarget context window), #2891 (TASK-1604 mode contract), #2892 (TASK-1679+1702 exact provider slugs, no `Model:` label, `via <provider>` transcripts, `#2884 r7` carried low; note for beta.257 release notes: `/usage` and `/admin usage` "Top Models" now splits rows per exact provider slug, e.g. `z-ai/glm-5.3-flash` vs `glm-5.3-flash`), #2893 (TASK-1692 visibility PATCH defense-in-depth `invalidateAll()` hardening via `tryInvalidateCache`; `claude[bot]` caught that Postgres `trigger_personality_cache_invalidation` → `DatabaseNotificationListener` already covers updates while LISTEN is connected; TASK-1693 annotated, TASK-1706 filed for `create.ts` INSERT path), #2894 (TASK-1667 stop RAG vision auth fail-fast/throw from sending main-provider key cross-provider or falling back to system OpenRouter key, while preserving free canonical positive cache hits via `readValidCachedDescription`; TASK-1707 filed for seam-test real `VisionDescriptionCache` double + quota/piggyback fail-fast copy).
- **Planned, highs first** (12-06 triage): **TASK-1676** (BYOK low-balance 402: max_tokens 131072 — needs owner call on minimal-reply threshold). Then mediums: TASK-1685 (weekly-audit FAIL), TASK-1686 (participant timezones — Lila's ask, ruled 12-06), TASK-1666 (glob + minimatch overrides), B's leftover queue TASK-1693..1700, owner tasks TASK-1704/1705. TASK-1560 closes on the post-deploy <2m reading. Machloket e2e (`doc-114`). Drain: TASK-1415 remains.
- **Waiting on**: Lila's TASK-1400 verdict (`docs/local/task-1400-eval/blind-packet.md`) would add the Claude character route. TASK-1653's two rulings landed 12-05 (never drop `late`; failure-only wordings as-is) — the shipped state already matches. New context from B's prod diagnosis: the footer's "(rate limited)" fires for ANY 429, busy included — TASK-1654 territory.
- **Explicitly NOT in**: TASK-1356 (BYOK rotation redesign: design first, security-critical) · TASK-1347/1174 (design- or ops-sized, scheduled separately).
- **Cut when**: next theme or backstop (~10 runtime PRs or ~250 files via `pnpm ops release:range`, which TASK-1663 will teach to project the bump commit's file count). Release PR merge needs Lila's explicit yes.
- **Deploy notes**: B's #2885 carries the resource-profile wire notes when it ships (cloud-gate's refuse-band note from #2883 shipped in beta.256: implementation-class units refuse a meter reading 30 min–2 h old even on a `go` verdict).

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

