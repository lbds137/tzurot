---
id: TASK-1685
title: >-
  Weekly audit FAIL: drop dead z-ai/glm-5.3-flash host pins and register the
  /settings apikey routing subcommand
status: Done
assignee: []
created_date: '2026-12-06T09:53:24Z'
updated_date: '2026-12-13T23:08:47Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1658000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: weekly audit run 47548459683 failed (Deck re-ran both tools locally on 462875b0b). guard:openrouter-routing: z-ai/glm-5.3-flash pins 2 of 30 hosts OpenRouter no longer serves (morph, open-inference). commands:audit WARN: /settings apikey routing is outside KNOWN_SUBCOMMAND_NAMES (commandsAuditChecks.ts).
What: drop the two dead pins; add the routing verb to KNOWN_SUBCOMMAND_NAMES or rename the subcommand. Newly served, unpinned hosts (darkbloom, makora) are NOT added - adding a host is Lila privacy call; list them in the PR for her.
Source: docs/local/deck-findings-1205-pm.md section 2.
Acceptance: both tools pass on the PR head.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped #2921. Re-measured 12-13 before editing: morph is served again and was kept; only open-inference was dropped (29 pins live). Served-but-unpinned hosts (darkbloom, doubleword, makora, modelrun, pearl-research) listed in #2921 for the owner's privacy call, none added.
<!-- SECTION:NOTES:END -->
