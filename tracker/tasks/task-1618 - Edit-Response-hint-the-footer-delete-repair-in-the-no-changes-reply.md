---
id: TASK-1618
title: 'Edit Response: hint the footer-delete repair in the no-changes reply'
status: To Do
assignee: []
created_date: '2026-11-30T15:16:00Z'
labels:
  - area:bot-client
  - size:S
  - state:owner
dependencies: []
priority: low
ordinal: 1605000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a reply stored with a pasted footer before #2849, resubmitted untouched, is refused as no changes (the raw === half of the compare in services/bot-client/src/commands/editResponse.ts), so its doubled footer on Discord stays and the user is not told how to repair it (PR #2849 review round 5, finding 4).

What: when the stored text ends in a real footer line, the no-changes reply adds a hint such as: delete the footer line to repair it.

Acceptance: a handler test for that stored shape asserts the hint; a plain stored reply keeps the current no-changes text.

Owner question: should the no-changes reply carry a repair hint for a reply whose stored text ends in a pasted footer?
Recommendation: yes — one sentence, shown only in that case; without it the repair is undiscoverable.
<!-- SECTION:DESCRIPTION:END -->
