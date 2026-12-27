---
id: TASK-1552
title: Private personality avatars are fetchable by slug without auth
status: To Do
assignee: []
created_date: '2026-11-25T19:17:00Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1547000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: public/avatars.ts GET /:filename is mounted with only a rate limiter (index.ts:392), and avatar URLs are fetched anonymously by Discord embeds and the CDN (7-day max-age). So anyone holding a private personality slug can fetch its avatar bytes, and the 404 versus 200 confirms the slug exists. voiceReferences closed the same slug-enumeration shape with service auth, but avatars cannot take user auth because Discord fetches them. Found in the PR #2813 round-3 route classification.

Owner decision 2026-12-27, "Harder to guess": for private characters only the longer address with a time stamp works. If that would break pictures in old messages, the owner is told before anything changes.

First check, before any code: does Discord keep its own copy of a webhook avatar for messages already sent, or load it again from our address? If it loads it again, stop and tell the owner.

What: routes/public/avatars.ts serves a private character only under the slug-timestamp file name; public characters keep both forms. Find every place that builds the short address (TASK-299 is one).

Acceptance: the check result is written here; a private character avatar is not served from its slug alone; a public one still is; existing messages keep their pictures.
<!-- SECTION:DESCRIPTION:END -->
