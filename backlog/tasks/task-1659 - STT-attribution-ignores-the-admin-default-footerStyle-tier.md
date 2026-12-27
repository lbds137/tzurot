---
id: TASK-1659
title: STT attribution ignores the admin-default footerStyle tier
status: Done
assignee: []
created_date: '2026-12-04T20:49:32Z'
updated_date: '2026-12-27T15:14:41Z'
labels:
  - area:voice
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1635000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: transcribe.ts resolveFooterStyle reads only User.configDefaults, so admin-default, character-tier and channel-tier footerStyle values never reach the Transcript line, while reply footers honor the full cascade and the dashboard shows this setting on every tier (PR 2884 round-2 finding 4, widened by round 4 finding 1). Fix: resolve footerStyle for transcripts through the same cascade path the reply footer uses, or scope the transcript side to the tier it actually reads and say so on every dashboard that shows the setting — pick one, do not leave both surfaces diverging silently. Acceptance: the Transcript line honors the same footerStyle resolution the reply footer does for every tier the dashboards expose, or the setting descriptions state the exception.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3132 (a6d4c4d33). Resolved standalone STT footerStyle via ConfigCascadeResolver. Release-notes note: admin-default and channel footerStyle now apply to standalone STT including system callers (previously always compact). Unfixed R2 lows logged on TASK-1775.
<!-- SECTION:NOTES:END -->
