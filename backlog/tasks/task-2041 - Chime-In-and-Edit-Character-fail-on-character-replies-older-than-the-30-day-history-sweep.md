---
id: TASK-2041
title: >-
  Chime In and Edit Character fail on character replies older than the 30-day
  history sweep
status: Done
assignee: []
created_date: '2027-01-01T19:36:44Z'
updated_date: '2027-01-02T01:16:22Z'
field_updated_at:
  status: '2027-01-02T01:16:22.022Z'
  assignee: '2027-01-02T01:16:22.022Z'
  content: '2027-01-02T01:16:22.022Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
type: bug
ordinal: 1998000
workflow_history:
  - at: '2027-01-01T19:36:47Z'
    status: To Do
  - at: '2027-01-01T23:33:08Z'
    from: To Do
    status: In Progress
  - at: '2027-01-02T01:16:22Z'
    from: In Progress
    status: Done
    checked: {ac: [1, 2, 3, 4, 5, 6, 7]}
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Production report from Lila today: the message action Chime In on a character reply 42 days old answered that the message is not from a character, which is untrue — the reply IS from a character; the stored row is gone. Cause (read on origin/main, not runtime-confirmed): the shared lookup resolveMessageCharacterOrReply in services/bot-client/src/utils/messageCharacterLookup.ts resolves only from conversation_history, and the daily retention sweep deletes rows past CLEANUP_DEFAULTS.DAYS_TO_KEEP_HISTORY = 30 (packages/common-types/src/constants/timing.ts:244). Edit Character hits the same wall; rerollMessage imports the same resolver, so Reroll is in scope to check. A plain reply to the same message still works because ReplyResolutionService falls back to the webhook display name at its tier 3.
What: Give the message actions the ReplyResolutionService fallback by SHARING its lookup (not copying it), keeping its checks that the webhook belongs to the bot itself and its DM prefix form. For a message whose stored row is gone, incognito follows Lila's direction (typed to Deck today), which supersedes the generalization this card carried earlier — the 2026-11-26 rulings keep governing only rows that still exist. The footer rule: (1) the footer carries a no-trace tag (incognito, stranger, off-record, or the legacy incognito line) → incognito, as footerIsIncognito does now; (2) a footer (model or mode line) without such a tag → NOT incognito — this is the new part; today's code would continue to the memory check and end at incognito; (3) no footer at all → incognito, which is also how an anonymous chime-in runs by default (comment at ConversationalRAGService.ts:325).
Build-time checks named by Deck: with footer style off, footerLines.ts hides the model line but still writes the mode tags — verify what a normal reply under that style actually renders before trusting no-footer means anonymous; and check whether a long reply split over several messages carries the footer only on the last one — if so, read the last part of the same reply before falling to case 3. Also check git history for when anonymous replies first carry a tag: for a reply older than that, a footer without a tag proves nothing, so it belongs in case 3.
Incognito point resolved by Lila's direction above; no longer open.
Also: when the resolved name matches no character the person can use, say that honestly instead of the current not-from-a-character text. During the build, disposition Reroll and Edit Response too: if they genuinely need the stored row, their message should say the reply is too old.
Acceptance: Chime In and Edit Character on a reply older than the sweep resolve the character via the shared fallback, or answer with honest text; Reroll and Edit Response dispositioned in the PR; the ReplyResolutionService logic is shared, not duplicated.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Swept-row message whose footer carries a no-trace tag (incognito, stranger, off-record, or the legacy incognito line) chimes in incognito: footerIsIncognito path with the row absent
- [x] #2 Swept-row message with a footer lacking a no-trace tag chimes in NOT incognito (new behavior; today the memory check ends at incognito)
- [x] #3 Swept-row message with no footer at all chimes in incognito (anonymous default, ConversationalRAGService.ts:325)
- [x] #4 Multi-part reply: footer on the last part only — read the last part of the same reply before case 3 (build verifies the footerLines.ts multi-part shape first, then pins it)
- [x] #5 Reply older than the date anonymous replies first carried a tag: a footer without a tag proves nothing, so case 3 (build runs the git-history check and pins the boundary)
- [x] #6 Footer style off: verify what a normal reply renders under footerLines.ts style off before trusting no-footer means anonymous; pin the verified shape
- [x] #7 Rows that still exist keep the 2026-11-26 rulings (existing TASK-1558 tests stay green)
<!-- AC:END -->
