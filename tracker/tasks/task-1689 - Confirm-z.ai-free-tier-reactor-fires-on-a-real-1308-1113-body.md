---
id: TASK-1689
title: Confirm z.ai free-tier reactor fires on a real 1308/1113 body
status: Deferred
assignee: []
created_date: '2026-12-06T13:08:16Z'
updated_date: '2026-12-17T20:10:00Z'
labels:
  - area:ai-worker
  - size:S
dependencies: []
priority: medium
ordinal: 1662000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2888 makes classifyZaiBusinessError read err.code / err.error.code, then the message. z.ai real error-body framing has never been captured (apiErrorParser.ts:53-81). A flat {"code","message"} body with no error wrapper would leave both fields empty and the reactor null.
What: on the next prod z.ai free-tier 1308 (window) or 1113/1309 (account), check ai-worker logs for the cooldown key set / kill switch log line, and capture the error shape.
Acceptance: one prod observation of the reactor firing, or a captured body proving the flat shape (then file the fix).
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (the next prod z.ai free-tier 1308/1113/1309 body occurs naturally) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Review leftovers that belong to this task (read against the code 2026-12-17, still open then):
- L042.1 z.ai business codes: Decide on TASK-1689 whether the info line is permanent or scoped, and note its removal there if scoped. [zaiBusinessCodes.ts:325-329 no-business-code info line carries no permanence/scoping note; TASK-1689 (Confirm z.ai free-tier reactor fires on a real 1308/1113 body) is open and is the named scoping decision]
- L043.1 z.ai business codes: Log the matching link depth and source (field vs message) when the account-problem kill switch trips. [zaiBusinessCodes.ts:341-345 kill-switch log carries class + describeFailureChain (status + codeKind only, :291-309) — not which link depth or field-vs-message source matched]
<!-- SECTION:NOTES:END -->
