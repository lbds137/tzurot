## Now

_The hot surface — loaded at session start alongside `active-epic.md` and the tracker digest. Keep it small. Caps: Current Focus ≤ 3, Quick Wins ≤ 5, Untriaged ≤ 10._

---

### 🚨 Production Issues

_Active bugs observed in production. Fix before new features. Cleared issues are removed once released — see git history + the GitHub release notes._

_Recently resolved items move to the GitHub release notes at ship time — this section stays empty between incidents (history: git + releases)._

- 🐛 **TASK-1603 (beta.253):** every Reroll of a triggered reply fails AND soft-deletes the trigger and reply history rows (conversation sync delete window has no upper bound; reroll fetches before the trigger). Observed 11-28 23:28Z in #tzurot. Avoid Reroll on triggered replies until fixed.

- **Runtime-unverified fixes and parked incidents live as `state:observable` tracker tasks**: TASK-937 (#2399 vision refusal advance, shipped beta.223; closes on a prod log of a qwen call after an auto-router `content_policy` advance) · TASK-952 (#2253 single-job restart recovery) · TASK-953 (#2155 guest floor hop-1 promotion) · TASK-954 (PARKED reply-ping toggle; branch `fix/reply-ping-gate` stays, never merge on the code read) · TASK-955 (#2220 GLM catalog-veto rescue) · TASK-956 (the 2026-07-12 Postgres lock-timeout window; probe DURING the next one) · TASK-1522 (#2809 vision paid floor past the tier cap, ships beta.251; closes on a prod image walk reaching the floor instead of a placeholder). Each carries its watch signal; close the task on the observation.

---

### 🚢 Next Release — beta.255 (theme: message-action follow-through)

_beta.254 (reroll history hotfix, TASK-1603 via #2837) shipped 2026-11-29 (PR 2838), so this plan moved from beta.254 to beta.255. Its smoke list is in CURRENT.md § beta.254 smoke. beta.253 (Edit Response + Reroll) shipped 2026-11-28 (PR 2835)._

- **In already**: nothing yet.
- **Planned**: TASK-1585, TTS regenerate on edit/reroll (Lila 11-28: first after the reset) · TASK-1596 (high: an unknown abort before the in-flight record leaks attempt memories), in its own reviewed PR (Lila 11-28) · TASK-1601 (high: a weigh-in reroll sees messages posted after the original reply; Lila's prod smoke 11-28) · TASK-1602 (a pasted footer doubles and then can't be edited away; same smoke) · TASK-1600, the Edit Response vs Reroll seam (from the release review) · TASK-1597..1599 reroll nits if they fit · TASK-1560 z.ai cache regression (carried from beta.252's plan) · drain items (1513, 1500–1508).
- **Waiting on**: nothing. Lila's TASK-1400 verdict (`docs/local/task-1400-eval/blind-packet.md`) would add the Claude character route.
- **Explicitly NOT in**: TASK-1356 (BYOK rotation redesign: design first, security-critical) · TASK-1347/1174 (design- or ops-sized, scheduled separately).
- **Deploy notes**: if TASK-1550 (#2848, BYOK routing opt-out) is in the range, `release:premigrate` MUST apply `20261130044407_byok_provider_routing_opt_out` before the release PR merges. The ai-worker key read selects the new column, so without it every BYOK key resolution fails. The migration is additive.
- **Cut when**: TASK-1585, TASK-1596, TASK-1601 and TASK-1602 merge (1601 and 1602 gate the cut, Lila 11-28). Backstops: ~10 runtime PRs or ~250 files (`pnpm ops release:range`). The release PR merge needs her explicit yes.
- **Also before the cut**: the TASK-1605 + TASK-1606 sync follow-up PR (Lila 11-29).
- **vNext+1 sketch (beta.256)**: Machloket e2e (`doc-114`) · TASK-1416/1415/1411/1412.

### 🎯 Current Focus (max 3)

**🛰️ `[FEAT]` Transport Parity — Tzurot outside Discord (`doc-109`, the local design lane since 2026-09-30)** — Tzurot-side units: TASK-1137 joint boot (boot-b up; the interactive TR exercise is pending) → the conformance surface (TASK-1145 shipped). **Machloket e2e (`doc-114`, promoted 2026-11-01): next up after TASK-1331 and TASK-1332..1335.** First unit: send/receive, gateway events and slash commands against a throwaway server from the Machloket server's own e2e harness, run locally; mismatches route as findings. The fork itself (`doc-83`, Machloket Server) is another session's board. Detail: `active-epic.md` § ACTIVE THEME.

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

