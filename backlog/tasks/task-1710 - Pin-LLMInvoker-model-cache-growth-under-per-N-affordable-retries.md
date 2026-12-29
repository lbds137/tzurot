---
id: TASK-1710
title: Pin LLMInvoker model-cache growth under per-N affordable retries
status: Merged
merged_into: TASK-1890
assignee: []
created_date: '2026-12-09T00:29:21Z'
updated_date: '2026-12-23T06:38:29Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1682000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 mode contract GAP. Each distinct affordable N builds a new cached model (CacheKeyBuilder keys maxTokens); bounded only by MODEL_CACHE_MAX.
What: a test that distinct N values create distinct entries and eviction holds the bound.
Acceptance: test pins the bound.

Folded into TASK-1890 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1890 tracks it.
<!-- SECTION:DESCRIPTION:END -->
