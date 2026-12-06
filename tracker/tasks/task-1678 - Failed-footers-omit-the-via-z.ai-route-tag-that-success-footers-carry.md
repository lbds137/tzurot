---
id: TASK-1678
title: 'Failed: footers omit the via z.ai route tag that success footers carry'
status: To Do
assignee: []
created_date: '2026-12-06T09:48:57Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1651000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila 2026-12-05: "the via part works but not for failed requests". A Failed: footer gives no route signal - exactly where the route matters most (a "both routes" failure does not say which routes).
What: failure footers carry the same route tag(s) as success footers, per attempted route; consider showing each attempted slug + route on a failure (pairs with the full-slug ruling and the /inspect model-chain gap: TASK-1679, TASK-1682). Sweep every failure path (same sibling set as TASK-1677). User-visible.
Source: docs/local/deck-findings-1205-pm.md section 5.
Acceptance: every failure footer names its attempted route(s); pinned by tests proven able to fail.
<!-- SECTION:DESCRIPTION:END -->
