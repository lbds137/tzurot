---
id: TASK-1973
title: >-
  Character replies: handle links without automatic previews where they are not
  wanted
status: To Do
assignee: []
created_date: '2026-12-27T16:34:32Z'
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
<!-- SECTION:DESCRIPTION:END -->
