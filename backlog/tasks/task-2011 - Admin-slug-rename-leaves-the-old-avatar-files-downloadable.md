---
id: TASK-2011
title: Admin slug rename leaves the old avatar files downloadable
status: To Do
assignee: []
created_date: '2026-12-28T12:58:28Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1969000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PATCH /admin/personality/:slug (services/api-gateway/src/routes/admin/updatePersonality.ts, handleUpdateGlobalPersonality) can change a slug but never calls deleteAllAvatarVersions, unlike the user route (routes/user/personality/update.ts, the slug and avatar cleanup after the transaction). Avatars are served from the filesystem first, so the copy under the old slug stays downloadable, and a new character taking that slug could show the old picture until its own is written (code reading, not reproduced). Found during TASK-2010, 2026-12-28.

What: call the same cleanup the user route uses, for a slug change and for an avatar change. Share one helper instead of a second copy.

Acceptance: tests show both cleanups run on an admin slug change and on an admin avatar change, and none on an unrelated edit.
<!-- SECTION:DESCRIPTION:END -->
