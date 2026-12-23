---
id: TASK-1857
title: Check on the gateway that a reroll payer is the author or the bot owner
status: Done
assignee: []
created_date: '2026-12-22T13:24:48Z'
updated_date: '2026-12-23T06:15:27Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1818000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: from PR #3021 review round 1, finding 3. `reroll.payerUserId` chooses whose provider keys are spent, and the gateway accepts it as given (services/api-gateway/src/utils/jobChainOrchestrator.ts, collectPreprocessingJobs call). Today only the bot sets it, from the clicking user, after its own permission gate, so this is defence in depth.

What: refuse a reroll whose payerUserId is neither context.userId nor the bot owner (isBotOwner in packages/common-types/src/utils/ownerMiddleware.ts), before any job is queued.

Acceptance: tests cover author, bot owner and a third party (refused, nothing queued), and the refusal puts the original reply back like any other failed reroll.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR 3031.
<!-- SECTION:NOTES:END -->
