---
id: TASK-1960
title: Pin the denied-mention case by name, and carry the PR 3108 review notes
status: To Do
assignee: []
created_date: '2026-12-26T17:16:12Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1918000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 3108 (merged as 807b0abc6) made the participants list come from the history scan and the active speaker only, which covers TASK-1831 in general. No test sets up the denied case itself.
What: (1) one PGLite case in ContextAssembler.component.test.ts: a trigger that mentions a BLOCK-denied user whose history rows are filtered. Low notes from the same review: (2) ReferenceCrawler.fetchAndRetargetReference: merge the two identical fetchMessageFromLink arms and log the skip; (3) mentionRewriter.ts docstring: matching is by persona id, so someone who switched persona falls back to their Discord name, or key by user; (4) HistoryLinkResolver.ts: take url and sourceMessageId from the first carrier whose poster passed; (5) pass the participant set through AssembledCore so extractParticipants runs once; (6) personality.ts header still lists mentioned personas.
Acceptance: the denied case yields no participant entry and goes red when a second participant source is added back; notes 2 to 6 are fixed or ruled out in the PR body.
<!-- SECTION:DESCRIPTION:END -->
