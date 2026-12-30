---
id: TASK-2023
title: Decide on Discord's Age-Restricted Labels for the production app
status: To Do
assignee: []
created_date: '2026-12-30T06:10:19Z'
updated_date: '2026-12-30T06:10:19Z'
labels:
  - area:bot-client
  - size:M
  - state:owner
dependencies: []
priority: high
ordinal: 1981000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Discord policy asks apps unsuitable for under-18s to label themselves with Age-Restricted Labels. On 2026-12-30, Lila ticked labels on the test app (`Sexually Explicit Content`, `Gore`, `Other Adult Content`; not `Gambling` or `Dangerous/Regulated Goods`), and nothing is ticked on the production app before testing the effects and deciding deliberately.

Facts from `docs.discord.com/developers/platform/age-restricted-labels-for-apps` (checked by Deck 2026-12-30):
- Any label makes the whole app 18+, removes it from the App Directory, and limits commands to age-restricted channels (bot DMs work after a user setting).
- Lila's picks: `Sexually Explicit Content`, `Gore`, `Other Adult Content` (not `Gambling` or `Dangerous/Regulated Goods` — no definitions found; nothing can be bet or bought through the bot).
- Observed on the test app (2026-12-30 00:34 EST): the `"Transcribe Voice Message"` message context-menu command in a DM between two people still works shortly after labelling.

Unknowns to test on the test app:
- Slash commands in ordinary (non-age-restricted) server channels.
- Message context-menu commands in ordinary server channels.
- What a user sees when invoking them there.
- Plain mentions and replies in ordinary server channels.
- Whether unticking the labels reverses all effects.

Acceptance:
- Each unknown above tested on the test app and findings recorded here.
- Effect on production servers written down (how many channels where the bot is used are not age-restricted).
- Short notice for server owners drafted for Lila.
- Lila decides; nothing is ticked on the production app before that decision.

Owner question: Should we apply Discord's Age-Restricted Labels (Sexually Explicit Content, Gore, Other Adult Content) to the production app after measuring non-age-restricted channel impact?
Recommendation: Test all unknowns on the test app and count affected prod channels first — applying any label restricts commands to age-restricted channels across every server, so we need the exact impact and server-owner notice before flipping prod.
<!-- SECTION:DESCRIPTION:END -->
