---
id: TASK-1866
title: Remove the retired crossChannelRenderMode key from stored settings rows
status: To Do
assignee: []
created_date: '2026-12-22T19:17:04Z'
labels:
  - area:db
  - size:S
  - state:dependent
dependencies: []
priority: low
ordinal: 1827000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1849 retired the setting key crossChannelRenderMode. The code ignores it and carries it over on save, so it stays in stored rows: 18 personalities.config_defaults and 2 user_personality_configs.config_overrides, same counts in dev and prod on 2026-12-22. It does nothing, but anyone reading a row sees a setting that no longer exists.

What: after 3.1.0 is live in prod, remove the key from both columns with a data migration marked "-- tzurot:apply-after-deploy", then drop the carry-over handling for it in the config merge and its tests. Old code still reads the key, so it must not run before the deploy.

Acceptance: a query for the key over both columns returns 0 in dev and prod; no code or test names the key.
<!-- SECTION:DESCRIPTION:END -->
