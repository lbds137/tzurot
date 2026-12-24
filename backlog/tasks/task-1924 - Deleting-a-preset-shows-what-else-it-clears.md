---
id: TASK-1924
title: Deleting a preset shows what else it clears
status: To Do
assignee: []
created_date: '2026-12-24T01:31:02Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1883000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the user route for deleting a preset reads only the blocker from the usage check and drops its warning, which the admin route shows. The check also leaves out the vision pointers, so a preset used as a vision model disappears from a setup silently.

What: count every pointer a delete clears or cascades (PersonalityVisionDefaultConfig, UserPersonalityConfig.visionConfigId, User.defaultVisionConfigId, the AdminSettings preset pointers) in checkDeleteConstraints (services/api-gateway/src/services/LlmConfigService.ts), and pass the warning through the user route to the confirmation screen, which today gets no deletedItems. List the pointers again from prisma/schema.prisma before building.

Acceptance:
- The confirmation names what will be cleared, vision use included.
- A component test covers each pointer kind.
- The user and admin routes show the same warning.
<!-- SECTION:DESCRIPTION:END -->
