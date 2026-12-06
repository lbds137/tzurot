---
id: TASK-1662
title: Classify z.ai business code 1301 — one prod capture, no classifier set
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-05T00:46:07Z'
updated_date: '2026-12-06T12:31:53Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1637000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: prod ai-worker logs captured z.ai business code 1301 once (2026-12-02T23:38:07Z, VisionProcessor BadRequestError 400; the serialized body carries the code twice). Message: System detected potentially unsafe or sensitive content in input or generation — so 1301 is plausibly the content-flag family, NOT rate pressure; the earlier framing as a busy-set one-liner is corrected by this evidence. zaiBusinessCodes.ts has no 1301 entry, so the classifier returns null: nothing reacts, logs the family, or tells the user why the vision tier failed.
What: determine semantics from z.ai docs or a controlled probe, then add 1301 to the right classifier set (content-flag, if confirmed — a deterministic rejection, not retryable) or document why it stays unclassified; add a classifier test row.
Membership: member of doc-29 (z.ai Catalog + 402 Error-Shape Verification — captured error samples unblock defensive-code narrowing). Sibling: TASK-1654 (footer blames rate limited when the real cause differs).
Priority ruling (Lila 2026-12-04, relayed by Deck): anything censorship-adjacent is medium at minimum — raised low → high, state:observable → state:ready (it blocks a reply a user sees). Formerly low/observable with promote-when a second prod occurrence or the next zaiBusinessCodes.ts touch; promoted early by this ruling, no trigger pending.
<!-- SECTION:DESCRIPTION:END -->
