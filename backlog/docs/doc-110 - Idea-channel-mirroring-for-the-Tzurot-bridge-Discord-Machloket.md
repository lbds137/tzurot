---
id: doc-110
title: 'Idea: channel mirroring for the Tzurot bridge (Discord <-> Machloket)'
type: other
created_date: '2026-10-01 02:44'
---

## Idea

Lila, 2026-09-30 ~22:5x EDT (logged verbatim in intent): when we build the Tzurot bridge between Discord and Machloket, it should have the capability to **mirror channels** — the pattern established by existing Discord <-> Stoat (formerly Revolt) mirror bots: a message posted in a source channel on one platform appears in a bound channel on the other, both directions, preserving author identity markers and attachments.

## Context

- Sits downstream of the transport-parity theme: the bridge presumes M5-level conformance (doc-109) and the dual-platform data model already sketched in TASK-1138 (Discord + Machloket feeding one Tzurot).
- Existing art to study: the Discord<->Revolt/Stoat mirror bots Lila named; also Tzurot's own cross-channel history + `summarized` mode machinery (identity handling across channels is a solved-adjacent problem in this codebase).

## Open questions (for the design pass, whenever promoted)

1. Author identity: webhook persona per mirrored author (like the M3 persona render), prefix tags, or profile-linked mapping?
2. Scope of "mirror": messages only, or edits/deletes/reactions/threads/attachments too — each is a separate fidelity tier.
3. Loop prevention and rate limits when BOTH platforms host active conversations.
4. Moderation surface: does deleting on one side delete on the other (and who may)?
5. Config shape: which pairs of channels are bound, per-guild opt-in, and how it interacts with channel_settings.

## Update 2026-12-17 (owner input via Chats, relayed by Deck)

Still an Idea — not scheduled; this records the owner's new input for the eventual design pass.

- **Long-term shape**: a first-party Tzurot feature — Tzurot running natively on either platform (Discord or Machloket), with the bridge/mirror as a product surface, not just a sync utility.
- **Scope widens from bound channel pairs to whole-server mirroring**: a copy of a community server on the second platform, trickle-synced autonomously; direction is mostly Discord → Machloket. The open questions reshape accordingly (per-guild whole-server opt-in replaces channel-pair binding; history backfill joins the scope).
- **Motivation: resilience** — the server's history survives loss of the Discord side.
- **Design notes**: re-upload attachments rather than copying CDN links (they expire); the Discord bot needs the Message Content intent; members get a notice before their messages are mirrored to the other platform.
- **Prior art**: the Discord <-> Stoat bridges already named above; possibly Fluxer.

## Disposition

Idea — not scheduled. Promotes when the bridge work starts for real (post-M5 pilot decision is Lila's) or on an explicit pull.

## Update 2026-12-26 (owner input via Chats)

Still an Idea, not scheduled.

- **Owner's aim**: copy servers through the Discord API so everything she cares about is backed up in Machloket, out of Discord's hands. She expects an incremental backfill that respects API limits and takes a while to finish even once the feature works.
- **Suggestions from the Chats session, not rulings**:
  1. A settable order, so chosen channels go first (one server has 900+ channels and threads). Suggested default: bot and webhook posts and audio first, because her Discord data package holds only her own messages.
  2. Fetch each attachment when its message is reached; never queue the link, because links expire.
  3. Include archived threads, public and private. Check which permission or membership the bot needs to list and read private ones.
  4. Check that forwarded messages keep their text and files. In her data package, messages that look like forwards come out blank (inferred, not confirmed).
