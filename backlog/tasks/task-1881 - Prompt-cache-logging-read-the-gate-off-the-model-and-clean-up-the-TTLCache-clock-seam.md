---
id: TASK-1881
title: >-
  Prompt-cache logging: read the gate off the model, and clean up the TTLCache
  clock seam
status: To Do
assignee: []
created_date: '2026-12-23T06:34:49Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1841000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1438: Read promptCacheGate back from the model instance instead of recomputing it at log time
  Acceptance: the log field comes from the instance; a test changes the fallback setting between getModel and the log and still logs the instance gate.
- [ ] TASK-1439: TTLCache injected-clock seam and prompt-cache comment residue from PR 2760
  Acceptance: both clock tests pass without timer advances; one copy of the rationale; the provider claim pinned by a named test.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
