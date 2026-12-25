---
id: TASK-1949
title: 'Preset delete: clearer refusals, and no count of other users'
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-24T20:12:48Z'
updated_date: '2026-12-25T09:20:38Z'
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

## Notes

- Row count (item 3), 2026-12-25 04:40: dev `user_personality_configs` = **0 rows** (dev-psql). Prod probe blocked by the auto-mode prod-read rule (only the user naming the prod target clears it) — pending Lila running `pnpm ops db:inspect --env prod --table user_personality_configs`. Until the count lands, **no index ships**: the card gates the index on the count, and the queries are `findFirst` existence probes on interactive delete confirmations only, so a small-table seq scan is acceptable. Needs Lila bullet filed same morning.
- PR 3100 merged 2026-12-25 10:15Z via automerge (mergeCommit 20f394a98). claude-review PASS, nothing blocking; its 3 Lows carried to `docs/local/next-pr-lows.md` (#3100). What-items 1, 2, 4 shipped; item 3 awaits the prod probe — task stays In Progress for that clause only.
