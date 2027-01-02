---
id: TASK-1003
title: >-
  Render bot-DM character replies as a rich embed (name + avatar) instead of the
  bold-name prefix
status: To Do
assignee: []
created_date: '2026-09-17T22:12:00Z'
updated_date: '2027-01-02T08:06:54Z'
field_updated_at:
  content: '2027-01-02T08:06:54.270Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies:
  - TASK-2025
priority: medium
ordinal: 999000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: in a DM with the bot there are no webhooks, so DiscordResponseSender.sendViaDM prefixes every chunk with **DisplayName:** (services/bot-client/src/services/DiscordResponseSender.ts, rawContent line) and the reply carries the bot avatar, not the character. An embed with author name + icon and a per-character color restores the identity the webhook path has, and the same renderer is the ONLY identity mechanism available on the user-install surface (doc-105: no webhooks in friend DMs, group DMs, or non-installed servers), so building it once for bot DMs pays twice.
Fix shape: a pure renderCharacterEmbed(personality, chunk, opts) in bot-client utils with a colocated test; sendViaDM picks embed vs prefix from the setting; a snapshot of one rendered embed; pnpm test:component if any command structure changes (it should not).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner decision 2026-10-04 (AskUserQuestion, chose the recommendation): yes, as its own PR behind a system setting for rollback, built as the shared character-identity renderer doc-105 Phase 1 reuses; handle the 4096 embed cap, chunking, TTS on the last chunk, and the render matrix.

2026-12-30 (design & compatibility updates from Lila, relayed by Deck 00:50–00:58 EST; behind current queue and after `TASK-2024`):
- **Visual design & comparison:** Lila wants name and picture in a card with a coloured edge, a slightly bigger character picture than the small embed author icon if possible, and ideally a colour each character specifies itself with a default otherwise (floated one default for the test bot and another for the real one). `Personality` has no colour field on `develop`; character view already uses Components V2 containers with `setAccentColor(BLURPLE)` (`viewV2.ts:264, 310`). Discord docs (`components/reference`): a Container takes `accent_color`; a Section can hold a Thumbnail as its accessory, and Thumbnail has a `size` option (verify installed discord.js support). V2 limits: `content` and `embeds` stop working, total text across the message is at most 4000 chars, and an accessory sits beside at most 3 text parts. Compare embed (author icon), embed with thumbnail, embed plus short plain-text line, and V2 Container + Section + Thumbnail as real messages from the test bot (desktop and phone), and send Lila pictures before choosing. Measure what phone notifications really show for plain text, embed only, embed + short plain-text line, and Components V2 (and check Discord search preview).
- **Character colour (separate card: `TASK-2025`, `TASK-1003` depends on it only for final look):** new optional nullable field on `Personality` (not in the config cascade), editable on the character edit screen, included in export/import. Colour is decoration only: the name is always written out.
- **Backward compatibility for old DMs:** reading keeps the old prefix for good — `DM_PREFIX_PATTERN` with `stripDmPrefix` and `extractMessagePrefixName` (`common-types/utils/discord.ts`), and `DM_PERSONALITY_PREFIX_REGEX` in `DMSessionProcessor.ts` stay for messages already sent. Because message `content` is EMPTY on a card (embed or V2), every reader needs a card reader beside it (who spoke + text) so history sync, replies to an old message, active-character scan, links, and forwards stay intact. Prefer stored message id for who spoke; card name is fallback. Acceptance: table of every reader with tests for old prefix, new card, and a DM holding both; multi-card splits rejoin to stored text; edited/deleted card behaves as a prefixed message does today; switching the setting off leaves already-sent cards readable.
- **Opt-in setting (via config cascade, depends on `TASK-2024`):** cards are optional because the notification trade-off belongs to each user. Add an enum field in `ConfigOverridesSchema` beside `footerStyle` (cards vs plain text); global default at admin tier, user default, and per-character override. Use the field checklist in `configOverrides.ts`. Decide personality and channel tiers deliberately (character's owner should not decide how other people's DMs look — leave personality tier out of dashboards unless the code makes that awkward). Admin tier replaces the separate rollback system setting unless emergency override-cutoff is needed (record choice & reason). Hardcoded default stays plain text until Lila sees the pictures and picks. In a bot DM, use that person's setting; in a friend/group DM (`doc-105`, later), use the invoker's setting.
- **Follow-up card after `TASK-1003`:** slash-command echo of the user's own message (`characterTurnUserEcho.ts` and relatives) gets the same treatment with persona name + picture, same setting, sharing the renderer; must stay clear in words (not colour alone) that the echo is the user and not a character.
<!-- SECTION:NOTES:END -->
