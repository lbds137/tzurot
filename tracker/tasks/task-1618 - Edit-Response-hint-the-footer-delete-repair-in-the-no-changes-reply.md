---
id: TASK-1618
title: 'Edit Response: hint the footer-delete repair in the no-changes reply'
status: Done
assignee: []
created_date: '2026-11-30T15:16:00Z'
updated_date: '2026-11-30T17:54:00Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1605000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a reply stored with a pasted footer before #2849, resubmitted untouched, is refused as no changes (the raw === half of the compare in services/bot-client/src/commands/editResponse.ts), so its doubled footer on Discord stays and the user is not told how to repair it (PR #2849 review round 5, finding 4).

What: when the stored text ends in a real footer line, the no-changes reply adds a hint such as: delete the footer line to repair it.

Acceptance: a handler test for that stored shape asserts the hint; a plain stored reply keeps the current no-changes text.

Ruling (Lila 11-30): yes, add the hint, one sentence, shown only when the stored text ends in a real footer line.

carried from #2849 (ride this PR, same files): keepLastCopyOfEachKind keeps the sender footer order on a partial re-paste; extractTrailingFooter uses contentEnd like stripTrailingFooter; the maximal-footer test adds GUEST_MODE and PIGGYBACK_NOTE lines, and a test is named for the notice-only paste limit.
<!-- SECTION:DESCRIPTION:END -->
