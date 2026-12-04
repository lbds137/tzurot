---
id: TASK-1659
title: STT attribution ignores the admin-default footerStyle tier
status: To Do
assignee: []
created_date: '2026-12-04T20:49:32Z'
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
Why: transcribe.ts resolveFooterStyle reads only User.configDefaults, so an admin-default footerStyle off is honored for reply footers (full cascade) but not for the Transcript line, while both surfaces share one setting name and one dashboard control (PR 2884 review round 2, 15:19 body finding 4). Fix: resolve the admin tier in transcribe.ts the same way, or document the divergence in the setting description — pick one, do not leave both surfaces diverging silently. Acceptance: the Transcript line honors the same footerStyle resolution the reply footer does, or the setting description states the exception.
<!-- SECTION:DESCRIPTION:END -->
