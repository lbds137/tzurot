---
id: TASK-1697
title: Anonymous chime-in persists its assistant row under the invoker persona
status: Done
assignee:
  - tzurot
created_date: '2026-12-06T15:18:37Z'
updated_date: '2026-12-20T04:40:09Z'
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

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Merged via PR #2971 (round-1 VERDICT: PASS, 27/27 CI, 100% patch coverage). Verified conversation_history.persona_id is NOT NULL and anchors edit/reroll/reasoning ownership + GDPR export/deletion, so cross-channel isolation is enforced at the read boundary in ConversationHistoryService.getCrossChannelHistory (SQL-pushed Prisma OR filter excluding incognito:true rows unless incognitoKind='session') plus symmetric summon-incognito tagging on /random message:... incognito:true user rows. Existing pre-PR rows: recent anonymous chime-in assistant rows already carry messageMetadata.incognito=true and are filtered retroactively; pre-incognito-field assistant rows and prior untagged /random-with-message user echo rows are accepted as aging out via maxAgeSeconds/contextEpoch.
<!-- SECTION:NOTES:END -->
