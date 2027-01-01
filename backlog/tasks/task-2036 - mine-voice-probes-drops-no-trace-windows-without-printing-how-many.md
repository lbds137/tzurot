---
id: TASK-2036
title: mine-voice-probes drops no-trace windows without printing how many
status: Done
assignee: []
created_date: '2027-01-01T05:18:47Z'
updated_date: '2027-01-01T19:42:38Z'
field_updated_at:
  status: '2027-01-01T19:42:38.026Z'
  assignee: '2027-01-01T19:42:38.026Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1993000
workflow_history:
  - at: '2027-01-01T19:42:38Z'
    from: In Progress
    status: Done
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried review low from PR #3018 round 1 (picked up by the prompt-replay thinking-capture PR's Residue section). `tryBuildProbe` (packages/tooling/src/prompt/mine-voice-probes.ts) rejects windows at several gates and returns null uniformly, so an operator mining owner-only probes cannot see how many windows the no-trace privacy gate ate — unlike the rebuild script, which reports drop counts.

What: count rejections per gate and print a stderr summary at the end of the mining pass.

Acceptance: a mining run on a fixture with known no-trace rows prints a dropped count matching the fixture.
<!-- SECTION:DESCRIPTION:END -->
