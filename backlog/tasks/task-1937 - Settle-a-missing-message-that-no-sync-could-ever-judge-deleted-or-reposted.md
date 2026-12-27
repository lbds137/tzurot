---
id: TASK-1937
title: Settle a missing message that no sync could ever judge deleted or reposted
status: Done
assignee: []
created_date: '2026-12-24T04:24:53Z'
updated_date: '2026-12-27T01:54:38Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1895000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: since TASK-1858 a user message that vanished from Discord stays stored, with its memory, while it is unknown whether PluralKit reposted it (judgeMissingUserRows in packages/conversation-history/src/proxyReposts.ts returns deferred). The next sync judges it again. If the message falls out of the fetched history first, no sync looks at it again, so a message its author really deleted can stay stored for good. It needs a webhook post within 10 s after it plus an unanswered PluralKit lookup, or a snapshot that ends inside those 10 s with no later sync that still covers it. Review finding on PR 3070.

What: remember which rows were deferred and when, judge them again without needing a snapshot that covers them, and settle them after a set age.

Acceptance: a component test defers a row, lets it leave the fetched history, and finds it settled after the set age; a reposted message in the same test is still kept.

Decided by the owner, 2026-12-24: when PluralKit still gives no answer after 24 hours, forget the message and its memory. By then an outage is unlikely, and keeping what someone deleted is worse than losing one reposted message.

Blocked by: TASK-1858 (PR 3070) must be on develop first; it adds the deferred verdict this settles.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3115 (9007de46a); partial index migration 20261226225925_add_proxy_repost_deferral_partial_index deployed to dev. Carried #3070 round 3 fixed; PR #3115 round 3 lows (3) recorded in next-pr-lows.md.
<!-- SECTION:NOTES:END -->
