---
id: TASK-1801
title: >-
  Publish or surface result when AIJobProcessor idempotency lock skips a
  duplicate job
status: To Do
assignee: []
created_date: '2026-12-20T16:36:07Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1764000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: when the worker idempotency lock reports already processed, services/ai-worker/src/jobs/AIJobProcessor.ts:362-377 returns a failure result without calling persistAndPublishResult, which would orphan any waiting bot-client tracker if a future retry or dedup change produces a duplicate job for the same trigger.

What: publish or reconcile the skipped duplicate outcome so a waiting tracker cannot be silently orphaned.

Acceptance: unit test pins that an idempotency-lock skip does not silently orphan a waiting job tracker.
<!-- SECTION:DESCRIPTION:END -->
