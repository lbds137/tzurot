---
id: TASK-1973
title: >-
  Character replies: handle links without automatic previews where they are not
  wanted
status: Done
assignee: []
created_date: '2026-12-27T16:34:32Z'
updated_date: '2026-12-27T22:42:27Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1931000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a reply can contain a link the character wrote itself, and Discord then builds a preview for it.

What: first test on dev how Discord treats previews for webhook and direct-message sends, with and without the SuppressEmbeds flag. Then settle which replies keep previews.

Acceptance: the dev test result is written here; if ordinary previews would be lost, the owner decides before anything is built.

Dev test, 2026-12-27 (12 silent messages with made-up links to the dev gateway, matched against its request log; the same result for webhook, channel and direct-message sends): SuppressEmbeds hides the preview but Discord still loads the link. A plain link and a masked link are loaded. A link in angle brackets is not loaded and stays clickable.

Owner decision 2026-12-27, "Only links it was given": a link keeps its preview when it stands word for word in the message being answered or in the character's own card. Any other link in a reply is sent in angle brackets.

Build: match the whole link, not only the host. Links from memories, history, references and other people's cards do not count as given. Cover every place a reply is sent or edited (WebhookManager.sendAsPersonality, DiscordResponseSender.sendViaDM, editResponse/discordEdit.ts and regenerated replies), masked links, code blocks (left alone), links already in brackets, and the 2,000-character split, which needs room for the added brackets. Decide where the list of given links is computed: the worker knows the card and the message, the bot sends.

Done when: unit tests cover those cases on every send path, and one more dev run (approved: up to 12 silent messages, deleted afterwards) shows no load for a link the character wrote, masked ones included, and a normal preview for a given one.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Design, 2026-12-27: brackets are added once, in the worker, right after the reply is finished, so Discord, history, memory, late results and rerolls all hold the same text (history sync compares them). Edit Response does the same for typed links, with the links already bare in the stored reply counting as given. Speech gets the text without brackets.

Shipped in PR #3145 (merged 2026-12-27), in the next release. Final dev test: 12 messages, only the link that was given got a preview; masked, titled, extended, uppercase, code and plain links did not. All test messages deleted.
<!-- SECTION:NOTES:END -->
