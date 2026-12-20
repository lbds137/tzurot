---
id: TASK-1663
title: 'release:range: fold the version-bump commit files into the file-count backstop'
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-05T01:36:33Z'
updated_date: '2026-12-20T13:48:10Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1637000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: measured on beta.256 (PR 2886) - release:range reported 288 files pre-bump; the version-bump commit added 17 package.json edits (16 new to the range), so the release PR actually carried 304 files, past the 300-file GitHub render stop, and the body under-stated the count. A cut near 290 sails past the render stop unflagged.
What: the ~250 file backstop (and the printed count) should include the version-bump commit file count - one package.json per workspace package, discoverable from the glob release:bump uses.
Acceptance: release:range output on a pre-bump tree shows the projected post-bump file count, and the ~250 backstop evaluates against the projected number; a test pins the 288+16=304 shape.
Found by: claude-review holistic pass on PR 2886.
<!-- SECTION:DESCRIPTION:END -->
