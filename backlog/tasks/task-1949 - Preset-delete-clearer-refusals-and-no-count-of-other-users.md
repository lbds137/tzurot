---
id: TASK-1949
title: 'Preset delete: clearer refusals, and no count of other users'
status: To Do
assignee: []
created_date: '2026-12-24T20:12:48Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1907000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the review of PR 3087 (TASK-1924) passed with four low findings. The first two are visible to users.

What:
- A preset that is a global or free-tier default: the confirmation looks normal, then the delete is refused with the admin text, which shows the raw config id (`buildOccupiedSlotsMessage` in services/api-gateway/src/services/llmConfigUsage.ts). Say it on the confirmation, or give the user route its own text.
- The refusal in `checkDeleteConstraints` (services/api-gateway/src/services/LlmConfigService.ts) still says how many overrides use the preset, and that count includes other people. The ruling on TASK-1924 (never how many or who) was about the confirmation; drop the number here too, so both say the same.
- `user_personality_configs` has no index on `llm_config_id` or `vision_config_id`, so the usage read scans the table. Count the prod rows first; add the indexes only if the table is large enough to matter, and record the number here either way.
- Move the default-slot delete tests in services/api-gateway/src/routes/user/llm-config.test.ts inside the DELETE describe.

Acceptance: no raw id and no count in either refusal, each pinned by a test; the row count is recorded.
<!-- SECTION:DESCRIPTION:END -->
