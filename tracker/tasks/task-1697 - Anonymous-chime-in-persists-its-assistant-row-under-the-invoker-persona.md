---
id: TASK-1697
title: Anonymous chime-in persists its assistant row under the invoker persona
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-06T15:18:37Z'
updated_date: '2026-12-20T04:04:17Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1670000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: characterTurn.ts:323-343 returns buildResult.personaId even when incognito clears context.activePersonaId (:196-207); submitAndTrackJob forwards it (:399-410) and MessageHandler.ts:413-424 saves it. Cross-channel history filters by personaId (ConversationHistoryService.ts:417-433), so an anonymous reply can surface in the cross-channel context of the invoker persona. Code-read only (TASK-1604 Chime In retro); whether the gateway writer ignores personaId for incognito rows is unverified.
What: verify, then persist incognito replies without the invoker persona.
Acceptance: a test pins the persisted personaId for an incognito chime-in.
<!-- SECTION:DESCRIPTION:END -->
