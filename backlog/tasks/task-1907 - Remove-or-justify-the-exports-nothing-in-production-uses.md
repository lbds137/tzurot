---
id: TASK-1907
title: Remove or justify the exports nothing in production uses
status: To Do
assignee: []
created_date: '2026-12-23T15:11:22Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1866000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the shapes.inc removal (TASK-1870) surfaced exports whose only users are their own tests, all older than that work. pnpm knip does not flag them.

Found by git grep over services, packages, prisma and scripts on 2026-12-23:
- packages/common-types/src/utils/rosterBlurbCard.ts: buildRosterBlurbCard
- packages/common-types/src/utils/encryption.ts: isValidEncryptedData
- packages/common-types/src/utils/deterministicUuid.ts: generateSystemGlobalLlmConfigUuid, generateByokTtsConfigUuid, generateByokLlmConfigUuid, generateMemoryDuplicateUuid, generateBotSettingUuid, generateImageDescriptionCacheUuid

What: check each one before deleting. A UUID generator may record how ids already in the database were made, or be repeated in SQL; if so, say that in its comment and keep it. buildRosterBlurbCard may belong to work not yet wired up.

Acceptance: each name is either deleted with its tests or carries a comment saying why it stays.
<!-- SECTION:DESCRIPTION:END -->
