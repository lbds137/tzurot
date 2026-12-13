---
id: TASK-1753
title: error spoiler strip leaves a double space when a match sits mid-message
status: To Do
assignee: []
created_date: '2026-12-13T20:30:36Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1719000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: review low from release PR 2918 (beta.258). stripErrorSpoiler on a spoiler in the middle of a message leaves a double space, for example a ||*(x)*|| b becomes a  b, because trim only cleans the ends. Cosmetic. Fix shape: collapse the seam whitespace after the replace, and pin it with a test. Area: packages/common-types error.ts.
<!-- SECTION:DESCRIPTION:END -->
