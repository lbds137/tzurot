---
id: TASK-1190
title: >-
  tzurot-git-workflow still names session-per-release as the owners preferred
  cadence
status: Merged
merged_into: TASK-1875
assignee: []
created_date: '2026-10-08 13:16'
updated_date: '2026-12-23T06:32:35Z'
labels:
  - 'area:skills'
  - 'size:S'
  - 'state:ready'
dependencies: []
priority: low
ordinal: 1180000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner corrected this 2026-10-02 (memory user-working-posture): session cadence is weekly, not per-release; do not flag a fresh session at release close-outs. But .claude/skills/tzurot-git-workflow/SKILL.md line ~538 still says the owner has named session-per-release as the preferred cadence. What: correct the skill line to the weekly cadence, and sweep the skill for other per-release cadence mentions. Acceptance: the skill states the weekly cadence, no remaining per-release claim; a skills PR carries it (skills are review-gated, not direct develop commits).

Folded into TASK-1875 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1875 tracks it.
<!-- SECTION:DESCRIPTION:END -->
