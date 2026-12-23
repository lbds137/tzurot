---
id: TASK-1841
title: Decide whether to encrypt stored conversations and memories at rest
status: To Do
assignee: []
created_date: '2026-12-22T00:46:48Z'
labels:
  - area:db
  - size:L
  - state:owner
dependencies: []
priority: medium
ordinal: 1803000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila raised message encryption for Tzurot. The relayed wording is "Tzurot probably needs E2E encryption too"; it came second-hand and is not verified, and it is an idea, not a go-ahead to build.

Today: BYOK keys and import credentials are encrypted at rest (docs/legal/PRIVACY_POLICY.md, grep "AES-256-GCM"). Conversation history, memories, memory facts, pending memories and personas are ordinary text columns (prisma/schema.prisma, models ConversationHistory, Memory, MemoryFact, PendingMemory, Persona).

What: write a short design that settles the threat model first (database leak, host access, or operator access), because each one needs a different answer. True end-to-end encryption does not fit, since the bot reads messages and sends them to a model provider. The candidate is application-level encryption of stored text, possibly with per-user keys. Cover: key storage and rotation, embeddings (they stay searchable only if stored in the clear, and can leak meaning), text search over history and facts, account export and deletion, dev and prod sync, and the backfill of existing rows.

Owner question: Which threat should this protect against, and is it worth a design session now?
Recommendation: Do the design session after the current security pass, before any build - the threat model decides whether this is worth its cost to memory search.

Acceptance: an accepted design doc, or this task ruled out with the reason. No build work starts from this task alone.
<!-- SECTION:DESCRIPTION:END -->
