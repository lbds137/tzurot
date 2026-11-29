---
id: TASK-1606
title: Sync delete window follow-ups from PR 2837 review rounds 2-3
status: Done
assignee: []
created_date: '2026-11-29T10:15:00Z'
updated_date: '2026-11-29T23:22:00Z'
labels:
  - area:conversation-history
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1596000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2837 (TASK-1603 hotfix) shipped with known narrow edges, filed per 06-backlog (a runtime PR files its residue). Ship with TASK-1605 in one follow-up PR.

Items:
1. (medium, correctness) Multi-chunk row straddling the UPPER bound: isWithinObservedSpan (packages/common-types/src/services/conversationSyncDiff.ts) uses some, so a row with chunk A below the anchor (deleted) and chunk B at or after the anchor (live, absent by construction) is soft-deleted. Fix shape: skip judging a row with any id >= upper bound (deferred to a later snapshot); decide the lower edge separately, since every at the lower edge would leave straddlers unjudged forever as the window moves forward.
2. take: 200 runs before the snowflake filter (ConversationSyncService.getMessagesInTimeWindow).
3. Widen the createdAt prefilter below the oldest observed time by a measured stamp-lead budget (one data point so far, about 10 s); closes the documented missed-deletion gap at the lower edge.
4. (nit) observedBefore: DiscordSnowflakeSchema.optional() 400s a bad anchor while applyDeletes falls back; document or have bot-client omit a non-snowflake anchor.
5. (nit) snowflakeAtTimestamp: BigInt(ms) throws on fractional ms, pre-epoch ms yields an invalid string; trunc + clamp or document, with a test.
6. (nit) getNewestObservedSnowflake and getOldestObservedSnowflake are near-clones; one bounds helper.

Acceptance: each item fixed with a test (1 with a canary), or declined with the reason in the PR body.
<!-- SECTION:DESCRIPTION:END -->
