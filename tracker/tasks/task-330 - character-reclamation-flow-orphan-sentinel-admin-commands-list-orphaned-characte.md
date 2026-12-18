---
id: TASK-330
title: Character reclamation flow + orphan-sentinel admin commands
status: Deferred
assignee: []
created_date: '2026-07-26 00:00'
updated_date: '2026-10-13 01:42'
labels:
  - 'area:bot-client'
  - 'area:api-gateway'
  - 'size:L'
dependencies: []
priority: low
ordinal: 330000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Surfaced 2026-07-26 (retention Phase 3 planning, owner call) — **character reclamation flow + orphan-sentinel admin commands** (list orphaned characters, reassign, reclaim-to-original-owner via `personalities.original_owner_discord_id`). Phase-2 design (D11) deferred these to "the Phase-3 reclamation flow"; the owner deferred them out of Phase 3's notify PR because no character has ever been re-homed, so there is nothing to reclaim and no admin surface is missing yet. Reclamation semantics are already locked in the Phase-2 doc: full restore to prior state (`owner_id` back, sentinel holds nothing, provenance cleared). **Fix shape**: admin command group (or ops CLI) driving list/reassign/reclaim against the sentinel's holdings. **Promote when**: the first real purge re-homes a character (audit ledger row with `charactersReHomed > 0`) — at that moment an orphan exists and the reclamation path stops being hypothetical.

**Why:** Building admin surfaces for an empty bucket is speculative; the provenance column already captures everything reclamation needs, so deferral loses nothing.
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (a real purge re-homes a character (audit row charactersReHomed > 0)) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner ruling 2026-10-12 (AskUserQuestion, backlog review Batch B owner calls): KEEP DEFERRED: the promote-when (first purge with charactersReHomed > 0) stands; provenance already captures what reclamation needs.
<!-- SECTION:NOTES:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:36
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. Promote trigger (`charactersReHomed > 0` on a real purge) hasn't fired — no admin surface exists yet, and none is needed while the bucket stays empty. Semantics are already locked in the Phase-2 doc, so this is pure watch. Evidence: `grep -rln "originalOwnerDiscordId" services/bot-client/src services/api-gateway/src` → only `services/api-gateway/src/services/retention/reHome.ts`; `grep -rn "orphan" services/bot-client/src/commands/admin` → no hits. No admin/reclaim command group exists.
---
<!-- COMMENTS:END -->
