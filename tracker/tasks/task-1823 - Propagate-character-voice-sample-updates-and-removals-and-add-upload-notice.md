---
id: TASK-1823
title: Propagate character voice sample updates and removals and add upload notice
status: To Do
assignee: []
created_date: '2026-12-20T18:42:23Z'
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
<!-- SECTION:DESCRIPTION:END -->
