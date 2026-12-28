---
id: TASK-1708
title: Trim Tzurot custom cloud-lane rules into Seyag slots
status: Deferred
assignee: []
created_date: '2026-12-07T01:53:22Z'
labels:
  - area:docs
  - size:M
dependencies: []
priority: medium
ordinal: 1680000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Deferred on 12-28 (Lila). Trigger: Seyag ships generic cloud-lane slots. Re-check: after:2027-02-01.

Owner ruling (2026-12-06): Tzurot should keep few custom rules around cloud lanes and rely on Seyag for them. Concretely, .claude/skills/tzurot-orchestration/SKILL.md carries ~45 cloud mentions (Cloud dispatch section, the 'at most one cloud unit in flight' cap, etc.). Steps: (1) audit and sort each cloud-lane rule in Tzurot skills/rules into generic mechanism vs Tzurot-only fact (its tiers, its suite, its ceilings); (2) send Seyag the generic ones as mechanism-only asks (Seyag is public: no project names, local paths, or host-specific tools); (3) once Seyag ships them, trim Tzurot's copies down to the project-specific slots Seyag's skill names. Related sibling-repo tasks: deck-platform TASK-383 (fleet-wide cloud dispatch) and TASK-609 (cloud VM utilization).
<!-- SECTION:DESCRIPTION:END -->
