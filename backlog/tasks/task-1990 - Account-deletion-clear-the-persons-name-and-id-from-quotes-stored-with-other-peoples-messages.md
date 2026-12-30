---
id: TASK-1990
title: >-
  Account deletion: clear the person's name and id from quotes stored with other
  people's messages
status: Done
assignee: []
created_date: '2026-12-27T20:29:52Z'
updated_date: '2026-12-30T00:50:51Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1948000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a stored message can carry a reference to somebody else's message, with that person's id, names and text. Deleting an account does not touch those references.

What: during deletion, blank the identity fields of references whose discordUserId is the deleted person (message_metadata.referencedMessages), and decide what happens to the quoted text. Say in the policy what stays in other people's own memories (with TASK-1969, needs the owner). TASK-1976 covers the deletion of a single message; share its code where possible.

Acceptance: a component test stores a quote of a person, deletes that person's account, and finds neither their id nor their names in the reference.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

- **2026-12-29 — Owner ruling (Option 1, confirmed in both direct `ask_question` and Deck relay):** Clear identity AND drop quoted text/media in stored history, cut quoted text from other people's memories (reusing TASK-1976 helpers), and clear matching `forwardedFrom` origin fields. Draft privacy policy wording for what stays in other people's own memories and get Lila's approval before publishing.
- **Code fact:** Stored references in `message_metadata.referencedMessages` use `authorDiscordId` (not `discordUserId` as noted in the description).
- **2026-12-29 — Shipped:** Merged PR #3194 to `develop` as `cce606783` (CI 26/26 green, Claude Code Review round 1 & 2 `VERDICT: PASS` @ `30357f7d5`, 100% patch coverage). Finding 4 (post-deletion quotes/forwards) filed as `TASK-2021`; Low findings 1, 2, 3, 5, 6, 7 carried in `docs/local/next-pr-lows.md`.
