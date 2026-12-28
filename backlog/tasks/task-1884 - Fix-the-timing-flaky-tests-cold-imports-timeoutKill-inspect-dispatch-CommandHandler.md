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
- [x] packages/common-types/src/utils/replyLinks.test.ts, "holds across 20,000 seeded random inputs of 1 to 12 parts": hit the default 5 s limit in CI on PR #3152 (job `unit-tests (packages)`, 2026-12-28 UTC), on a diff that does not touch it. It has no `timeout` option, unlike the 100k-character test in the same file. Likely fix: measure it, then build the two assertion messages only on a failure (40,000 `expect` calls with a `JSON.stringify` message each), or give it an explicit timeout.
  Acceptance: the same 20,000 inputs run with clear headroom under the limit in a CI coverage run. Shipped in PR #3155 (cd7b4096c): one assertion after the loop and a 60 s timeout; `unit-tests (packages)` passed there.
- [ ] packages/common-types/src/utils/replyLinks.test.ts, "handles 100k chars of adversarial patterns without quadratic scans": took 13.6 s against a 10 s limit on the 3.6.0 release commit; PR #3155 raised the limit to 60 s per input as a stopgap (test timeout 300 s).
  Acceptance: the test no longer depends on machine speed, for example by timing the same pattern at n and 2n and asserting the ratio, or by counting operations.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
