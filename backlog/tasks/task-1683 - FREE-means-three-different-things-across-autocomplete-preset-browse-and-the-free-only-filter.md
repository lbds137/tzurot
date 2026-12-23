---
id: TASK-1683
title: >-
  FREE means three different things across autocomplete, preset browse and the
  free-only filter
status: To Do
assignee: []
created_date: '2026-12-06T09:51:44Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1656000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila 2026-12-05: models "show up inconsistently as free vs not free". Per Deck code-read: autocomplete marks a preset FREE when the free-default pointer targets it in either slot (preset/autocomplete.ts:290); browse "Free Only" uses isFreeModelForUser, which for a non-guest matches only :free and router ids, so GLM 5.3 Flash (free via the z.ai plan) is missing for her while guests see it.
What: one definition of "free for this user" (what this user would pay nothing for on this turn), used by every badge and filter; the free-default pointer gets its own marker if it still needs one.
Source: docs/local/deck-free-tier-findings-1205.md item 4.
Acceptance: the same preset shows the same free status in autocomplete, browse and the filter for a given user; pinned per surface by tests.
<!-- SECTION:DESCRIPTION:END -->
