---
id: TASK-1747
title: Migrate the 6 grandfathered raw Discord timestamps onto formatDiscordTimestamp
status: To Do
assignee: []
created_date: '2026-12-13T16:56:42Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1713000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1643 slice 3 adds the @tzurot/no-raw-discord-timestamp ESLint ratchet and grandfathers 6 hand-built timestamp sites in bot-client (packages/tooling/src/eslint/discord-timestamp-allowlist.ts). The ratchet blocks new ones; this task shrinks the allowlist to empty.

What: replace each with formatDiscordTimestamp(date, R or D) from @tzurot/common-types/utils/dateFormatting.ts:464 and drop its allowlist entry:
- commands/admin/servers.ts (guild createdAt, R)
- commands/inspect/browse.ts (log createdAt, R) - USER-VISIBLE fallback difference: today an invalid date shows unknown, the helper returns Invalid Date. Decide the fallback (wrap with a sentinel, or accept) before migrating.
- services/retentionNotice/noticeContent.ts (D)
- utils/usageFormatter.ts x2 (z.ai resetAt and fetchedAt, R)
- commands/settings/data/export.ts (discord.js time with TimestampStyles.RelativeTime)

Acceptance: allowlist empty (or file removed with its rule wiring kept), bot-client tests green, each touched formatter test asserts the helper output.

Runtime files: lane A (Tzurot A), or ride the TASK-1644 sweep.
<!-- SECTION:DESCRIPTION:END -->
