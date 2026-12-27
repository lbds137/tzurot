---
id: TASK-1996
title: 'Image decoding: one pixel limit in the gateway, the bot and the worker, and two more address ranges'
status: To Do
assignee: []
created_date: '2026-12-27T20:36:57Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1954000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the byte limits say little about how large an image is once decoded, and only one of the three places checks its dimensions, and not for small files.

What: pass limitInputPixels to every sharp call that takes an outside image (gateway imageProcessor.ts, bot-client avatarUtils.ts, ai-worker attachmentFetch.ts) from one shared constant, and check dimensions before the size shortcut in avatarUtils.ts. In the same pass add the IPv4-compatible and NAT64 (64:ff9b::/96) ranges to the reject list in safeExternalFetch.ts. The limit must stay above what phones and image tools produce today: state the number and why.

Acceptance: tests show an image over the limit gets a clear error in each place, a normal large photo still works, and both ranges are rejected.
<!-- SECTION:DESCRIPTION:END -->
