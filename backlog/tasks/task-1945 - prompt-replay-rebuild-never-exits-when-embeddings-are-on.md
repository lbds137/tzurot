---
id: TASK-1945
title: prompt:replay rebuild never exits when embeddings are on
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-24T18:14:47Z'
updated_date: '2026-12-24T18:50:39Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1903000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the rebuild writes its sample, prints its summary and then hangs. Seen three times on 2026-12-24: CPU idle, no sockets open, the process alive for minutes until stopped by hand. Because the parent waits for the child, the parity report and the output permission step never run.

Cause (code read, not yet confirmed by a fix): services/ai-worker/src/services/eval/promptRebuildQueries.ts:164 creates a LocalEmbeddingService, whose worker thread keeps Node alive. Its shutdown() exists (packages/embeddings/src/LocalEmbeddingService.ts:326) but services/ai-worker/src/scripts/rebuildPromptSample.ts main() only disposes Prisma.

What: return a dispose from createPrismaRebuildQueryDeps and call it in the finally block of main(), next to the Prisma dispose.

Acceptance: a dev rebuild with embeddings exits 0 by itself and prints the parity summary; a test asserts that shutdown is called, also when the rebuild throws.
<!-- SECTION:DESCRIPTION:END -->
