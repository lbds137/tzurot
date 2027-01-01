---
id: TASK-312
title: /history has no browse/view (destructive commands run blind)
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-07-21T00:00:00Z'
updated_date: '2027-01-01T04:21:43Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 312000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->

Surfaced 2026-07-21 (walkthrough, Qwen 3.7 Max power-user finding) — `/history` has no `browse`/`view`: users run corrective/destructive commands (`undo`, `clear`, `purge`) without a way to inspect the stored rows first. **Fix shape**: `/history browse <character>` over the stored conversation rows (server-page mode of the shared browse builder). **Promote when**: a user reports deleting the wrong thing, or the next history-family feature touch.

**Why:** Additive feature, not a rename — nothing forces it into the breaking window.

**DECIDED 2026-08-14 (owner, TASK-599 digest): build /history browse on the shared browse builder (server-page mode).**
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: tzurot-b-grounding
created: 2026-12-31T21:05:00Z

---

Grounding (2026-12-31, lane B): the decided shape needs a NEW gateway listing endpoint — every `/history/*` route in the clients manifest (packages/clients/src/routes/user/resources.ts:199-357) is aggregate (clear/undo/stats/hard-delete/tts-regenerate) or keyed by `:messageId`; nothing serves rows. ConversationHistoryService has getHistoryStats (counts) and getChannelHistoryWindow (cap-window), no page/offset listing — a listing method is part of this unit. Bot-client side mirrors commands/memory/browse.ts (server-page canonical): prefix `history-browse`, history's defineCommand currently has NO handleSelectMenu/componentPrefixes (wiring gap to add). Page-fetch precedent: memory list route (limit/offset). Suggested landing for the route: new file, api-gateway history.ts is 455 raw lines.

---
<!-- COMMENTS:END -->
