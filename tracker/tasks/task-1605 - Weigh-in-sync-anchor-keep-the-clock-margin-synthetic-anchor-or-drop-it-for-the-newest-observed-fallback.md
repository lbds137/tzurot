---
id: TASK-1605
title: >-
  Weigh-in sync anchor: keep the clock-margin synthetic anchor or drop it for
  the newest-observed fallback
status: To Do
assignee: []
created_date: '2026-11-29T09:48:00Z'
updated_date: '2026-11-29T09:52:00Z'
labels:
  - area:conversation-history
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1595000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2837 (TASK-1603) review round 2 finding 1. For weigh-in (unbounded fetch) bot-client sends a synthetic anchor snowflakeAtTimestamp(Date.now() - OBSERVED_BEFORE_CLOCK_MARGIN_MS) (services/bot-client/src/services/MessageContextBuilder.ts:206). If the host clock runs fast by more than the 5 s margin, the anchor is future-dated, and a message created during the fetch whose row already exists can be soft-deleted while live. Not observed; the skew is unmeasured.

The alternative: weigh-in sends no anchor, so applyDeletes falls back to the newest observed snowflake (packages/conversation-history/src/ConversationSyncService.ts:216-219). That removes the clock dependency entirely but gives up same-turn detection of a message deleted after the newest observed one in weigh-in (it waits for a later snapshot), and it rewrites the weigh-in seam assertion at MessageContextBuilder.test.ts:1301. The reviewer suggested clamping min(observedBefore-1, newestObserved) on the gateway, but in chat mode that always equals newestObserved and kills the between-anchor judgment (the ignore-the-anchor canary reddens that component test), so only a bot-client weigh-in-only drop is viable.

Owner question: Should weigh-in drop its synthetic anchor (no clock risk, deleted trailing messages caught one turn later) or keep it with the 5 s margin?
Recommendation: drop it — a wrongful soft-delete of a live message is worse than a one-turn lag on detecting a real delete, and it deletes a clock assumption we cannot verify.

Acceptance: the chosen shape ships with its seam test; if dropped, remove OBSERVED_BEFORE_CLOCK_MARGIN_MS and add a component test where a live row newer than the snapshot newest survives a no-anchor weigh-in sync.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
11-29: Lila chose drop it, small follow-up PR after the TASK-1603 hotfix (AUQ). Weigh-in sends no observedBefore; applyDeletes uses the newest-observed fallback.
<!-- SECTION:NOTES:END -->
