---
id: TASK-2020
title: 'Cross-env sync for erased_entity_suppressions vs memory_facts'
status: To Do
assignee: []
created_date: '2026-12-29T23:23:00Z'
labels:
  - area:api-gateway
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1978000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #3193 (Release v3.7.0) holistic release review flagged a low-risk interaction between #3188 and #3184: `erased_entity_suppressions` is environment-local while `memory_facts` syncs bidirectionally using content-hash IDs. If a prod account is deleted and dev later runs fact extraction or backfill on synced pre-deletion episodes, dev lacks the suppression row and can recreate a fact with `created_at = now`, which survives the `created_at` tombstone check and copies back into prod.

What: Either sync `erased_entity_suppressions` one-way prod-to-dev or prevent dev extraction/backfill from reprocessing episodes older than a deletion boundary. Confirm privacy implications before syncing any hash table.

Acceptance: A test pins that recreating a suppressed pre-deletion fact in dev cannot copy back to prod (or dev extraction skips/suppresses it).
<!-- SECTION:DESCRIPTION:END -->
