---
id: TASK-2040
title: Three browse surfaces still carry the inline page-load failure follow-up
status: Done
assignee: []
created_date: '2027-01-01T14:44:50Z'
updated_date: '2027-01-02T06:56:52Z'
field_updated_at:
  status: '2027-01-02T06:56:52.242Z'
  content: '2027-01-02T06:56:52.250Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1997000
workflow_history:
  - at: '2027-01-02T06:56:52Z'
    from: To Do
    status: Done
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: #3211 round 5 consolidated the browse page-load failure follow-up into the shared helper `followUpBrowsePageFailure` (`services/bot-client/src/utils/browse/pageLoadFailure.ts`) — `classifyGatewayFailure` picks the message from the real error or failed gateway result, and a rejected `followUp` is logged and swallowed instead of propagating (pinned by `pageLoadFailure.test.ts`). Ten browse surfaces use it; three still carry the older inline shape, which discards the real error behind a static transient copy and lets a rejected `followUp` propagate out of the component handler: `services/bot-client/src/commands/memory/browse.ts` (handleBrowsePagination, the `data === null` branch), `services/bot-client/src/commands/memory/search.ts` (same copy), `services/bot-client/src/commands/preset/browse.ts` (`PAGE_LOAD_FAILED_MSG` constant). Hand-filed because `pnpm tracker task create` crashes (TASK-2038, "Maximum call stack size exceeded"); shape copied from hand-written TASK-2039.

What: sweep all three onto `followUpBrowsePageFailure(interaction, errorOrFailedResult[, resource])` per the helper's docstring (call from the `!result.ok` guard inside the try, or from the catch with the caught error; pass the surface's resource noun). Keep each site's own log line so the error still reaches the logs before the helper notifies the user.

Acceptance: `grep -rn "load that page" services/bot-client/src/commands/` returns no inline page-failure copies (the string survives only in `multiSelectBatch.ts`'s consumed `PAGE_FETCH_FAILED_COPY`, if still consumed — verify and note); each swept handler's failure path passes the real error or failed result to the helper (seam assert per 02-code-standards § Assert what crosses a mocked seam); `pageLoadFailure.test.ts` and the three files' focused suites stay green.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3225 (commit 33d68e766; merged 2027-01-02).
<!-- SECTION:NOTES:END -->

## Comments

<!-- COMMENTS:BEGIN -->
<!-- COMMENTS:END -->
