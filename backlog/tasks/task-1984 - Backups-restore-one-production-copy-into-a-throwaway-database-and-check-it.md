---
id: TASK-1984
title: 'Backups: restore one production copy into a throwaway database and check it'
status: To Do
assignee: []
created_date: '2026-12-27T16:58:57Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1942000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: production has daily Railway volume backups kept six days, and no restore has been recorded. docs/proposals/backlog/database-backup-strategy.md phase 1 asks for exactly this test.

What: first find out from the Railway docs how a volume backup can be restored without touching the production service (these are copies of the whole volume, not dumps). Then restore one into a throwaway database, check row counts, foreign keys and the vector index on memories.embedding, and remove the database again. Needs the owner to say yes first: it copies production data and may cost a little while it runs.

Acceptance: the steps, the time it took and the check results are in the proposal document. A second copy outside Railway is a separate owner decision.
<!-- SECTION:DESCRIPTION:END -->
