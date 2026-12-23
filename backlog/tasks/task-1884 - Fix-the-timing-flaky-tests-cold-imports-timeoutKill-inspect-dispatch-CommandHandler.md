---
id: TASK-1884
title: >-
  Fix the timing-flaky tests: cold imports, timeoutKill, inspect dispatch,
  CommandHandler
status: To Do
assignee: []
created_date: '2026-12-23T06:36:09Z'
labels:
  - area:ci
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1844000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: Give a verdict for each named test, not one for the group.

What:

- [ ] TASK-1072: bot-client import-heavy tests time out on a cold full pnpm test on the Deck
  Acceptance: the import-heavy tests pass on two cold runs of the cloud suite (the old wording asked for two cold runs on the Deck; suites are cloud-only now).
- [ ] TASK-1469: Pre-push timing-flaky tests: timeoutKill, inspect dispatch, CommandHandler file loads
  Acceptance: each test gets a recorded verdict - hardened where honest, or declared load-sensitive with LOW_RESOURCE_MODE=1 documented as the retry path - written back on this task; no silent re-run habit.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
