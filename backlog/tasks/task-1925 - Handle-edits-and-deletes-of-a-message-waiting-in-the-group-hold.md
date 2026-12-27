---
id: TASK-1925
title: Handle edits and deletes of a message waiting in the group hold
status: Done
assignee: []
created_date: '2026-12-24T01:31:28Z'
updated_date: '2026-12-27T05:03:01Z'
labels:
  - area:bot-client
  - size:M
  - state:dependent
dependencies: []
priority: low
ordinal: 1884000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a held message is saved to history when the hold starts, and the release reads the live Discord message. If the person edits it during the hold, the reply may answer the new text while history keeps the old one; a delete is not noticed. The mismatch is inferred from the code and was not reproduced.

What: first show it with a test through CoalescingHoldRegistry and the release path (which text reaches the prompt in each branch is not established). Then, on release, check the message again: if it is gone, drop it; if it changed, update the stored row so reply and history agree. Neighbour: TASK-109 adds the messageUpdate listener.

Acceptance:
- A test edits a message during the hold; the prompt and the history row carry the same text.
- A test deletes a message during the hold; it is not answered.

Grounding 2026-12-24 (code reading on develop, not reproduced at runtime):
- Edit half: the premise above is wrong for the text. The hold keeps `input.content`; on release `submitChatJob` hands that same string to `buildContext`, and `extractReferencesWithReplacement` (MessageReferenceExtractor.ts) uses it in preference to the refetched message. So prompt and history row already agree on the OLD text, and the edit is ignored. Only embeds and attachments come from the refetched message.
- Delete half: right. `refetchMessage` in the same file catches the failed fetch and returns the old message, so a message deleted during the hold is still answered.
- Fix shape: check the survivor once at release, before submitting. Unknown Message (10008): drop it and take the next newest held message, or none. Any other fetch error: submit as today. Edited text: use the new text for the prompt AND update the stored row, or leave as is; decide when writing the spec. First test: a delete during the hold is answered on the unfixed code.
- Where the delete check goes (code reading, 2026-12-24): the survivor step of `submitOrHoldSlot` in CoalescingHoldRegistry.ts, after the handoff is consumed and before `submitInFlightCycle`. If the message is gone, release the cycle with the skipped messages as the `lost` payload, as `failCurrentCycle` does for a denied submit; that path already promotes the newest skipped message, which then gets the same check. Needs its own release reason in the logs and a result kind that shows the user no error. `held` fits: `shouldSuppressAllFailedNotice` (multiTagCoordinatorHelpers.ts) skips it.
- Waits for TASK-1858 (2026-12-24, code reading): the plain check above would stop replies to PluralKit users. BotMessageFilter drops the reposted copy, so the bot is triggered by the original, and PluralKit deletes that original at once. A held message from such a user would therefore look deleted at release. The delete check has to tell a repost from a real deletion with the lookup TASK-1858 builds, and answer when it cannot tell. Needs a test with a reposted original.
- Spec (2026-12-24, `docs/local/dispatch/task-1925-WAITS-FOR-1858.md`, local): the repost half is resolved with `lookupPluralKitMessage` (`packages/common-types/src/services/pluralKitMessageLookup.ts`, Prisma-free, importable from bot-client) — at release, UnknownMessage + a `found` lookup answers as today; `not-found` drops; `unavailable` answers.
- Shipped (2026-12-25, PR 3090, merged `0245e0452`): the DELETE half, as **partial** — the 60s `LOOKUP_GRACE_MS` grace window means a survivor younger than 60s at release still answers (round-2 review finding 1; the PR body says partial). The Round-1 F1 note above saying a young survivor "stays held" is wrong on this point: it is submitted and answered. The EDIT half stays open in this task (pin test on the text path; decide whether the stored row updates). Round-2 lows filed as TASK-1952.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Closed 2026-12-27 as split: the delete half shipped in PR 3090. The edit half moved to TASK-1968.
<!-- SECTION:NOTES:END -->
