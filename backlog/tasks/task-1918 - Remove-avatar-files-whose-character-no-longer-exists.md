---
id: TASK-1918
title: Remove avatar files whose character no longer exists
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-23T20:35:31Z'
updated_date: '2026-12-23T22:56:23Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1877000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: deleting a character or an account removes its avatar file only in the environment that handled the request. The deletion reaches the other environment through db-sync as SQL, which touches no files, and a failed unlink on a self-serve account deletion is not retried. The file then stays on that volume.

What: at gateway boot, beside the existing avatar sync (services/api-gateway/src/migrations/sync-avatars.ts), remove avatar files whose slug has no row in personalities.

Settle first: a failed or empty personalities read must remove nothing, and slugs that are prefixes of other slugs must not match each other.

Before the first prod run: report the number of files it would remove to the owner.

Acceptance: tests show an orphan file removed, the file of an existing character kept, and nothing removed when the read fails or returns no rows.
<!-- SECTION:DESCRIPTION:END -->
