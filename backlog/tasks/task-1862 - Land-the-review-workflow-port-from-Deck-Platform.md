---
id: TASK-1862
title: Land the review-workflow port from Deck Platform
status: Done
assignee: []
created_date: '2026-12-22T17:51:34Z'
updated_date: '2026-12-28T08:40:42Z'
labels:
  - area:ci
  - size:S
  - state:dependent
dependencies: []
priority: medium
ordinal: 1823000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a PR that edits the review workflow should never be merged automatically, because its own review is skipped by the default-branch check.

What: land the ported claude-code-review.yml through a main-cut draft PR, then the same file on develop back to back. Blocked by the 3.0.0 cut: a workflow edit during the release would disturb its review.

Owner step: the merge to main is by hand and needs her yes.

Acceptance: the file is byte-identical on main and develop, and automerge reads skipped on a PR that edits it.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Verified done on origin/main and origin/develop (8b876a32b, 4693c1b07, 1174c0e8c, eb946a55b, b8f4819f3): .github/workflows/claude-code-review.yml is byte-identical on both branches and includes the self-change failure and automerge skip gate.
<!-- SECTION:NOTES:END -->
