---
id: TASK-1825
title: >-
  Webhook replies intermittently show the Discord default avatar and the bad
  message stays wrong
status: To Do
assignee: []
created_date: '2026-12-21T04:20:40Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1788000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: user-visible. Prod 2026-12-20 22:57 in #astrology-astronomy (Lambda, glm-5.3-flash): some webhook replies render the Discord default avatar while the next message shows the character picture; the bad message never self-corrects.
Findings so far: the 03:57:29Z turn (channel 497780118538944512) was Lila Elyona; Discordbot/2.0 GET of the avatar PNG returned 200 in 11ms from the warm fs cache (Last-Modified 11 Nov 2026), 0 errors in logs, no lambda slug in 6h logs. Separately deriveAvatarUrl() (packages/identity/src/personality/PersonalityDefaults.ts) keys the URL on updatedAt.getTime(), so any personality.update changes the path and misses the fs cache.
What: reproduce (Discord fetches the avatar URL once at webhook send; check WebhookManager.ts send path and whether avatar_url is sent on every post or only on first), find why a 200 response still renders default (cache-control/ETag, a transient 404 on the first fetch, or url churn), fix, and add a seam test.
Acceptance: root cause named with evidence; fix pinned by a test; owner ruling on the fix before building (Lila said do NOT fix before she rules).
<!-- SECTION:DESCRIPTION:END -->
