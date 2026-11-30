---
id: TASK-1602
title: >-
  Edit Response: a pasted footer doubles the footer, and the double cannot be
  edited away
status: In Progress
assignee:
  - Tzurot
created_date: '2026-11-28T23:25:00Z'
updated_date: '2026-11-30T08:56:00Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1592000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila prod smoke 11-28 (beta.253). She pasted the reply text with its footer into the Edit Response modal: the message gained a second footer. A second edit that removed the pasted footer left both copies in place.

Cause (code-read; matches both edits): editResponse.ts:145 re-appends extractTrailingFooter(live last chunk) to the submitted text, which is stored verbatim, so a pasted footer is saved as reply text and shown twice. extractTrailingFooter (utils/editResponse/footer.ts) walks EVERY trailing footer-shaped line, so once two copies are stacked it returns both as the footer and re-appends both on every later edit: the message cannot be repaired.

What: strip trailing footer-shaped lines (BOT_FOOTER_PATTERNS, same matchers as footer.ts) from the submitted text before the PATCH; when extracting, collapse a repeated footer block to its last copy.

Acceptance: tests for (a) submitted text ending in a pasted footer stores and renders one footer, (b) a live message with a doubled footer edits back to one. After deploy, one edit repairs the 11-28 Emily message in the Hazbin thread.
<!-- SECTION:DESCRIPTION:END -->
