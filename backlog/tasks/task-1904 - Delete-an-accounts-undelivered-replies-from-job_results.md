---
id: TASK-1904
title: Delete an account's undelivered replies from job_results
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-23T14:10:54Z'
updated_date: '2026-12-23T20:14:59Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1863000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: deleting an account leaves its undelivered replies behind. AccountDeletionService.ts never touches job_results (its explicit sweeps are facts, pending_memories, llm_diagnostic_logs and command_events), and the table has no foreign key to a user (prisma/schema.prisma, model JobResult), so the cascade does not reach it either. CleanupJobResults.ts removes only DELIVERED rows, so a row stuck in PENDING_DELIVERY keeps the reply text with no end date. Found by reading the code while listing stores for TASK-1869; not observed on a live row.

What: delete the account job_results rows, whatever their status, in the deletion transaction. The row has no user column, so first settle how to find them (an owner id inside the result JSON, or a new column written by the worker). Cover the retention purge as well as self-serve deletion, and decide what happens to a job still running when the account goes. Related: TASK-1793 reconciles stuck rows, TASK-824 reports them; neither removes a deleted account.

Acceptance: a PGLite test deletes an account that has a PENDING_DELIVERY and a DELIVERED row and shows both gone, with another user row kept. The account-deletion row in docs/reference/architecture/turn-stores.md is updated if the list has one.
<!-- SECTION:DESCRIPTION:END -->
