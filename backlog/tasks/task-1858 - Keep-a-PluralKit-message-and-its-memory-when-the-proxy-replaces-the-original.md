---
id: TASK-1858
title: Keep a PluralKit message and its memory when the proxy replaces the original
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-22T13:32:48Z'
updated_date: '2026-12-23T23:54:26Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1819000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PluralKit deletes a person's original Discord message and reposts it through a webhook. The bot is triggered by the original and stores the turn under its id (BotMessageFilter drops the webhook copy), so the history sync treats the turn as deleted and removes it and its memory. Confirmed on dev (2026-12-23) with a real proxied message: the row carried the original's id, the copy appeared 0.7 s later, and after the person's next message the row and its memory were marked deleted. PluralKit's lookup returned both ids whichever one was asked about. TASK-1800 would make the loss immediate.

Owner ruling (2026-12-22): a deleted original that a proxy reposts counts as moved, not deleted. Keep the message and its memory, tied to the reposted copy. If the copy is later deleted, everything is forgotten as normal.

Owner ruling (2026-12-23): the bot may ask PluralKit's public API whether a webhook post replaced a stored message that vanished, also for people who never linked PluralKit. It sends only the id of the copy, keeps only the original id from the answer, and identifies itself as Tzurot (tzurot.org). This widens the D3 lookup contract for this one check.

Owner ruling (2026-12-23): TupperBox is deferred, very low priority. This task covers PluralKit only; a TupperBox repost keeps today's behaviour. It would be picked up with the TupperBox item in doc-93.

What: when a stored user message is deleted, check whether a proxy webhook reposted it, and if so move the row and its memory link to the id of the copy. Apply it in the history sync and in the live deletion handling of TASK-1800. Design input: docs/proposals/backlog/pluralkit-interop.md, sections D3 and D4. Only messages the bot already stored are in scope; proxied triggers stay in that proposal.

Also here (held back from TASK-1800 slice A): deleting the pending_memories rows whose metadata.messageIds name a deleted user message. Sync leaves them alone until a repost can be told from a deletion, because clearing them would lose the proxied turn for good.

Acceptance: tests cover: original deleted and reposted (row and memory kept, new id), original deleted with no copy (forgotten), copy later deleted (forgotten), and lookup failure (no silent wrong deletion; the outcome is stated).
<!-- SECTION:DESCRIPTION:END -->
