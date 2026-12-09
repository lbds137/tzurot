---
id: TASK-1658
title: Pin locale in extendedViews negative-cached-count test
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-04T18:52:56Z'
updated_date: '2026-12-09T01:20:27Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1634000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: extendedViews.test.ts asserts the literal **Cached:** -50 (0%), but cachedPromptTokens.toLocaleString() under an RTL runtime locale (he_IL on this Deck) prefixes U+200E before the minus, so the case is deterministically red locally while green in CI (en_US runner). Found on the PR 2884 pre-push run; footer PR unrelated; the test arrived with TASK-1417. Until fixed, any local full-suite run on this machine needs LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 (pre-push hook included).
What: compute the expectation through the same runtime formatter (e.g. expect **Cached:** ${(-50).toLocaleString()} (0%)) or pin the Intl locale for the renderer under test; check sibling inspect tests for the same toLocaleString-expectation pattern.
Acceptance: full local suite green under LANG=he_IL.UTF-8.
<!-- SECTION:DESCRIPTION:END -->
