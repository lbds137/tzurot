---
id: TASK-1823
title: Propagate character voice sample updates and removals and add upload notice
status: Done
assignee: []
created_date: '2026-12-20T18:42:23Z'
updated_date: '2026-12-28T11:45:05Z'
labels:
  - area:api-gateway
  - area:ai-worker
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1786000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: When a character's voice sample is replaced or removed, cached/cloned copies need to stop being used promptly, and uploaders should see a rights notice at upload time.

What: (1) ensure a replaced voice sample takes effect on the next reply; (2) when a voice sample is removed, delete the self-hosted server copy; (3) ensure existing copies in users' own ElevenLabs or Mistral accounts stop being used after replacement or removal; (4) add an upload-time line stating to only use a voice you have the right to use (send exact upload wording to Deck for owner approval alongside voice policy wording before merge).

Acceptance: unit/component tests verify new sample takes effect on next reply, removal deletes self-hosted copy, external provider copies are no longer used after replace/remove, and approved upload wording is shown.

Account deletion (added 2026-12-27): (5) deleting an account removes the stored ElevenLabs or Mistral key but leaves the voices the bot made in that person's provider account. The delete call already exists for the voice commands (services/api-gateway/src/routes/user/voices.ts): use it before the key goes, and do not let a provider failure block the deletion.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Widened 2026-12-27: the stored sample should also follow the character when a slug is used again, when the character is deleted and when the account is erased. Needs a delete endpoint in the voice engine; consider keying by slug plus sample hash.

Closed 2026-12-28 as split. Shipped in PR #3163: a replaced or removed sample takes effect on the next reply (1), and older provider copies are no longer used, with superseded ones deleted at the next clone (3). Carried by TASK-2010: deleting the self-hosted copy (2), the upload line (4), provider voices at account erase (5), and the 2026-12-27 widening.
<!-- SECTION:NOTES:END -->
