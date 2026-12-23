---
id: TASK-1895
title: >-
  ProviderRouter: log a missing OpenRouter fallback, prefix case, and the
  bare-mock key check
status: To Do
assignee: []
created_date: '2026-12-23T06:39:37Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1855000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: three small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: TASK-1530: fallbackAvailable is at ProviderRouter.ts:380 (cite drifts). TASK-1248 needs a read-only row count before any change.

What:

- [ ] TASK-1191: ProviderRouter z.ai key check reads a bare vi.fn() undefined as a key
  Acceptance: a test pins the undefined-input behavior; the check cannot confuse undefined with a key.
- [ ] TASK-1248: ProviderRouter z-ai/ prefix checks are case-sensitive while catalog lookups case-normalize
  Acceptance: an uppercase-prefixed model routes and falls through like the lowercase one, pinned by tests.
- [ ] TASK-1530: Log why a z.ai promotion has no OpenRouter fallback on the promotion info line
  Acceptance: a ProviderRouter test asserts the info log carries each reason.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
