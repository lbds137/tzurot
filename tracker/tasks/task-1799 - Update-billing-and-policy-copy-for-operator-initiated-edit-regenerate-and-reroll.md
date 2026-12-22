---
id: TASK-1799
title: >-
  Update billing and policy copy for operator-initiated edit, regenerate, and
  reroll
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-20T16:34:30Z'
updated_date: '2026-12-22T04:44:19Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1762000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner rulings (2026-12-20): nothing the operator starts on another user's reply (edit, regenerate, or reroll) should ever bill another person's key across text, vision, transcription, and voice, and add one policy line noting that the operator can edit and regenerate replies.

What: route billing for operator-initiated edit, regenerate, and reroll on another user's reply to the operator account across text, vision, transcription, and voice (trace vision and transcription paths first to confirm key resolution; fall back to the self-hosted voice server when the operator's account does not have that voice). Draft one policy disclosure line (share exact wording with Deck for owner review before merging; coordinate with Tzurot A before editing rerollTurn.ts or PRIVACY_POLICY.md).

Acceptance: operator-initiated edit, regenerate, and reroll never use another user's key for text, vision, transcription, or voice (pinned by unit tests), voice falls back to self-hosted when needed, and owner-approved policy wording is added.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
- Two halves. A (voice keys) is PR 3016. B (text, vision, usage row, privacy policy line) follows once A merges.
- Both halves must ship in the same release. Until B lands, a reroll of another user's reply still generates its text on that user's keys.
- The policy wording is approved by the owner as written. Any change to it needs a new ask.
<!-- SECTION:NOTES:END -->
