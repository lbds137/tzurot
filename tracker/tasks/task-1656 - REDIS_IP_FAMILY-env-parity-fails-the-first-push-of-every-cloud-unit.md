---
id: TASK-1656
title: REDIS_IP_FAMILY env parity fails the first push of every cloud unit
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-04T14:33:37Z'
updated_date: '2026-12-20T13:07:36Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1632000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: every cloud unit push fails its first pre-push — setup.sh writes REDIS_IP_FAMILY into the gitignored .env, and guard:env-example demands .env.example parity, so the push reddens until the key is added to .env.example by hand. Fix: either setup.sh stops writing the key, or .env.example carries it permanently. Observed on the TASK-1573 cloud unit 2026-12-04.
<!-- SECTION:DESCRIPTION:END -->
