---
id: TASK-1677
title: >-
  Reroll failure and other footer-less error paths still render the old
  ||*(error: ...; ref: ...)*|| spoiler instead of the footer format
status: To Do
assignee: []
created_date: '2026-12-06T09:48:35Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1650000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila screenshot 2026-12-05 (#lilith 15:17): a reroll failure showed the character error text then ||*(error: quota exceeded; ref: ...)*|| - the pre-footer format. Normal deliveries show "Failed: <reason> · ref <id>" in the footer. User-visible.
Grounding (Deck code-read on 462875b0b, not runtime-confirmed beyond the screenshot): services/bot-client/src/handlers/rerollResultHandler.ts:410 replies failure(buildErrorContent(result)) as an ephemeral, no footer, and stripFooterCarriedSpoiler never runs; only MessageHandler.ts:479 and SlotDeliveryService.ts:356 call it.
What: one error format on every path (reason + ref rendered the footer way, or a shared helper for footer-less replies). Sibling sweep per /tzurot-bug-remediation, red test per path: sendSlashErrorResponse (MessageHandler.ts:357/371), PersonalityMessageHandler.ts:110 deliverErrorNoPersist, multiTagDeliveryFlow.ts:355. Re-check that persistence keeping the spoiler (comment above stripFooterCarriedSpoiler) still holds as a deliberate choice.
Related: TASK-1678 (failed footers missing the route tag). Source: docs/local/deck-findings-1205-pm.md section 1.
Acceptance: no user-facing path renders the legacy spoiler; each path pinned by a test proven able to fail.
<!-- SECTION:DESCRIPTION:END -->
