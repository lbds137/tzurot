---
id: TASK-1703
title: >-
  z.ai classifier: a message-token 1308 can override a structured field code on
  the same link
status: Done
assignee: []
created_date: '2026-12-06T16:33:31Z'
updated_date: '2026-12-09T17:20:23Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1675000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: claude-review on #2888 (round 7). The account-problem kill switch is field-only (owner ruling 2026-12-06), but window-exhausted still classifies from a "code": token in message text, and severity ranking lets that token beat a structured .code (e.g. busy 1302) on the same link. A false match closes the guest free tier for up to MAX_EXHAUSTED_COOLDOWN_SECONDS (8h) with a reset time, 30 min without. TTL-bounded, so lower risk than the kill switch.
What: within one link, read message tokens only when the link has no four-digit structured field (classifyLink / codesOfLink in services/ai-worker/src/services/zaiBusinessCodes.ts); keep cross-link ranking. Or record in the module JSDoc that a message token is deliberately enough for TTL-bounded classes.
Acceptance: a link with .code 1302 and a message token 1308 classifies busy (or the JSDoc states the deliberate choice); red-proofed.
<!-- SECTION:DESCRIPTION:END -->
