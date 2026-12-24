---
id: TASK-1924
title: Deleting a preset shows what else it clears
status: To Do
assignee: []
created_date: '2026-12-24T01:31:02Z'
labels:
  - area:api-gateway
  - size:M
  - state:owner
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

Found while grounding, 2026-12-24:

- The user route drops the warning on purpose. The test `drops warning from response even when service returns one` (services/api-gateway/src/routes/user/llm-config.test.ts, from commit 05e551652) says it would tell a preset owner how many OTHER users have it as their default. The third acceptance line above reverses that, so it waits for the answer below. The in-use blocker already tells the owner a count of other users' overrides.
- The confirmation is shown before the delete call, so the bot needs a read of the usage first (a new GET route); the delete response comes too late.
- The admin route refuses to delete a preset that is a global or free-tier default (services/api-gateway/src/routes/admin/llm-config.ts, the `occupiedSlots` check). The user route has no such check, and it is the only delete route the bot calls. From reading the code, not from a run: a bot owner who deletes such a preset in the dashboard empties that default silently. Move the check into the service so both routes refuse.

Owner question: when someone deletes a preset they shared, may the confirmation tell them that other people use it?
Recommendation: yes, but without a number: name their own uses exactly and say "other people's setups" for the rest, while the bot owner sees counts. It warns them that the delete affects others and gives away nothing about who or how many.
<!-- SECTION:DESCRIPTION:END -->
