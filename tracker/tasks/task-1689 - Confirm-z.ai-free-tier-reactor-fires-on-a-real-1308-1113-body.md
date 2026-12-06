---
id: TASK-1689
title: Confirm z.ai free-tier reactor fires on a real 1308/1113 body
status: To Do
assignee: []
created_date: '2026-12-06T13:08:16Z'
labels:
  - area:ai-worker
  - size:S
  - state:observable
dependencies: []
priority: medium
ordinal: 1662000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2888 makes classifyZaiBusinessError read err.code / err.error.code, then the message. z.ai real error-body framing has never been captured (apiErrorParser.ts:53-81). A flat {"code","message"} body with no error wrapper would leave both fields empty and the reactor null.
What: on the next prod z.ai free-tier 1308 (window) or 1113/1309 (account), check ai-worker logs for the cooldown key set / kill switch log line, and capture the error shape.
Acceptance: one prod observation of the reactor firing, or a captured body proving the flat shape (then file the fix).
<!-- SECTION:DESCRIPTION:END -->
