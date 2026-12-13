---
id: TASK-1748
title: Migrate 17 inline bullet separators to middot (list-grammar spec 2.5)
status: To Do
assignee: []
created_date: '2026-12-13T18:33:39Z'
updated_date: '2026-12-13T18:59:51Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1714000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: design-system spec (docs/proposals/backlog/ux-design-system-spec.md 2.4/2.5, owner-adopted 2026-07-04) makes the middle dot the one inline separator and retires the bullet as a separator. TASK-1643 slice 4 adds the no-inline-bullet-separator ESLint ratchet with these sites grandfathered in inline-bullet-allowlist.ts.

What: replace the inline bullet with FOOTER_SEPARATOR / a middot in 17 sites across 11 bot-client files: character/browseHelpers.ts, character/config.ts (2), character/sections.ts, character/viewPages.ts (2), character/viewV2.ts, deny/detailTypes.ts, persona/config.ts (2), persona/view.ts, preset/browse.ts, preset/config.ts (2), utils/usageFormatter.ts (3). Two of them (deny/detailTypes.ts, preset/browse.ts) write the bullet as the backslash-u2022 escape, so a grep for the glyph misses them. Line-leading bullet markers stay. Shrink the allowlist entries to zero in the same PR.

Acceptance: inline-bullet-allowlist.ts empty (or deleted with the rule kept at budget 0); snapshot/expectation tests updated; surface:inventory refreshed.

Lane: runtime (bot-client) = Tzurot A.
<!-- SECTION:DESCRIPTION:END -->
